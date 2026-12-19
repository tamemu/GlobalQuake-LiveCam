'use strict';
/* QuakeCam — Muse original rewrite.
   Same features as before (JMA + USGS quakes, map, nearby live cameras,
   camera search, filters, settings), with the known bugs fixed:
   - camera CSV columns are title/lat/lng/url/country/category (was read as
     name/lon/tag, so every camera was filtered out)
   - auto-refresh no longer re-renders an unchanged quake/camera set, so an
     opened video iframe is not closed every minute
   - JMA coordinates come from the list itself (cod field), so every listed
     domestic quake works with the map/camera buttons, not just the latest
   - one failing source no longer kills the whole update (allSettled,
     timeouts, res.ok checks, partial display)
   - max seismic intensity + tsunami comment are shown; the 7-day filter
     uses a real 7-day USGS feed
   - YouTube /live/ and /watch URLs are converted to /embed/, with a
     plain link as fallback
   - theme / density / bandwidth-saver settings actually do something */

/* ---------- pure helpers (also unit-tested under Node) ---------- */

// Minimal RFC4180-style CSV parser (quotes, escaped quotes, CRLF).
function parseCSV(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  const s = String(text).replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.length > 1 || row[0] !== '') rows.push(row);
  if (!rows.length) return [];
  const head = rows[0].map(h => h.trim());
  return rows.slice(1).map(r => {
    const o = {};
    head.forEach((h, i) => { o[h] = (r[i] ?? '').trim(); });
    return o;
  });
}

// Camera rows: accept the real sheet columns, tolerate the old names too.
function normalizeCameras(rows) {
  return rows.map(x => {
    const lat = parseFloat(x.lat), lon = parseFloat(x.lng ?? x.lon);
    const url = (x.url || '').trim();
    if (!url || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    const name = (x.title || x.name || 'Camera').trim();
    const country = (x.country || '').trim();
    const category = (x.category || x.tag || '').trim();
    return {
      name, url, embedUrl: toEmbedUrl(url), lat, lon, country, category,
      tag: (country + ' ' + category).toLowerCase(),
    };
  }).filter(Boolean);
}

// YouTube live/watch/shorts/short-link -> embeddable URL; others unchanged.
function toEmbedUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\.|^m\./, '');
    let id = null;
    if (host === 'youtu.be') id = u.pathname.slice(1);
    else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      const m = u.pathname.match(/^\/(?:live|embed|shorts|v)\/([\w-]{6,})/);
      if (m) id = m[1];
      else if (u.pathname === '/watch') id = u.searchParams.get('v');
    }
    if (id) return 'https://www.youtube.com/embed/' + id + '?autoplay=1&mute=1&playsinline=1';
    return url;
  } catch { return url; }
}

