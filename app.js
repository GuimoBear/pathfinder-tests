import init, { Engine } from './pkg/cch_wasm.js';

const ALGOS = [
  { key: 'dijkstra', name: 'Dijkstra', color: '#f5a623' },
  { key: 'mlb',      name: 'MLB-Dijkstra', color: '#fb7185' },
  { key: 'bidir',    name: 'Bi-Dijkstra', color: '#22d3ee' },
  { key: 'astar',    name: 'A*', color: '#e879f9' },
  { key: 'bidir_astar', name: 'Bi-A*', color: '#a78bfa' },
  { key: 'cch',      name: 'CCH', color: '#34d399' },
];
const colorOf = (k) => ALGOS.find(a => a.key === k).color;
const nameOf  = (k) => ALGOS.find(a => a.key === k).name;

let engine, N, lats, lons, edges;
let cs = {};                // canvas states: 'big' + one per algo (grid)
let traces = {};
let src = -1, dst = -1, metric = 'fastest';
let frac = 0, playing = false, raf = null;
let view = 'single', selected = 'dijkstra';
let presetPairs = [];
let nameIndex = new Map(); let topStreets = []; let labelsEnabled = false;
let routeStats = null;
let algoTimes = {};   // key -> ms per query (pure, non-instrumented)
let zoom = 1, panX = 0, panY = 0, angle = 0;
let dragging = false, dragLast = null, dragStart = null, suppressClick = false;
let interacting = false, commitTimer = null;

function fwd(st, wx, wy) {
  const cw = st.canvas.clientWidth, ch = st.canvas.clientHeight, cx = cw / 2, cy = ch / 2;
  let x = wx - cx, y = wy - cy;
  const ca = Math.cos(angle), sa = Math.sin(angle);
  let rx = (x * ca - y * sa) * zoom, ry = (x * sa + y * ca) * zoom;
  return [rx + cx + panX, ry + cy + panY];
}
function inv(st, sx, sy) {
  const cw = st.canvas.clientWidth, ch = st.canvas.clientHeight, cx = cw / 2, cy = ch / 2;
  let x = (sx - panX - cx) / zoom, y = (sy - panY - cy) / zoom;
  const ca = Math.cos(-angle), sa = Math.sin(-angle);
  return [x * ca - y * sa + cx, x * sa + y * ca + cy];
}

const $ = (id) => document.getElementById(id);

async function boot() {
  await init();
  const resp = await fetch('./data/street-data.json.gz');
  const text = await new Response(resp.body.pipeThrough(new DecompressionStream('gzip'))).text();
  engine = new Engine(text);
  engine.customize(metric);
  N = engine.node_count(); lats = engine.lats(); lons = engine.lons(); edges = engine.edges();
  buildNameIndex();

  buildGridPanels();
  buildSelector();
  buildBars();
  buildPresets();

  $('status').style.display = 'none';
  $('ui').style.display = 'block';
  $('sub').textContent = `${N.toLocaleString()} road nodes · ${(edges.length / 2).toLocaleString()} streets`;

  cs.big = makeState('cv-big');
  for (const a of ALGOS) cs[a.key] = makeState('cv-' + a.key);

  wireControls();
  setView('single');     // sizes + projects visible canvases
  pickPreset(0);         // runs + renders
}

function makeState(id) {
  const canvas = $(id);
  const st = { canvas, ctx: canvas.getContext('2d'), basePath: null, proj: null, baseRaster: null, overlay: null, overlayAlgo: null, overlayCount: 0, overlayDirty: false, czoom: 1, cpanX: 0, cpanY: 0, cangle: 0 };
  canvas.addEventListener('click', (e) => onMapClick(canvas, e));
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const r = canvas.getBoundingClientRect();
    const sx = e.clientX - r.left, sy = e.clientY - r.top;
    const before = inv(st, sx, sy);
    zoom = Math.max(0.3, Math.min(60, zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
    const after = fwd(st, before[0], before[1]);
    panX += sx - after[0]; panY += sy - after[1];
    renderLive(); scheduleCommit();
  }, { passive: false });
  canvas.addEventListener('pointerdown', (e) => {
    dragging = true; suppressClick = false;
    dragLast = { x: e.clientX, y: e.clientY }; dragStart = { x: e.clientX, y: e.clientY };
    try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    panX += e.clientX - dragLast.x; panY += e.clientY - dragLast.y;
    dragLast = { x: e.clientX, y: e.clientY };
    if (Math.hypot(e.clientX - dragStart.x, e.clientY - dragStart.y) > 4) suppressClick = true;
    renderLive(); scheduleCommit();
  });
  canvas.addEventListener('pointerup', () => { dragging = false; commitView(); });
  return st;
}