// JMA list "cod": "+35.9+136.6-10000/" -> lat/lon/depth(km, negative = below)
function parseCod(cod) {
  const m = String(cod || '').match(/^([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)?/);
  if (!m) return {};
  const out = { lat: parseFloat(m[1]), lon: parseFloat(m[2]) };
  if (m[3] != null) out.depthKm = Math.abs(parseFloat(m[3])) / 1000;
  return out;
}

// JMA max intensity code -> label (5- = 5弱, 5+ = 5強, ...)
function intensityLabel(maxi) {
  const map = { '1': '震度1', '2': '震度2', '3': '震度3', '4': '震度4',
    '5-': '震度5弱', '5+': '震度5強', '6-': '震度6弱', '6+': '震度6強', '7': '震度7' };
  return map[String(maxi || '').trim()] || '';
}

function haversineKm(a, b, c, d) {
  const R = 6371, r = Math.PI / 180, x = (c - a) * r, y = (d - b) * r;
  const z = Math.sin(x / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(y / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(z), Math.sqrt(1 - z));
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { parseCSV, normalizeCameras, toEmbedUrl, parseCod, intensityLabel, haversineKm };
}

/* ---------- browser app ---------- */
if (typeof document !== 'undefined') (() => {

const SETTINGS_KEY = 'quakecam:v4';
const OLD_SETTINGS_KEY = 'quakecam:v3';
const DEFAULTS = { mode: 'both', updateInterval: 60, videoCount: 6, autoPan: true,
  bandwidthSaver: true, theme: 'dark', density: 'cozy', eventMode: true };
const JMA_LIST = 'https://www.jma.go.jp/bosai/quake/data/list.json';
const JMA_DETAIL = 'https://www.jma.go.jp/bosai/quake/data/';
const USGS_WEEK = 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_week.geojson';
const CAM_CSV = 'https://docs.google.com/spreadsheets/d/e/2PACX-1vSZuJ9aHJIgGbXgbdu5-6hLA3GcS2zmZjAlygwQj0jHS9jM47tNcCOE89zlIF_JMvTYMefVaQ4z_DJM/pub?gid=345912978&single=true&output=csv';

let settings = loadSettings();
let map = null, quakeMarker = null, quakeCircles = [], cameraMarkers = [];
let cameraData = [], camerasLoaded = false, camerasLoading = null;
let allQuakes = [], selected = null, followLatest = true;
let lastSeenKey = null, timer = null, toastTimer = null;
let rendered = { latest: '', nearby: '', feed: '', grid: '', map: '' };
const tsunamiCache = new Map();

const $ = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));
const esc = v => String(v ?? '').replace(/[&<>"']/g,
  m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
const fmtKm = n => (Math.round(n * 10) / 10).toLocaleString('ja-JP');
const fmtTime = ts => new Intl.DateTimeFormat('ja-JP', {
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
}).format(new Date(ts));
function relTime(ts) {
  const min = Math.round((Date.now() - new Date(ts).getTime()) / 60000);
  if (min < 1) return 'たった今';
  if (min < 60) return min + '分前';
  if (min < 1440) return Math.round(min / 60) + '時間前';
  return Math.round(min / 1440) + '日前';
}
const quakeKey = q => q.source + ':' + (q.id || q.time);
const hasCoord = q => q && Number.isFinite(q.lat) && Number.isFinite(q.lon);

/* settings */
function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY) || localStorage.getItem(OLD_SETTINGS_KEY);
    return { ...DEFAULTS, ...JSON.parse(raw || '{}') };
  } catch { return { ...DEFAULTS }; }
}
function persistSettings(notify) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  applyAppearance(); bindSettingsUI();
  if (notify) showToast('設定を保存しました');
}
function applyAppearance() {
  const dark = settings.theme === 'dark' ||
    (settings.theme === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.classList.toggle('light', !dark);
  document.documentElement.classList.toggle('compact', settings.density === 'compact');
}
function bindSettingsUI() {
  $('#modeSelect').value = settings.mode;
  $('#autoPan').checked = settings.autoPan;
  $('#updateInterval').value = settings.updateInterval;
  $('#videoCount').value = settings.videoCount;
  $('#bandwidthSaver').checked = settings.bandwidthSaver;
  $('#theme').value = settings.theme;
  $('#density').value = settings.density;
  $('#eventMode').checked = settings.eventMode;
  $('#openAllCams').textContent = settings.videoCount + '台を表示';
  const modeLabel = { japan: '国内', global: '海外', both: '両方' }[settings.mode];
  $('#settingsInfo').textContent =
    `モード: ${modeLabel} / 更新: ${settings.updateInterval}秒 / カメラ: ${settings.videoCount}台` +
    ` / 帯域セーブ: ${settings.bandwidthSaver ? 'ON' : 'OFF'}`;
}
function showToast(msg) {
  const e = $('#toast');
  e.textContent = msg;
  e.classList.remove('hidden', 'fade');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => e.classList.add('fade'), 2600);
}