function buildGridPanels() {
  $('grid').innerHTML = ALGOS.map(a =>
    `<div class="panel"><div class="phead"><span class="pname"><span class="dot" style="background:${a.color}"></span>${a.name}</span><span class="pcount" id="cnt-${a.key}" style="color:${a.color}">0</span></div><canvas id="cv-${a.key}"></canvas></div>`
  ).join('');
}

function buildSelector() {
  $('algosel').innerHTML = ALGOS.map(a =>
    `<span class="pill" data-algo="${a.key}" id="sel-${a.key}"><span class="dot" style="background:${a.color};margin-right:6px"></span>${a.name} <span class="mono" id="selc-${a.key}" style="margin-left:6px">0</span></span>`
  ).join('');
  for (const a of ALGOS) $('sel-' + a.key).onclick = () => setSelected(a.key);
}

function buildBars() {
  $('bars').innerHTML = ALGOS.map(a =>
    `<div class="bar-row"><span class="sub" style="width:84px">${a.name}</span><div class="bar-track"><div class="bar-fill" id="bar-${a.key}" style="background:${a.color}"></div></div><span class="mono sub" id="barn-${a.key}" style="width:60px;text-align:right">0</span><span class="mono sub" id="bart-${a.key}" style="width:78px;text-align:right;color:#ffd27a">—</span></div>`
  ).join('');
}

function buildPresets() {
  let minLa = Infinity, minLo = Infinity, maxLa = -Infinity, maxLo = -Infinity;
  for (let i = 0; i < N; i++) { minLa = Math.min(minLa, lats[i]); maxLa = Math.max(maxLa, lats[i]); minLo = Math.min(minLo, lons[i]); maxLo = Math.max(maxLo, lons[i]); }
  const near = (la, lo) => engine.nearest_routable(la, lo);
  const mid = near((minLa + maxLa) / 2, (minLo + maxLo) / 2);
  const sw = near(minLa, minLo), nw = near(maxLa, minLo);
  presetPairs = [
    { label: 'Longest trip', s: mid, t: engine.reachable_target(mid) },
    { label: 'Southwest → far', s: sw, t: engine.reachable_target(sw) },
    { label: 'Northwest → far', s: nw, t: engine.reachable_target(nw) },
  ];
  $('preset').innerHTML = presetPairs.map((p, i) => `<option value="${i}">${p.label}</option>`).join('');
}

function buildNameIndex() {
  const names = engine.names();
  const nn = engine.node_names();
  const sn = engine.street_node();          // representative routable node per street
  const MAXID = 4294967295;
  // Per-name centroid (for labels) from vertex labels.
  const cnt = new Float64Array(names.length);
  const sumLat = new Float64Array(names.length), sumLon = new Float64Array(names.length);
  for (let v = 0; v < N; v++) {
    const id = nn[v];
    if (id === MAXID || id >= names.length) continue;
    cnt[id]++; sumLat[id] += lats[v]; sumLon[id] += lons[v];
  }
  // Searchable streets = those with an actual edge in the graph (street_node set).
  // Falls back to the centroid representative for older blobs without street_node.
  const repNode = (id) => (sn.length === names.length && sn[id] !== MAXID) ? sn[id] : -1;
  const hasEdge = (id) => sn.length === names.length ? sn[id] !== MAXID : cnt[id] > 0;
  nameIndex = new Map();
  for (let id = 0; id < names.length; id++) {
    if (!hasEdge(id)) continue;
    const node = repNode(id) >= 0 ? repNode(id) : null;
    if (node !== null) nameIndex.set(names[id].toLowerCase(), node);
  }
  const byCount = [...names.keys()].filter(id => cnt[id] > 0).sort((a, b) => cnt[b] - cnt[a]);
  topStreets = byCount.slice(0, 90).map(id => ({ name: names[id], lat: sumLat[id] / cnt[id], lon: sumLon[id] / cnt[id] }));
  const dl = document.getElementById('streetlist');
  if (dl) {
    const searchable = [...names.keys()].filter(id => hasEdge(id));
    searchable.sort((a, b) => names[a].localeCompare(names[b], 'pt', { sensitivity: 'base' }));
    dl.innerHTML = searchable.slice(0, 12000).map(id => `<option value="${names[id].replace(/"/g, '&quot;')}"></option>`).join('');
  }
}

function resolveStreet(text) {
  const q = (text || '').trim().toLowerCase();
  if (!q) return -1;
  if (nameIndex.has(q)) return nameIndex.get(q);
  for (const [nm, node] of nameIndex) if (nm.includes(q)) return node;
  return -1;
}

// Resolve "street", "street, number" or "street number" to a node.
function resolveInput(text) {
  const raw = (text || '').trim();
  if (!raw) return { node: -1, label: '' };
  const m = raw.match(/^(.*?)[,\s]+(\d+[a-zA-Z]?)\s*$/);
  if (m) {
    const street = m[1].trim(), num = m[2].trim();
    const g = engine.geocode(street, num);
    if (g >= 0) return { node: g, label: `${street}, ${num}`, exact: true };
    const sn = resolveStreet(street);
    return { node: sn, label: street, fellBack: sn >= 0 };
  }
  return { node: resolveStreet(raw), label: raw };
}

function projFor(canvas) {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  let minLa = Infinity, minLo = Infinity, maxLa = -Infinity, maxLo = -Infinity;
  for (let i = 0; i < N; i++) { minLa = Math.min(minLa, lats[i]); maxLa = Math.max(maxLa, lats[i]); minLo = Math.min(minLo, lons[i]); maxLo = Math.max(maxLo, lons[i]); }
  const cos = Math.cos(((minLa + maxLa) / 2) * Math.PI / 180);
  const pad = 10, gw = (maxLo - minLo) * cos, gh = (maxLa - minLa);
  const scale = Math.min((w - 2 * pad) / gw, (h - 2 * pad) / gh);
  const offx = (w - gw * scale) / 2, offy = (h - gh * scale) / 2;
  const px = new Float64Array(N), py = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    px[i] = offx + (lons[i] - minLo) * cos * scale;
    py[i] = h - (offy + (lats[i] - minLa) * scale);
  }
  return { px, py, w, h, minLa, minLo, cos, scale, offx, offy };
}

function setCanvasSize(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const r = canvas.getBoundingClientRect();
  canvas.width = Math.max(1, Math.round(r.width * dpr));
  canvas.height = Math.max(1, Math.round(r.height * dpr));
}

function prepareState(st) {
  setCanvasSize(st.canvas);
  st.proj = projFor(st.canvas);
  // Vector street layer (Path2D), built once per size; drawn each frame under the
  // world transform so it stays crisp at any zoom/rotation.
  const path = new Path2D();
  for (let e = 0; e < edges.length; e += 2) {
    const u = edges[e], v = edges[e + 1];
    path.moveTo(st.proj.px[u], st.proj.py[u]);
    path.lineTo(st.proj.px[v], st.proj.py[v]);
  }
  st.basePath = path;
  st.baseRaster = null; // force re-raster at the current zoom
  st.overlay = null; st.overlayDirty = true;
}