/* fetching with timeout + status check */
async function fetchJSON(url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 12000);
  try {
    const res = await fetch(url, { cache: 'no-cache', signal: ctl.signal });
    if (!res.ok) throw new Error(url + ' HTTP ' + res.status);
    return await res.json();
  } finally { clearTimeout(t); }
}
async function fetchText(url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 15000);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) throw new Error(url + ' HTTP ' + res.status);
    return await res.text();
  } finally { clearTimeout(t); }
}

async function fetchJMA() {
  const arr = await fetchJSON(JMA_LIST);
  const byEvent = new Map(); // keep the newest report per event
  for (const x of arr) {
    if (!x.at || !x.mag) continue; // 震度速報など震源なしは除外
    const prev = byEvent.get(x.eid);
    if (!prev || x.ctt > prev.ctt) byEvent.set(x.eid, x);
  }
  return [...byEvent.values()].map(x => ({
    source: '気象庁', id: x.eid, time: x.at, place: x.anm || '地点不明',
    mag: parseFloat(x.mag), maxi: x.maxi, detail: x.json, title: x.ttl,
    ...parseCod(x.cod),
  })).filter(q => Number.isFinite(q.mag));
}

async function fetchUSGS() {
  const g = await fetchJSON(USGS_WEEK); // real 7-day range for the 7日 filter
  return g.features.map(f => ({
    source: 'USGS', id: f.id, time: new Date(f.properties.time).toISOString(),
    place: f.properties.place, mag: f.properties.mag,
    lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0],
    depthKm: f.geometry.coordinates[2],
    tsunami: f.properties.tsunami ? '津波の可能性あり（USGS）' : '',
  })).filter(q => Number.isFinite(q.mag));
}

// Tsunami comment from the JMA detail file (cached; only for the shown quake)
async function jmaTsunamiComment(q) {
  if (!q.detail) return '';
  if (tsunamiCache.has(q.detail)) return tsunamiCache.get(q.detail);
  let text = '';
  try {
    const d = await fetchJSON(JMA_DETAIL + q.detail);
    text = d.Body?.Comments?.ForecastComment?.Text || '';
  } catch (e) { console.warn('JMA detail', e); }
  tsunamiCache.set(q.detail, text);
  return text;
}

function loadCameras() {
  if (camerasLoaded) return Promise.resolve(cameraData);
  if (camerasLoading) return camerasLoading;
  camerasLoading = fetchText(CAM_CSV)
    .then(text => {
      cameraData = normalizeCameras(parseCSV(text));
      camerasLoaded = true;
      $('#cameraMeta').textContent = '全' + cameraData.length + '台';
      renderCameraGrid(cameraData, '');
      return cameraData;
    })
    .catch(e => {
      console.warn('camera CSV', e);
      $('#cameraMeta').textContent = 'カメラ一覧の取得に失敗しました';
      showToast('カメラ一覧の取得に失敗しました');
      return cameraData;
    })
    .finally(() => { camerasLoading = null; });
  return camerasLoading;
}

/* map */
function initMap() {
  if (map || typeof L === 'undefined') return;
  map = L.map('map').setView([35, 135], settings.mode === 'japan' ? 5 : 3);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
    { attribution: '&copy; OpenStreetMap contributors' }).addTo(map);
}
function updateMap(q, cams, isNewSelection) {
  initMap();
  if (!map || !hasCoord(q)) return;
  const sig = quakeKey(q) + '|' + cams.map(c => c.url).join(',');
  if (sig === rendered.map && !isNewSelection) return; // keep user's pan/zoom
  rendered.map = sig;
  if (settings.autoPan && isNewSelection) {
    map.setView([q.lat, q.lon], settings.mode === 'japan' ? 7 : 5);
  }
  if (quakeMarker) quakeMarker.remove();
  quakeCircles.forEach(x => x.remove()); quakeCircles = [];
  cameraMarkers.forEach(x => x.remove()); cameraMarkers = [];
  const icon = L.divIcon({ className: '', iconSize: [20, 20], iconAnchor: [10, 10],
    html: '<div class="quake-pulse" style="width:20px;height:20px;border-radius:50%;background:#ef4444;border:3px solid #fff;box-shadow:0 0 0 8px rgba(239,68,68,.25)"></div>' });
  quakeMarker = L.marker([q.lat, q.lon], { icon }).addTo(map)
    .bindPopup(`<b>${esc(q.place)}</b><br>M${q.mag ?? '-'} ${esc(intensityLabel(q.maxi))}<br>${fmtTime(q.time)}`);
  if (isNewSelection) quakeMarker.openPopup();
  [50, 100, 200].forEach((r, i) => quakeCircles.push(
    L.circle([q.lat, q.lon], { radius: r * 1000, weight: 1, fill: false,
      dashArray: '5 5', color: ['#ef4444', '#f59e0b', '#60a5fa'][i] }).addTo(map)));
  cams.forEach(c => cameraMarkers.push(
    L.marker([c.lat, c.lon]).addTo(map)
      .bindPopup(`<b>${esc(c.name)}</b><br>震源から ${fmtKm(c.dist)} km`)));
  $('#mapMeta').textContent =
    `震源 M${q.mag ?? '-'} / ${q.place} / 周辺カメラ ${cams.length}台`;
}

/* cameras */
function nearbyCameras(q) {
  if (!hasCoord(q)) return [];
  return cameraData
    .map(c => ({ ...c, dist: haversineKm(q.lat, q.lon, c.lat, c.lon) }))
    .sort((a, b) => a.dist - b.dist)
    .slice(0, settings.videoCount);
}
function cameraCard(cam, index) {
  const el = document.createElement('div');
  el.className = 'card pad';
  el.innerHTML =
    `<div class="row between"><div class="cam-name" title="${esc(cam.name)}">${esc(cam.name)}</div>` +
    (cam.dist != null ? `<span class="pill">${fmtKm(cam.dist)} km</span>` : '') + `</div>` +
    `<div class="muted small" style="margin-top:.25rem">${esc(cam.country)} ${esc(cam.category)}` +
    ` / ${cam.lat.toFixed(3)}, ${cam.lon.toFixed(3)}</div>` +
    `<div class="row" style="margin-top:.5rem"><button class="btn small" data-open>▶ 映像を表示</button>` +
    `<a class="small" href="${esc(cam.url)}" target="_blank" rel="noopener">配信元で開く</a></div>` +
    `<div class="camera-frame" data-frame="${index}">映像はまだ開いていません</div>`;
  el.querySelector('[data-open]').addEventListener('click',
    () => openCamera(cam, el.querySelector('[data-frame]')));
  return el;
}
function openCamera(cam, frame) {
  if (!frame || frame.querySelector('iframe')) return;
  frame.textContent = '';
  const iframe = document.createElement('iframe');
  iframe.src = cam.embedUrl;
  iframe.loading = 'lazy';
  iframe.allow = 'autoplay; fullscreen; encrypted-media; picture-in-picture';
  iframe.allowFullscreen = true;
  iframe.referrerPolicy = 'strict-origin-when-cross-origin';
  iframe.title = cam.name;
  frame.appendChild(iframe);
}
let currentNearby = [];
function renderNearby(q, isNewSelection) {
  if (!camerasLoaded) { loadCameras().then(() => renderNearby(q, isNewSelection)); return; }
  currentNearby = nearbyCameras(q);
  $('#camMeta').textContent = hasCoord(q)
    ? `震源から近い順 ${currentNearby.length}台（全${cameraData.length}台）`
    : '震源座標がないため周辺カメラを表示できません';
  const sig = quakeKey(q) + '|' + currentNearby.map(c => c.url).join(',');
  if (sig !== rendered.nearby) {
    // Only rebuild when the quake or camera set actually changed,
    // so opened iframes survive auto-refresh.
    rendered.nearby = sig;
    const wrap = $('#nearbyCameras');
    wrap.innerHTML = '';
    currentNearby.forEach((c, i) => wrap.appendChild(cameraCard(c, i)));
    const list = $('#nearbyList');
    list.innerHTML = '';
    currentNearby.forEach((c, i) => {
      const b = document.createElement('button');
      b.className = 'nearby-item';
      b.innerHTML = `📹 ${esc(c.name)} <span class="muted">${fmtKm(c.dist)} km</span>`;
      b.onclick = () => {
        const frame = document.querySelector(`#nearbyCameras [data-frame="${i}"]`);
        openCamera(c, frame);
        frame?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      };
      list.appendChild(b);
    });
    if (!settings.bandwidthSaver) { // saver OFF: open videos automatically
      currentNearby.forEach((c, i) =>
        openCamera(c, document.querySelector(`#nearbyCameras [data-frame="${i}"]`)));
    }
  }
  updateMap(q, currentNearby, isNewSelection);
}
function renderCameraGrid(list, query) {
  const sig = query + '|' + list.map(c => c.url).join(',');
  if (sig === rendered.grid) return;
  rendered.grid = sig;
  const g = $('#cameraGrid');
  g.innerHTML = '';
  list.forEach((c, i) => g.appendChild(cameraCard(c, i)));
  $('#cameraMeta').textContent = query
    ? `「${query}」: ${list.length}台 / 全${cameraData.length}台`
    : '全' + cameraData.length + '台';
}