// Rasterize the street layer once at the current view transform (crisp at this
// zoom). Rebuilt only when the camera changes, not during animation playback.
function rebuildRaster(st) {
  const dpr = window.devicePixelRatio || 1;
  const cw = st.canvas.clientWidth, ch = st.canvas.clientHeight;
  if (!st.baseRaster) st.baseRaster = document.createElement('canvas');
  st.baseRaster.width = st.canvas.width;
  st.baseRaster.height = st.canvas.height;
  const b = st.baseRaster.getContext('2d');
  b.setTransform(dpr, 0, 0, dpr, 0, 0);
  b.translate(panX, panY);
  b.translate(cw / 2, ch / 2);
  b.scale(zoom, zoom);
  b.rotate(angle);
  b.translate(-cw / 2, -ch / 2);
  b.strokeStyle = '#3c4456';
  b.lineWidth = 1.1 / zoom;
  b.lineCap = 'round';
  b.lineJoin = 'round';
  if (st.basePath) b.stroke(st.basePath);
  // Remember the transform this bitmap was baked at, so a live gesture can blit
  // it with the delta transform instead of re-rasterizing every frame.
  st.czoom = zoom; st.cpanX = panX; st.cpanY = panY; st.cangle = angle;
}

// Cheap live blit: draw the cached street raster (+ accumulated overlay) under the
// delta transform from its baked camera to the current one. No re-stroking — keeps
// pan/zoom smooth regardless of street count; re-rasterized crisp once the gesture
// settles (see commitView).
function blitView(st) {
  const ctx = st.ctx, dpr = window.devicePixelRatio || 1;
  const cw = st.canvas.clientWidth, ch = st.canvas.clientHeight, cx = cw / 2, cy = ch / 2;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, st.canvas.width, st.canvas.height);
  const sc = zoom / st.czoom;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.translate(cx + panX, cy + panY);
  ctx.rotate(angle - st.cangle);
  ctx.scale(sc, sc);
  ctx.translate(-(cx + st.cpanX), -(cy + st.cpanY));
  ctx.drawImage(st.baseRaster, 0, 0, st.baseRaster.width, st.baseRaster.height, 0, 0, cw, ch);
  if (st.overlay) ctx.drawImage(st.overlay, 0, 0, st.overlay.width, st.overlay.height, 0, 0, cw, ch);
}

// Incrementally accumulate the wavefront for line-based algorithms: only the
// new segments are stroked each frame (avoids O(n^2) full redraws).
function updateOverlay(st, algoKey, tr, nseg) {
  const dpr = window.devicePixelRatio || 1;
  const cw = st.canvas.clientWidth, ch = st.canvas.clientHeight, P = st.proj;
  if (!st.overlay) { st.overlay = document.createElement('canvas'); st.overlayAlgo = null; st.overlayCount = 0; }
  if (st.overlay.width !== st.canvas.width || st.overlay.height !== st.canvas.height) {
    st.overlay.width = st.canvas.width; st.overlay.height = st.canvas.height;
    st.overlayAlgo = null; st.overlayCount = 0;
  }
  const o = st.overlay.getContext('2d');
  if (st.overlayAlgo !== algoKey || st.overlayDirty || nseg < st.overlayCount) {
    o.setTransform(1, 0, 0, 1, 0, 0);
    o.clearRect(0, 0, st.overlay.width, st.overlay.height);
    st.overlayCount = 0; st.overlayAlgo = algoKey; st.overlayDirty = false;
  }
  if (nseg > st.overlayCount) {
    o.setTransform(dpr, 0, 0, dpr, 0, 0);
    o.translate(panX, panY); o.translate(cw / 2, ch / 2); o.scale(zoom, zoom); o.rotate(angle); o.translate(-cw / 2, -ch / 2);
    o.strokeStyle = tr.color; o.globalAlpha = 0.85; o.lineWidth = 1.7 / zoom; o.lineCap = 'round';
    o.beginPath();
    for (let i = st.overlayCount; i < nseg; i++) { const u = tr.segU[i], v = tr.segV[i]; o.moveTo(P.px[u], P.py[u]); o.lineTo(P.px[v], P.py[v]); }
    o.stroke();
    st.overlayCount = nseg;
  }
}

// Invalidate cached street rasters (call when zoom/pan/rotation changes).
function markViewDirty() {
  for (const k in cs) if (cs[k]) { cs[k].baseRaster = null; cs[k].overlayDirty = true; }
}

function visibleStates() {
  return view === 'single' ? [['big', selected]] : ALGOS.map(a => [a.key, a.key]);
}