/* quakes */
function magClass(m) { return m >= 6 ? 'm6' : m >= 5 ? 'm5' : m >= 4 ? 'm4' : ''; }
function severity(m) {
  if (m >= 6) return ['🔴 大規模', 'sev-red'];
  if (m >= 5) return ['🟠 強い地震', 'sev-orange'];
  if (m >= 4) return ['🟡 注目地震', 'sev-yellow'];
  return ['🔵 通常', ''];
}
async function renderSelected(q, isNewSelection) {
  if (!q) return;
  selected = q;
  const sig = quakeKey(q) + '|' + q.mag + '|' + (q.maxi || '') + '|' + followLatest;
  if (sig !== rendered.latest) {
    rendered.latest = sig;
    const inten = intensityLabel(q.maxi);
    $('#latestCard').innerHTML =
      `<div class="row between" style="flex-wrap:wrap">` +
      `<div><div class="row"><span class="pill big ${magClass(q.mag || 0)}">M${q.mag ?? '-'}</span>` +
      (inten ? `<span class="pill big">${inten}</span>` : '') +
      `<span class="muted small">${fmtTime(q.time)}（${relTime(q.time)}）</span></div>` +
      `<div class="latest-place">${esc(q.place)}</div>` +
      `<div class="muted small">データ: ${esc(q.source)}${followLatest ? '' : ' / 選択中の地震を表示中'}</div>` +
      `<div id="tsunamiInfo" class="small" style="margin-top:.35rem">${esc(q.tsunami || '')}</div></div>` +
      `<div class="row"><button id="goMap" class="btn">📍 地図</button>` +
      `<button id="goCam" class="btn">🎥 カメラ</button>` +
      (followLatest ? '' : '<button id="goLatest" class="btn">最新に戻る</button>') +
      `</div></div>`;
    $('#goMap').onclick = () => { updateMap(q, currentNearby, true);
      $('#map').scrollIntoView({ behavior: 'smooth', block: 'center' }); };
    $('#goCam').onclick = () =>
      $('#nearbyCameras').scrollIntoView({ behavior: 'smooth', block: 'start' });
    const gl = $('#goLatest');
    if (gl) gl.onclick = () => { followLatest = true; rendered.latest = '';
      const latest = allQuakes.find(hasCoord) || allQuakes[0];
      if (latest) renderSelected(latest, true); };
    if (q.source === '気象庁') {
      jmaTsunamiComment(q).then(text => {
        const el = $('#tsunamiInfo');
        if (el && selected === q && text) el.textContent = '🌊 ' + text;
      });
    }
    const [label, cls] = severity(q.mag || 0);
    $('#quakeSeverity').textContent = label;
    $('#quakeSeverity').className = 'pill ' + cls;
    $('#quakeStats').innerHTML =
      `<div><span class="k">発生</span><br>${fmtTime(q.time)}（${relTime(q.time)}）</div>` +
      `<div><span class="k">規模</span><br>M${q.mag ?? '-'}${inten ? ' / 最大' + inten : ''}</div>` +
      `<div><span class="k">震源</span><br>${esc(q.place)}` +
      (q.depthKm != null ? `<br><span class="muted small">深さ 約${Math.round(q.depthKm)} km</span>` : '') + `</div>` +
      (hasCoord(q) ? `<div><span class="k">座標</span><br>${q.lat.toFixed(3)}, ${q.lon.toFixed(3)}</div>` : '');
  }
  renderNearby(q, isNewSelection);
}
function quakeCard(q) {
  const el = document.createElement('article');
  el.className = 'card pad';
  const inten = intensityLabel(q.maxi);
  el.innerHTML =
    `<div class="row between"><div class="row"><span class="pill ${magClass(q.mag || 0)}">M${q.mag ?? '-'}</span>` +
    (inten ? `<span class="pill">${inten}</span>` : '') +
    `<span class="muted small">${fmtTime(q.time)}</span></div>` +
    `<span class="muted small">${esc(q.source)}</span></div>` +
    `<div class="quake-place">${esc(q.place)}</div>` +
    (q.tsunami ? `<div class="small">🌊 ${esc(q.tsunami)}</div>` : '') +
    `<div class="row" style="margin-top:.75rem">` +
    `<button class="btn small" data-map ${hasCoord(q) ? '' : 'disabled'}>📍 マップ</button>` +
    `<button class="btn small" data-cam ${hasCoord(q) ? '' : 'disabled'}>🎥 カメラ</button></div>`;
  const go = () => {
    if (!hasCoord(q)) return;
    followLatest = false; rendered.latest = '';
    renderSelected(q, true);
    $$('.tab-btn').find(b => b.dataset.tab === 'dashboard').click();
  };
  el.querySelector('[data-map]').onclick = go;
  el.querySelector('[data-cam]').onclick = go;
  return el;
}
function renderFeed() {
  const min = parseFloat($('#minMag').value) || 0;
  const range = $('#timeRange').value;
  const mins = range === '1h' ? 60 : range === '7d' ? 10080 : 1440;
  const cut = Date.now() - mins * 60000;
  const list = allQuakes.filter(q => (q.mag || 0) >= min && new Date(q.time).getTime() >= cut);
  const sig = min + '|' + range + '|' + list.map(quakeKey).join(',');
  $('#feedMeta').textContent = list.length + '件';
  if (sig === rendered.feed) return;
  rendered.feed = sig;
  const wrap = $('#feedList');
  wrap.innerHTML = '';
  if (!list.length) wrap.innerHTML = '<div class="muted small">条件に合う地震はありません</div>';
  list.slice(0, 120).forEach(q => wrap.appendChild(quakeCard(q)));
}

async function fetchAndRender() {
  $('#lastUpdated').textContent = '更新: 取得中…';
  const jobs = [];
  if (settings.mode !== 'global') jobs.push(['気象庁', fetchJMA()]);
  if (settings.mode !== 'japan') jobs.push(['USGS', fetchUSGS()]);
  const results = await Promise.allSettled(jobs.map(j => j[1]));
  const failed = [];
  const fresh = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') fresh.push(...r.value);
    else { failed.push(jobs[i][0]); console.warn(jobs[i][0], r.reason); }
  });
  if (fresh.length) {
    fresh.sort((a, b) => new Date(b.time) - new Date(a.time));
    allQuakes = fresh;
  }
  const latest = allQuakes.find(hasCoord) || allQuakes[0];
  if (latest) {
    const key = quakeKey(latest);
    const isNew = lastSeenKey !== null && key !== lastSeenKey;
    if (isNew && settings.eventMode && (latest.mag || 0) >= 4) {
      const b = $('#alertBanner');
      b.classList.remove('hidden');
      b.innerHTML = `<div style="font-weight:600">⚠️ 新しい地震を検出</div>` +
        `<div style="margin-top:.25rem">M${latest.mag ?? '-'} ${esc(intensityLabel(latest.maxi))} ${esc(latest.place)}</div>` +
        `<div class="muted small" style="margin-top:.25rem">震源周辺カメラを自動更新しました</div>`;
      setTimeout(() => b.classList.add('hidden'), 15000);
    }
    lastSeenKey = key;
    if (followLatest || !selected) renderSelected(latest, isNew || !selected);
    else renderSelected(selected, false);
  }
  renderFeed();
  $('#lastUpdated').textContent = '更新: ' +
    new Intl.DateTimeFormat('ja-JP', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date()) +
    (failed.length ? `（${failed.join('・')}取得失敗）` : '');
  if (failed.length && !fresh.length) showToast('地震データ取得に失敗しました');
  else if (failed.length) showToast(failed.join('・') + 'の取得に失敗（他は表示中）');
  clearTimeout(timer);
  timer = setTimeout(fetchAndRender, Math.max(15, settings.updateInterval) * 1000);
}