function renderState(st, algoKey, frac, live) {
  const ctx = st.ctx, dpr = window.devicePixelRatio || 1, tr = traces[algoKey];
  const cw = st.canvas.clientWidth, ch = st.canvas.clientHeight, P = st.proj, z = zoom;
  const k = tr ? Math.min(tr.ne - 1, Math.floor(frac * (tr.ne - 1))) : 0;
  if (live && st.baseRaster) {
    // Gesture in progress: just blit the cached layers with the delta transform.
    blitView(st);
  } else {
    if (!st.baseRaster) rebuildRaster(st);
    // Accumulate the wavefront incrementally (line algorithms only).
    if (tr && algoKey !== 'cch') updateOverlay(st, algoKey, tr, tr.segPrefix[k]);
    // Composite in device space: cached street layer + accumulated wavefront.
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, st.canvas.width, st.canvas.height);
    ctx.drawImage(st.baseRaster, 0, 0);
    if (tr && algoKey !== 'cch' && st.overlay) ctx.drawImage(st.overlay, 0, 0);
  }

  // World transform for the cheap, per-frame vector bits.
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.translate(panX, panY);
  ctx.translate(cw / 2, ch / 2);
  ctx.scale(zoom, zoom);
  ctx.rotate(angle);
  ctx.translate(-cw / 2, -ch / 2);
  if (tr) {
    if (algoKey === 'cch') {
      // CCH explores via shortcuts; show the visited nodes (few hundred).
      const nset = tr.setPrefix[k];
      const rad = (view === 'single' ? 3.2 : 2.2) / z;
      ctx.fillStyle = tr.color; ctx.globalAlpha = 0.9;
      for (let i = 0; i < nset; i++) {
        const nd = tr.nodes[i];
        ctx.beginPath(); ctx.arc(P.px[nd], P.py[nd], rad, 0, 7); ctx.fill();
      }
      ctx.globalAlpha = 1;
    } else {
      // Bright frontier = only the most recent segments (bounded cost per frame).
      const nseg = tr.segPrefix[k];
      const f0 = Math.max(0, nseg - 500);
      ctx.strokeStyle = tr.color; ctx.globalAlpha = 1; ctx.lineWidth = 2.7 / z; ctx.lineCap = 'round';
      ctx.beginPath();
      for (let i = f0; i < nseg; i++) { const u = tr.segU[i], v = tr.segV[i]; ctx.moveTo(P.px[u], P.py[u]); ctx.lineTo(P.px[v], P.py[v]); }
      ctx.stroke();
    }
    if (frac >= 0.999 && tr.path.length > 1) {
      ctx.strokeStyle = '#ffd27a'; ctx.lineWidth = (view === 'single' ? 4 : 3) / z; ctx.globalAlpha = 1;
      ctx.beginPath(); ctx.moveTo(P.px[tr.path[0]], P.py[tr.path[0]]);
      for (let i = 1; i < tr.path.length; i++) ctx.lineTo(P.px[tr.path[i]], P.py[tr.path[i]]);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }
  // endpoints
  const dot = (node, color) => {
    if (node < 0) return;
    ctx.fillStyle = color; ctx.strokeStyle = '#0a0d13'; ctx.lineWidth = 1.5 / z;
    ctx.beginPath(); ctx.arc(P.px[node], P.py[node], (view === 'single' ? 6 : 5) / z, 0, 7); ctx.fill(); ctx.stroke();
  };
  dot(src, '#34d399'); dot(dst, '#f87171');

  if (labelsEnabled && view === 'single' && topStreets.length) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.font = '11px Inter, system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    const placed = [];
    for (const L of topStreets) {
      const wx = P.offx + (L.lon - P.minLo) * P.cos * P.scale;
      const wy = P.h - (P.offy + (L.lat - P.minLa) * P.scale);
      const [sx, sy] = fwd(st, wx, wy);
      if (sx < 4 || sy < 8 || sx > cw - 4 || sy > ch - 8) continue;
      const tw = ctx.measureText(L.name).width;
      const box = { x: sx - 1, y: sy - 7, w: tw + 8, h: 14 };
      if (placed.some(b => !(box.x > b.x + b.w || box.x + box.w < b.x || box.y > b.y + b.h || box.y + box.h < b.y))) continue;
      placed.push(box);
      ctx.fillStyle = 'rgba(10,13,19,0.72)'; ctx.fillRect(box.x, box.y, box.w, box.h);
      ctx.fillStyle = '#cdd5e3'; ctx.fillText(L.name, sx + 3, sy);
    }
  }
}