/* wiring */
$$('.tab-btn').forEach(b => b.addEventListener('click', () => {
  const t = b.dataset.tab;
  $$('.tab-btn').forEach(x => x.setAttribute('aria-selected', String(x === b)));
  ['dashboard', 'feed', 'cameras', 'settings'].forEach(id =>
    $('#tab-' + id).classList.toggle('hidden', id !== t));
  if (t === 'dashboard' && map) setTimeout(() => map.invalidateSize(), 50);
  if (t === 'cameras') loadCameras();
}));
$('#modeSelect').addEventListener('change', () => {
  settings.mode = $('#modeSelect').value;
  followLatest = true; rendered.latest = ''; rendered.feed = '';
  persistSettings(false); fetchAndRender();
});
$('#refreshBtn').addEventListener('click', fetchAndRender);
$('#autoPan').addEventListener('change', () => {
  settings.autoPan = $('#autoPan').checked; persistSettings(false);
});
$('#saveSettings').addEventListener('click', () => {
  settings.updateInterval = Math.min(300, Math.max(15, parseInt($('#updateInterval').value) || 60));
  settings.videoCount = Math.min(12, Math.max(1, parseInt($('#videoCount').value) || 6));
  settings.bandwidthSaver = $('#bandwidthSaver').checked;
  settings.theme = $('#theme').value;
  settings.density = $('#density').value;
  settings.eventMode = $('#eventMode').checked;
  rendered.nearby = ''; // camera count / auto-open may have changed
  persistSettings(true);
  if (selected) renderSelected(selected, false);
  fetchAndRender();
});
$('#resetSettings').addEventListener('click', () => {
  settings = { ...DEFAULTS };
  rendered.nearby = ''; rendered.latest = '';
  persistSettings(true);
  if (selected) renderSelected(selected, false);
  fetchAndRender();
});
$('#applyFilter').addEventListener('click', renderFeed);
$('#timeRange').addEventListener('change', renderFeed);
$('#minMag').addEventListener('change', renderFeed);
$('#openAllCams').addEventListener('click', () => {
  currentNearby.forEach((c, i) =>
    openCamera(c, document.querySelector(`#nearbyCameras [data-frame="${i}"]`)));
});
$('#camSearch').addEventListener('input', () => {
  const q = $('#camSearch').value.trim().toLowerCase();
  renderCameraGrid(!q ? cameraData
    : cameraData.filter(c => c.name.toLowerCase().includes(q) || c.tag.includes(q)), q);
});
$('#clearSearch').addEventListener('click', () => {
  $('#camSearch').value = ''; renderCameraGrid(cameraData, '');
});

applyAppearance();
bindSettingsUI();
initMap();
loadCameras();
fetchAndRender();
})();