function curCount(algoKey, frac) {
  const tr = traces[algoKey]; if (!tr) return 0;
  const k = Math.min(tr.ne - 1, Math.floor(frac * (tr.ne - 1)));
  return tr.setPrefix[k];
}

// During a pan/zoom gesture: blit cached layers only (cheap), no counters.
function renderLive() {
  for (const [stKey, algoKey] of visibleStates()) renderState(cs[stKey], algoKey, frac, true);
}
// Re-rasterize crisp shortly after the last gesture event (debounced).
function scheduleCommit() {
  interacting = true;
  if (commitTimer) clearTimeout(commitTimer);
  commitTimer = setTimeout(commitView, 130);
}
function commitView() {
  if (commitTimer) { clearTimeout(commitTimer); commitTimer = null; }
  interacting = false;
  markViewDirty();
  renderAll(frac);
}

function renderAll(frac) {
  for (const [stKey, algoKey] of visibleStates()) renderState(cs[stKey], algoKey, frac);
  // counters
  for (const a of ALGOS) {
    const c = curCount(a.key, frac);
    if ($('cnt-' + a.key)) $('cnt-' + a.key).textContent = c.toLocaleString();
    if ($('selc-' + a.key)) $('selc-' + a.key).textContent = c.toLocaleString();
  }
  updateBars(frac); updateHeadline(frac); updateCaption(frac);
  $('pct').textContent = Math.round(frac * 100) + '%';
}

function updateBars(frac) {
  let maxV = 1;
  for (const a of ALGOS) if (traces[a.key]) maxV = Math.max(maxV, traces[a.key].visited);
  for (const a of ALGOS) {
    const v = curCount(a.key, frac);
    $('bar-' + a.key).style.width = (100 * v / maxV) + '%';
    $('barn-' + a.key).textContent = v.toLocaleString();
  }
}

function updateHeadline(frac) {
  const cc = curCount('cch', frac);
  // Compare CCH against the selected algorithm (single view); default to Dijkstra
  // in the compare grid. If CCH itself is selected, hide the comparison.
  const ref = (view === 'single') ? selected : 'dijkstra';
  const hideCmp = (view === 'single' && selected === 'cch');
  $('hl').textContent = cc.toLocaleString();
  const vs = $('vs-label'), hr = $('hr'), rw = $('ratio-wrap');
  if (hideCmp) {
    vs.style.display = 'none';
    hr.style.display = 'none';
    rw.style.display = 'none';
  } else {
    vs.style.display = '';
    hr.style.display = '';
    rw.style.display = '';
    const rc = curCount(ref, frac);
    vs.textContent = 'vs ' + nameOf(ref);
    hr.textContent = rc.toLocaleString();
    hr.style.color = colorOf(ref);
    $('ratio').textContent = cc > 0 ? Math.round(rc / Math.max(1, cc)) + '×' : '—';
  }
  $('agree').style.visibility = frac >= 0.999 ? 'visible' : 'hidden';
}

function fmtDist(m) {
  return m >= 1000 ? (m / 1000).toFixed(m >= 10000 ? 0 : 1) + ' km' : Math.round(m) + ' m';
}
function fmtTime(sec) {
  const t = Math.round(sec);
  if (t < 60) return t + ' s';
  const min = Math.round(sec / 60);
  if (min < 60) return min + ' min';
  return Math.floor(min / 60) + ' h ' + (min % 60) + ' min';
}
// Measure pure (non-instrumented) query time per algorithm: grow the iteration
// count until the total is reliably measurable, then report ms per query.
function benchOne(key) {
  engine.bench_run(key, src, dst, 1); // warm up
  let iters = 2, total = 0;
  while (true) {
    const t0 = performance.now();
    engine.bench_run(key, src, dst, iters);
    total = performance.now() - t0;
    if (total >= 12 || iters >= 8192) break;
    iters *= 4;
  }
  return total / iters; // ms per single query
}
function measureTimes() {
  if (src === -1 || dst === -1) return;
  algoTimes = {};
  for (const a of ALGOS) {
    try { algoTimes[a.key] = benchOne(a.key); } catch (_) { algoTimes[a.key] = null; }
  }
  updateTimes();
}
function fmtMs(ms) {
  if (ms == null) return '—';
  if (ms < 0.001) return (ms * 1e6).toFixed(0) + ' ns';
  if (ms < 1) return (ms * 1000).toFixed(ms < 0.01 ? 1 : 0) + ' µs';
  if (ms < 10) return ms.toFixed(2) + ' ms';
  return ms.toFixed(1) + ' ms';
}
function updateTimes() {
  for (const a of ALGOS) {
    const el = $('bart-' + a.key);
    if (el) el.textContent = fmtMs(algoTimes[a.key]);
  }
}

function updateRouteInfo() {
  if (routeStats && routeStats.length === 2) {
    $('route-dist').textContent = fmtDist(routeStats[0]);
    $('route-time').textContent = fmtTime(routeStats[1]);
  } else {
    $('route-dist').textContent = '—';
    $('route-time').textContent = '—';
  }
}

function updateCaption(frac) {
  let t;
  if (frac < 0.04) t = 'Start (green) and destination (red) set. Press play to watch each search spread.';
  else if (frac < 0.4) t = 'Dijkstra spreads in every direction; CCH barely moves.';
  else if (frac < 0.85) t = 'A* leans toward the target; CCH is already nearly done.';
  else t = 'Same route found — CCH touched far fewer nodes.';
  $('cap').textContent = t;
}

function onMapClick(canvas, e) {
  if (suppressClick) { suppressClick = false; return; }
  const st = Object.values(cs).find(s => s.canvas === canvas);
  if (!st || !st.proj) return;
  const P = st.proj, r = canvas.getBoundingClientRect();
  const [wx, wy] = inv(st, e.clientX - r.left, e.clientY - r.top);
  const lon = P.minLo + (wx - P.offx) / (P.cos * P.scale);
  const lat = P.minLa + (P.h - wy - P.offy) / P.scale;
  const node = engine.nearest_routable(lat, lon);
  if (src === -1 || (src !== -1 && dst !== -1)) { src = node; dst = -1; }
  else { dst = node; }
  if (src !== -1 && dst !== -1) runAll();
  else { renderAll(0); $('cap').textContent = 'Start set — click again for the destination.'; }
}

function pickPreset(i) { const p = presetPairs[i]; src = p.s; dst = p.t; runAll(); }

function runAll() {
  if (src === -1 || dst === -1) return;
  for (const kk in cs) if (cs[kk]) cs[kk].overlayDirty = true;
  traces = {};
  for (const a of ALGOS) traces[a.key] = processTrace(engine.run(a.key, src, dst));
  // Distance + time of the found route (same for every algorithm). Metric-independent.
  const rpath = (traces.cch && traces.cch.path.length > 1) ? traces.cch.path
              : (traces[selected] ? traces[selected].path : []);
  routeStats = rpath.length > 1 ? engine.route_stats(Uint32Array.from(rpath)) : null;
  updateRouteInfo();
  measureTimes();
  frac = 0; $('scrub').value = 0; renderAll(0); play();
}

function processTrace(t) {
  const ne = t.kind.length;
  const segU = [], segV = [], nodes = [];
  const segPrefix = new Int32Array(ne), setPrefix = new Int32Array(ne);
  let segs = 0, sets = 0;
  for (let i = 0; i < ne; i++) {
    const k = t.kind[i];
    if (k === 1) { segU.push(t.a[i]); segV.push(t.b[i]); segs++; }
    else if (k === 0) { nodes.push(t.a[i]); sets++; }
    segPrefix[i] = segs; setPrefix[i] = sets;
  }
  return { ne, segU, segV, nodes, segPrefix, setPrefix, path: t.path, color: colorOf(t.algo), visited: t.visited };
}

function setView(v) {
  view = v;
  $('view-single').classList.toggle('on', v === 'single');
  $('view-compare').classList.toggle('on', v === 'compare');
  $('bigwrap').style.display = v === 'single' ? 'block' : 'none';
  $('grid').style.display = v === 'compare' ? 'grid' : 'none';
  // size+project the now-visible canvases
  if (v === 'single') prepareState(cs.big);
  else for (const a of ALGOS) prepareState(cs[a.key]);
  renderAll(frac);
}

function setSelected(k) {
  selected = k;
  for (const a of ALGOS) $('sel-' + a.key).classList.toggle('on', a.key === k);
  if (view === 'single') { prepareState(cs.big); renderAll(frac); }
}

function tick() {
  if (!playing) return;
  frac = Math.min(1, frac + 0.006);
  $('scrub').value = Math.round(frac * 1000);
  renderAll(frac);
  if (frac >= 1) { playing = false; $('play').textContent = '▶'; return; }
  raf = requestAnimationFrame(tick);
}
function play() { if (frac >= 1) frac = 0; playing = true; $('play').textContent = '⏸'; raf = requestAnimationFrame(tick); }
function pause() { playing = false; $('play').textContent = '▶'; if (raf) cancelAnimationFrame(raf); }
function setFrac(f) { pause(); frac = Math.max(0, Math.min(1, f)); $('scrub').value = Math.round(frac * 1000); renderAll(frac); }

function wireControls() {
  $('run').onclick = () => { frac = 0; runAll(); };
  $('play').onclick = () => playing ? pause() : play();
  $('back').onclick = () => setFrac(frac - 0.1);
  $('fwd').onclick = () => setFrac(frac + 0.1);
  $('scrub').oninput = () => setFrac($('scrub').value / 1000);
  $('preset').onchange = () => { frac = 0; pickPreset(+$('preset').value); };
  $('view-single').onclick = () => setView('single');
  $('view-compare').onclick = () => setView('compare');
  for (const a of ALGOS) $('sel-' + a.key).classList.toggle('on', a.key === selected);
  const setMetric = (m) => {
    metric = m;
    $('m-fastest').classList.toggle('on', m === 'fastest');
    $('m-shortest').classList.toggle('on', m === 'shortest');
    engine.customize(metric);
    if (src !== -1 && dst !== -1) runAll();
  };
  $('zin').onclick = () => { zoom = Math.min(60, zoom * 1.3); markViewDirty(); renderAll(frac); };
  $('zout').onclick = () => { zoom = Math.max(0.3, zoom / 1.3); markViewDirty(); renderAll(frac); };
  $('rotl').onclick = () => { angle -= Math.PI / 12; markViewDirty(); renderAll(frac); };
  $('rotr').onclick = () => { angle += Math.PI / 12; markViewDirty(); renderAll(frac); };
  $('resetview').onclick = () => { zoom = 1; panX = 0; panY = 0; angle = 0; markViewDirty(); renderAll(frac); };
  $('go-search').onclick = () => {
    const A = resolveInput($('from-text').value);
    const B = resolveInput($('to-text').value);
    const msg = $('searchmsg');
    if (A.node < 0 || B.node < 0) {
      msg.textContent = 'Not found: ' + (A.node < 0 ? $('from-text').value : $('to-text').value);
      msg.style.color = '#f5a3a3';
      return;
    }
    if (A.fellBack || B.fellBack) {
      msg.textContent = 'House number not mapped in OSM — using the street instead.';
      msg.style.color = '#e0b877';
    } else {
      msg.textContent = `routing: ${A.label} → ${B.label}`;
      msg.style.color = '#8b93a7';
    }
    src = A.node; dst = B.node; frac = 0; runAll();
  };
  $('to-text').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('go-search').click(); });
  $('labels-toggle').onchange = (e) => { labelsEnabled = e.target.checked; renderAll(frac); };
  $('m-fastest').onclick = () => setMetric('fastest');
  $('m-shortest').onclick = () => setMetric('shortest');
  window.addEventListener('resize', () => {
    if (view === 'single') prepareState(cs.big); else for (const a of ALGOS) prepareState(cs[a.key]);
    renderAll(frac);
  });
}

boot().catch(e => { $('status').textContent = 'error: ' + e; console.error(e); });
