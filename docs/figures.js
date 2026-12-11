// Figures of the documentation. Every curve is computed with the simulation's own modules (the same functions the
// ocean runs), so the figures cannot drift from the code. Each chart exports as SVG (for the paper) and CSV.
import * as SS from '/SeaStateVirtualLab/Assets/Ocean/SeaSpectrum.js';
import * as RS from '/SeaStateVirtualLab/Assets/Ocean/RippleSpectrum.js';
import * as DS from '/SeaStateVirtualLab/Assets/Ocean/DirectionalSpreading.js';
import * as EL from '/SeaStateVirtualLab/Assets/Ocean/Elfouhaily.js';
import * as WS from '/SeaStateVirtualLab/Assets/Ocean/WindSea.js';
import * as PB from '/SeaStateVirtualLab/Assets/Scripts/PhysicsBased.js';
import { whitecapCoverage } from '/SeaStateVirtualLab/Assets/Ocean/Foam.js';
import { slickField, slickCoverage, slickDamping, DEFAULT_SLICK_SETTINGS } from '/SeaStateVirtualLab/Assets/Ocean/Slicks.js';

const G = SS.G;
const TWO_PI = 2 * Math.PI;
const DEG = Math.PI / 180;
const NS = 'http://www.w3.org/2000/svg';
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const logspace = (a, b, n) => Array.from({ length: n }, (_, i) => a * Math.pow(b / a, i / (n - 1)));
const linspace = (a, b, n) => Array.from({ length: n }, (_, i) => a + (b - a) * i / (n - 1));

// ------------------------------------------------------------------------------------------------
// Formatting
const SUP = { '-': '⁻', 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹' };
export function fmt(v, digits = 3) {
  if (v == null || !isFinite(v)) return '–';
  const a = Math.abs(v);
  if (a === 0) return '0';
  if (a >= 1e5 || a < 1e-3) {
    const e = Math.floor(Math.log10(a)), m = v / Math.pow(10, e);
    return (Math.abs(m - 1) < 1e-9 ? '' : Number(m.toPrecision(digits)) + '×') + '10' + String(e).split('').map(c => SUP[c]).join('');
  }
  return String(Number(v.toPrecision(digits)));
}
const tickLabel = v => {
  const a = Math.abs(v);
  if (a > 0 && (a >= 1e5 || a < 1e-3)) return '10' + String(Math.round(Math.log10(a))).split('').map(c => SUP[c]).join('');
  return String(Number(v.toPrecision(6)));
};

// ------------------------------------------------------------------------------------------------
// Scales and ticks
function makeScale([d0, d1], [r0, r1], log) {
  const t = log ? v => Math.log(v) : v => v;
  const a = t(d0), b = t(d1);
  const f = v => r0 + (t(v) - a) / (b - a) * (r1 - r0);
  f.inv = p => { const u = a + (p - r0) / (r1 - r0) * (b - a); return log ? Math.exp(u) : u; };
  return f;
}
function linearTicks(d0, d1, n = 5) {
  const span = d1 - d0, raw = span / n, p = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map(m => m * p).find(s => span / s <= n) || 10 * p;
  const out = [];
  for (let v = Math.ceil(d0 / step - 1e-9) * step; v <= d1 + step * 1e-9; v += step) out.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  return out;
}
function logTicks(d0, d1) {
  const e0 = Math.ceil(Math.log10(d0) - 1e-9), e1 = Math.floor(Math.log10(d1) + 1e-9);
  const decades = [];
  for (let e = e0; e <= e1; e++) decades.push(Math.pow(10, e));
  if (e1 - e0 >= 2) {
    const every = Math.ceil((e1 - e0 + 1) / 7);
    return decades.filter((_, i) => i % every == 0);
  }
  const out = [];
  for (let e = e0 - 1; e <= e1; e++) for (const m of [1, 2, 5]) { const v = m * Math.pow(10, e); if (v >= d0 * (1 - 1e-9) && v <= d1 * (1 + 1e-9)) out.push(v); }
  return out;
}

function svgEl(tag, attrs = {}, parent) {
  const e = document.createElementNS(NS, tag);
  for (const k in attrs) if (attrs[k] != null) e.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(e);
  return e;
}
function htmlEl(tag, cls, parent, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  if (parent) parent.appendChild(e);
  return e;
}
const seriesColor = s => s.color || `var(--s${s.slot || 1})`;

// ------------------------------------------------------------------------------------------------
// LINE CHART: {title, xLabel, yLabel, xLog, yLog, x: [min, max], y: [min, max], series: [{name, slot, points: [[x, y]],
// dash, width}], refsX: [{x, label}], refsY: [{y, label}], fmtX, fmtY, height, directLabels (default: <= 4 series),
// legend (default: >= 2 series), xTicks, yTicks}
export class LineChart {
  constructor(host, spec) {
    this.host = host;
    host.classList.add('fig-body');
    this.titleEl = htmlEl('div', 'chart-title', host);
    this.legendEl = htmlEl('div', 'legend', host);
    this.svg = svgEl('svg', { class: 'chart', role: 'img' }, host);
    this.tip = htmlEl('div', 'tooltip', host);
    this.set(spec);
    let w = 0;
    new ResizeObserver(() => { if (host.clientWidth != w) { w = host.clientWidth; this.render(); } }).observe(host);
    host._exportables = host._exportables || [];
    host._exportables.push(this);
  }
  set(spec) { this.spec = spec; this.render(); }
  render() {
    const s = this.spec, svg = this.svg, host = this.host;
    const W = Math.max(260, host.clientWidth), H = s.height || 250;
    const series = s.series.filter(x => x.points && x.points.length);
    const direct = s.directLabels ?? series.length <= 4;
    const m = { l: 58, r: s.marginRight ?? (direct && series.length > 1 ? 92 : 18), t: 10, b: 42 };
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('width', W); svg.setAttribute('height', H);
    svg.setAttribute('aria-label', s.title || s.yLabel || 'chart');
    svg.innerHTML = '';
    this.titleEl.textContent = s.title || '';
    this.titleEl.style.display = s.title ? '' : 'none';
    // Legend: two series or more
    this.legendEl.innerHTML = '';
    if ((s.legend ?? series.length >= 2)) {
      series.forEach(se => {
        const sp = htmlEl('span', '', this.legendEl);
        const i = htmlEl('i', se.dash ? 'dash' : '', sp);
        i.style.background = seriesColor(se); i.style.color = seriesColor(se);
        sp.appendChild(document.createTextNode(se.name));
      });
    }
    this.legendEl.style.display = this.legendEl.childNodes.length ? '' : 'none';
    // Domains
    const xs = [], ys = [];
    series.forEach(se => se.points.forEach(([x, y]) => {
      if (isFinite(x) && (!s.xLog || x > 0)) xs.push(x);
      if (isFinite(y) && (!s.yLog || y > 0)) ys.push(y);
    }));
    let xd = s.x || [Math.min(...xs), Math.max(...xs)];
    let yd = s.y ? [...s.y] : [Math.min(...ys), Math.max(...ys)];
    if (!s.y) {
      if (s.yLog) yd = [yd[0] / 1.5, yd[1] * 1.5];
      else { const p = (yd[1] - yd[0]) * 0.06 || 1; yd = [s.yZero !== false && yd[0] >= 0 ? 0 : yd[0] - p, yd[1] + p]; }
    }
    if (!(yd[1] > yd[0])) yd = [yd[0] - 1, yd[0] + 1];
    const X = makeScale(xd, [m.l, W - m.r], s.xLog), Y = makeScale(yd, [H - m.b, m.t], s.yLog);
    this.X = X; this.Y = Y; this.m = m; this.W = W; this.H = H;
    // Grid and axes
    const xt = s.xTicks || (s.xLog ? logTicks(...xd) : linearTicks(...xd, Math.max(3, Math.floor((W - m.l - m.r) / 80))));
    const yt = s.yTicks || (s.yLog ? logTicks(...yd) : linearTicks(...yd, 5));
    const grid = svgEl('g', { class: 'grid' }, svg), axis = svgEl('g', { class: 'axis' }, svg);
    yt.forEach(v => {
      const y = Y(v);
      svgEl('line', { x1: m.l, x2: W - m.r, y1: y, y2: y }, grid);
      svgEl('text', { x: m.l - 6, y: y + 3.5, 'text-anchor': 'end' }, axis).textContent = (s.fmtYTick || tickLabel)(v);
    });
    xt.forEach(v => {
      const x = X(v);
      svgEl('line', { x1: x, x2: x, y1: H - m.b, y2: H - m.b + 4 }, axis);
      svgEl('text', { x, y: H - m.b + 16, 'text-anchor': 'middle' }, axis).textContent = (s.fmtXTick || tickLabel)(v);
    });
    svgEl('line', { x1: m.l, x2: W - m.r, y1: H - m.b, y2: H - m.b }, axis);
    if (s.xLabel) svgEl('text', { class: 'axis-label', x: (m.l + W - m.r) / 2, y: H - 6, 'text-anchor': 'middle' }, svg).textContent = s.xLabel;
    if (s.yLabel) svgEl('text', { class: 'axis-label', x: 12, y: (m.t + H - m.b) / 2, 'text-anchor': 'middle',
      transform: `rotate(-90 12 ${(m.t + H - m.b) / 2})` }, svg).textContent = s.yLabel;
    // Clip
    const id = 'clip' + Math.random().toString(36).slice(2);
    const clip = svgEl('clipPath', { id }, svgEl('defs', {}, svg));
    svgEl('rect', { x: m.l, y: m.t - 2, width: W - m.l - m.r, height: H - m.t - m.b + 4 }, clip);
    // Reference lines
    const refs = svgEl('g', { class: 'ref' }, svg);
    (s.refsX || []).forEach(r => {
      if (!(r.x >= Math.min(...xd) && r.x <= Math.max(...xd))) return;
      const x = X(r.x);
      svgEl('line', { x1: x, x2: x, y1: m.t, y2: H - m.b }, refs);
      if (r.label) svgEl('text', { x: x + 4, y: m.t + 10 + (r.row || 0) * 12, 'text-anchor': r.anchor || 'start' }, refs).textContent = r.label;
    });
    (s.refsY || []).forEach(r => {
      if (!(r.y >= Math.min(...yd) && r.y <= Math.max(...yd))) return;
      const y = Y(r.y);
      svgEl('line', { x1: m.l, x2: W - m.r, y1: y, y2: y }, refs);
      if (r.label) svgEl('text', { x: W - m.r - 4, y: y - 4, 'text-anchor': 'end' }, refs).textContent = r.label;
    });
    // Series
    const plot = svgEl('g', { 'clip-path': `url(#${id})` }, svg);
    const ends = [];
    series.forEach(se => {
      let d = '', pen = false, last = null;
      se.points.forEach(([x, y]) => {
        const ok = isFinite(x) && isFinite(y) && (!s.xLog || x > 0) && (!s.yLog || y > 0);
        if (!ok) { pen = false; return; }
        const px = X(x), py = clamp(Y(y), -1e4, 1e4);
        d += (pen ? 'L' : 'M') + px.toFixed(2) + ' ' + py.toFixed(2);
        pen = true;
        if (px <= W - m.r + 0.5 && py >= m.t - 1 && py <= H - m.b + 1) last = [px, py];
      });
      const path = svgEl('path', { class: 'series', d }, plot);
      path.style.stroke = seriesColor(se);
      if (se.dash) path.setAttribute('stroke-dasharray', '6 4');
      if (se.width) path.style.strokeWidth = se.width;
      if (se.markers) se.points.forEach(([x, y]) => {
        if (!(isFinite(x) && isFinite(y))) return;
        const c = svgEl('circle', { cx: X(x), cy: Y(y), r: 4.5, class: 'hover-dot' }, plot);
        c.style.fill = seriesColor(se);
      });
      if (last) ends.push({ se, x: last[0], y: last[1] });
    });
    // Direct labels at the end of the lines, pushed apart
    if (direct && series.length > 1) {
      ends.sort((a, b) => a.y - b.y);
      for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 13) ends[i].y = ends[i - 1].y + 13;
      ends.forEach(e => {
        svgEl('text', { class: 'direct-label', x: Math.min(e.x, W - m.r) + 6, y: e.y + 4 }, svg).textContent = e.se.label || e.se.name;
      });
    }
    // Hover: crosshair, a dot per series, tooltip
    const hover = svgEl('g', { style: 'display:none' }, svg);
    const cross = svgEl('line', { class: 'crosshair', y1: m.t, y2: H - m.b }, hover);
    const dots = series.map(se => { const c = svgEl('circle', { r: 4, class: 'hover-dot' }, hover); c.style.fill = seriesColor(se); return c; });
    const overlay = svgEl('rect', { x: m.l, y: m.t, width: W - m.l - m.r, height: H - m.t - m.b, fill: 'transparent' }, svg);
    const fx = s.fmtX || (v => fmt(v)), fy = s.fmtY || (v => fmt(v));
    const move = ev => {
      const r = svg.getBoundingClientRect();
      const px = (ev.clientX - r.left) * W / r.width;
      if (px < m.l || px > W - m.r) return leave();
      hover.style.display = '';
      cross.setAttribute('x1', px); cross.setAttribute('x2', px);
      const rows = [];
      series.forEach((se, i) => {
        let best = null, bd = Infinity;
        se.points.forEach(p => {
          if (!(isFinite(p[0]) && isFinite(p[1])) || (s.yLog && p[1] <= 0)) return;
          const dd = Math.abs(X(p[0]) - px);
          if (dd < bd) { bd = dd; best = p; }
        });
        if (!best || bd > 40) { dots[i].style.display = 'none'; return; }
        dots[i].style.display = '';
        dots[i].setAttribute('cx', X(best[0])); dots[i].setAttribute('cy', Y(best[1]));
        rows.push(`<div><i style="background:${seriesColor(se)}"></i>${se.name}: <b>${fy(best[1], se)}</b>${s.showX ? ' at ' + fx(best[0]) : ''}</div>`);
      });
      this.tip.innerHTML = `<div class="tt-head">${s.xName || s.xLabel || 'x'}: ${fx(X.inv(px))}</div>` + rows.join('');
      this.tip.style.display = 'block';
      const hr = host.getBoundingClientRect(), tw = this.tip.offsetWidth;
      let left = ev.clientX - hr.left + 14;
      if (left + tw > hr.width) left = ev.clientX - hr.left - tw - 14;
      this.tip.style.left = Math.max(0, left) + 'px';
      this.tip.style.top = (ev.clientY - hr.top + 12) + 'px';
    };
    const leave = () => { hover.style.display = 'none'; this.tip.style.display = 'none'; };
    overlay.addEventListener('pointermove', move);
    overlay.addEventListener('pointerdown', move);
    overlay.addEventListener('pointerleave', leave);
  }
  csv() {
    const rows = ['series,x,y'];
    this.spec.series.forEach(se => se.points.forEach(([x, y]) => rows.push(`"${se.name}",${x},${y}`)));
    return rows.join('\n');
  }
}

// ------------------------------------------------------------------------------------------------
// Export: SVG with the computed colours inlined (the CSS variables do not travel), CSV, PNG for canvases
function download(name, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function inlineSVG(svg) {
  const clone = svg.cloneNode(true);
  const src = svg.querySelectorAll('*'), dst = clone.querySelectorAll('*');
  const props = ['fill', 'stroke', 'stroke-width', 'stroke-dasharray', 'font-size', 'font-family', 'font-weight', 'opacity', 'fill-opacity'];
  src.forEach((e, i) => {
    const cs = getComputedStyle(e);
    props.forEach(p => { const v = cs.getPropertyValue(p); if (v) dst[i].style.setProperty(p, v); });
  });
  clone.setAttribute('xmlns', NS);
  const bg = svgEl('rect', { x: 0, y: 0, width: '100%', height: '100%' });
  bg.style.fill = getComputedStyle(svg.closest('figure') || document.body).backgroundColor || '#fff';
  clone.insertBefore(bg, clone.firstChild);
  return new XMLSerializer().serializeToString(clone);
}
function addTools(figure) {
  const cap = figure.querySelector('figcaption');
  if (!cap || cap.querySelector('.fig-tools')) return;
  const tools = htmlEl('span', 'fig-tools ui', null);
  cap.insertBefore(tools, cap.firstChild);
  const id = figure.id || 'figure';
  const svgs = () => [...figure.querySelectorAll('svg.chart, svg.diagram')];
  const charts = () => [...figure.querySelectorAll('.fig-body')].flatMap(h => h._exportables || []);
  if (svgs().length) {
    const b = htmlEl('button', 'btn', tools, 'SVG'); b.title = 'Download the figure as SVG (one file per chart)';
    b.onclick = () => svgs().forEach((s, i, all) => download(`${id}${all.length > 1 ? '-' + (i + 1) : ''}.svg`,
      new Blob([inlineSVG(s)], { type: 'image/svg+xml' })));
  }
  if (charts().length) {
    const b = htmlEl('button', 'btn', tools, 'CSV'); b.title = 'Download the plotted data';
    b.onclick = () => charts().forEach((c, i, all) => download(`${id}${all.length > 1 ? '-' + (i + 1) : ''}.csv`,
      new Blob([c.csv()], { type: 'text/csv' })));
  }
  const canvases = [...figure.querySelectorAll('canvas')];
  if (canvases.length) {
    const b = htmlEl('button', 'btn', tools, 'PNG');
    b.onclick = () => canvases.forEach((c, i) => c.toBlob(blob => download(`${id}${canvases.length > 1 ? '-' + (i + 1) : ''}.png`, blob)));
  }
}

// Controls: <input data-k="name"> inside a figure. Returns the values and calls back on change
function controls(figure, onChange) {
  const inputs = [...figure.querySelectorAll('[data-k]')];
  const read = () => {
    const v = {};
    inputs.forEach(i => {
      let x = i.type == 'range' || i.type == 'number' ? Number(i.value) : i.value;
      if (i.dataset.log != null) x = Math.pow(10, x);
      v[i.dataset.k] = x;
      const out = figure.querySelector(`output[data-for="${i.dataset.k}"]`);
      if (out) out.textContent = (i.dataset.unit ? fmt(x) + ' ' + i.dataset.unit : (i.tagName == 'SELECT' ? '' : fmt(x)));
    });
    return v;
  };
  inputs.forEach(i => i.addEventListener('input', () => onChange(read())));
  onChange(read());
}

const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

// ================================================================================================
// FIGURES
// ================================================================================================

// Shared wind-sea states (Physics-based): the sea Generation gets for a model, wind and fetch
function seaOf(model, U, fetchKm, depthM = 30, extra = {}) {
  const st = { ...PB.DEFAULT_PHYSICS_STATE, model, windSpeed: U, fetchKm, depthM, ...extra };
  const target = PB.targetOf(st).sea;
  return SS.resolveSeaSettings({ ...target });
}
const MODEL_NAMES = { pm: 'Pierson–Moskowitz', jonswap: 'JONSWAP', tma: 'TMA', elfouhaily: 'Elfouhaily' };

// FIG: scale ladder of the layers ----------------------------------------------------------------
function figLadder(fig) {
  const host = fig.querySelector('.fig-body');
  const svg = svgEl('svg', { class: 'diagram', role: 'img', 'aria-label': 'Wavelength bands of the layers' }, host);
  host._exportables = [];
  const draw = v => {
    const Tp = v.Tp, N = v.quality == 'medium' ? 256 : 512;
    const L = SS.fftTileSize(Tp), kCut = SS.FFT_K_FRACTION * Math.PI * N / L;
    const lp = G * Tp * Tp / TWO_PI;
    const Lr = 2 * TWO_PI / kCut, kCutR = RS.RIPPLE_K_FRACTION * Math.PI * RS.RIPPLE_N / Lr;
    const Ld = 2 * TWO_PI / kCutR, kMaxD = RS.RIPPLE_K_FRACTION * Math.PI * RS.DETAIL_N / Ld;
    const dx = L / N;
    const W = Math.max(320, host.clientWidth), rowH = 40, top = 8, rows = [
      { name: 'Discrete waves (Gerstner, set by hand)', a: 20, b: 800, cls: 'data', note: 'any period' },
      { name: `FFT sea cascade  ${N}², tile ${fmt(L)} m`, a: TWO_PI / kCut, b: L, cls: 'gpu' },
      { name: `Ripple cascade  256², tile ${fmt(Lr)} m`, a: TWO_PI / kCutR, b: TWO_PI / kCut, cls: 'gpu' },
      { name: `Detail ripples  128² loop, tile ${fmt(Ld * 100)} cm`, a: TWO_PI / kMaxD, b: TWO_PI / kCutR, cls: 'gpu' },
      { name: 'Tail: slope variance only (roughness)', a: 1e-3, b: TWO_PI / kMaxD, cls: '' },
    ];
    const H = top + rows.length * rowH + 74;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('width', W); svg.setAttribute('height', H);
    svg.innerHTML = '';
    const l = 16, r = W - 16, X = makeScale([1e-3, 2e3], [l, r], true);
    rows.forEach((row, i) => {
      const y = top + i * rowH;
      svgEl('text', { x: l, y: y + 12 }, svg).textContent = row.name;
      const x0 = X(Math.max(1e-3, row.a)), x1 = X(Math.min(2e3, row.b));
      const rect = svgEl('rect', { x: x0, y: y + 18, width: Math.max(2, x1 - x0), height: 12, rx: 3, class: 'box ' + row.cls }, svg);
      if (row.note) rect.setAttribute('stroke-dasharray', '4 3');
      const lab = `${fmt(row.a < 0.0011 ? NaN : row.a)}–${fmt(row.b)} m`;
      if (row.a >= 0.0011) svgEl('text', { class: 'small', x: x1 + 6 < r - 60 ? x1 + 6 : x0 - 6, y: y + 28,
        'text-anchor': x1 + 6 < r - 60 ? 'start' : 'end' }, svg).textContent = row.note ? row.note : lab;
    });
    // Markers: peak, whitecap scales, small breakers, slick cut-off, gravity-capillary minimum
    const axisY = top + rows.length * rowH + 8;
    svgEl('line', { x1: l, x2: r, y1: axisY, y2: axisY, class: 'arrow', style: 'marker-end:none' }, svg);
    [1e-3, 1e-2, 1e-1, 1, 10, 100, 1000].forEach(t => {
      svgEl('line', { x1: X(t), x2: X(t), y1: axisY, y2: axisY + 4, class: 'arrow', style: 'marker-end:none' }, svg);
      svgEl('text', { class: 'small', x: X(t), y: axisY + 15, 'text-anchor': 'middle' }, svg).textContent =
        t < 0.01 ? '1 mm' : t < 0.1 ? '1 cm' : t < 1 ? '10 cm' : t + ' m';
    });
    svgEl('text', { class: 'small', x: r, y: axisY + 28, 'text-anchor': 'end' }, svg).textContent = 'wavelength (log scale)';
    const marks = [
      { x: lp, label: `peak λp = ${fmt(lp)} m`, row: 0 },
      ...[0, 1, 2, 3].map(i => ({ x: 4 * dx * Math.pow(2, i), label: i == 0 ? 'whitecap scales' : '', row: 1, tick: true })),
      { x: 1, label: 'small breakers 1–2 m, slick cut-off 1 m', row: 2 },
      { x: 0.017, label: '1.7 cm gravity–capillary', row: 1 },
    ];
    marks.forEach(mk => {
      const x = X(mk.x);
      svgEl('line', { x1: x, x2: x, y1: top + 16, y2: axisY, style: 'stroke:var(--text-3);stroke-dasharray:2 3;stroke-width:1' }, svg);
      if (mk.label) svgEl('text', { class: 'small', x: clamp(x, l + 60, r - 60), y: axisY + 40 + mk.row * 12, 'text-anchor': 'middle' }, svg).textContent = mk.label;
    });
  };
  let last;
  controls(fig, v => { last = v; draw(v); });
  new ResizeObserver(() => last && draw(last)).observe(host);
}

// FIG: trochoid, Jacobian and the slope of the displaced surface --------------------------------
function figJacobian(fig) {
  const [h1, h2, h3] = fig.querySelectorAll('.fig-body');
  const prof = new LineChart(h1, { series: [] }), jac = new LineChart(h2, { series: [] }), slope = new LineChart(h3, { series: [] });
  controls(fig, v => {
    const ak = v.ak, lam = v.lambda, n = 600, k = TWO_PI, a = ak / k;
    const P = [], Pr = [], J = [], S = [], S0 = [];
    for (let i = 0; i <= n; i++) {
      const x0 = 2 * i / n, th = k * x0;
      const x = x0 + lam * a * Math.cos(th), y = a * Math.sin(th);
      const j = 1 - lam * ak * Math.sin(th);
      P.push([x, y]); Pr.push([x0, y]); J.push([x, j]);
      S0.push([x, ak * Math.cos(th)]);
      S.push([x, ak * Math.cos(th) / j]);
    }
    const common = { x: [0.05, 1.95], xLabel: 'x / wavelength', fmtX: v => fmt(v), height: 190, marginRight: 24, directLabels: false };
    prof.set({ ...common, title: 'Surface profile', yLabel: 'height / wavelength', y: [-0.1, 0.1],
      series: [{ name: 'rest position (λ = 0)', slot: 1, points: Pr, dash: true }, { name: `displaced (λ = ${fmt(lam)})`, slot: 2, points: P }] });
    jac.set({ ...common, title: 'Jacobian J = 1 + ∂Dx/∂x', yLabel: 'J', y: [-0.6, 2], refsY: [{ y: 0.6, label: 'breaking threshold 0.6' }, { y: 0, label: 'fold (loop)' }],
      series: [{ name: 'J', slot: 3, points: J }] });
    slope.set({ ...common, title: 'Slope seen by the shading', yLabel: 'dh/dx', yZero: false,
      series: [{ name: 'at rest position: a k cos θ', slot: 1, points: S0, dash: true }, { name: 'displaced: a k cos θ / J', slot: 2, points: S }] });
  });
}

// FIG: ripples strained by the long wave (Longuet-Higgins & Stewart) ----------------------------
function figStrain(fig) {
  const chart = new LineChart(fig.querySelector('.fig-body'), { series: [] });
  controls(fig, v => {
    const AK = v.AK, sf = v.strain, K = TWO_PI, A = AK / K, kr = TWO_PI * 10, ar = 0.006, n = 2400;
    const base = [], rip = [];
    for (let i = 0; i <= n; i++) {
      const x0 = -0.1 + 1.2 * i / n, th = K * x0;
      const x = x0 + A * Math.cos(th), y = A * Math.sin(th);
      const J = 1 - AK * Math.sin(th);
      const Js = Math.max(0.6, 1 + sf * (J - 1)); // as inverseStretch: principal stretch clamped at 0.6
      base.push([x, y]);
      rip.push([x, y + ar / Js * Math.sin(kr * x0)]);
    }
    chart.set({ x: [0, 1], y: [-0.085, 0.085], xLabel: 'x / long wavelength', yLabel: 'height / long wavelength', height: 280, directLabels: false,
      series: [{ name: 'long wave', slot: 1, points: base, dash: true }, { name: `with ripples, strain ×${sf}`, slot: 2, points: rip, width: 1.4 }] });
  });
}

// FIG: wind-dependent quantities of the ripples and the whitecaps ---------------------------------
function figWind(fig) {
  const hosts = fig.querySelectorAll('.fig-body');
  const U = linspace(0, 25, 251), U20 = linspace(0, 20, 201);
  new LineChart(hosts[0], { title: 'Cox & Munk (1954) mean square slope, clean sea', xLabel: 'U₁₀ (m/s)', yLabel: 'σ²', height: 210,
    fmtX: v => fmt(v) + ' m/s', series: [
      { name: 'total', slot: 1, points: U20.map(u => { const c = RS.coxMunk(u); return [u, c.up + c.cross]; }) },
      { name: 'upwind', slot: 2, points: U20.map(u => [u, RS.coxMunk(u).up]) },
      { name: 'crosswind', slot: 3, points: U20.map(u => [u, RS.coxMunk(u).cross]) }] });
  new LineChart(hosts[1], { title: 'Directional spread of the ripples (spreadMode "wind")', xLabel: 'U₁₀ (m/s)', yLabel: 'σθ (deg)', height: 210,
    y: [0, 70], fmtX: v => fmt(v) + ' m/s (' + fmt(v * 1.94384) + ' kn)', fmtY: v => fmt(v) + '°',
    refsX: [{ x: 7 / 1.94384, label: '7 kn' }, { x: 30 / 1.94384, label: '30 kn' }],
    series: [{ name: 'spread', slot: 1, points: U.map(u => [u, RS.spreadForWind(u)]) }] });
  new LineChart(hosts[2], { title: 'Light-wind onset (lightWind "onset")', xLabel: 'U₁₀ (m/s)', yLabel: 'share of Cox & Munk', height: 210,
    y: [0, 1.05], fmtX: v => fmt(v) + ' m/s', refsX: [{ x: 1.3, label: '1.3' }, { x: 3, label: '3 m/s' }],
    series: [{ name: 'factor', slot: 1, points: linspace(0, 5, 201).map(u => [u, RS.lightWindFactor(u, 'onset')]) }] });
  new LineChart(hosts[3], { title: 'Whitecap coverage, Monahan & O’Muircheartaigh (1980)', xLabel: 'U₁₀ (m/s)', yLabel: 'W (%)', yLog: true,
    y: [1e-3, 50], height: 210, fmtX: v => fmt(v) + ' m/s', fmtY: v => fmt(v) + ' %',
    series: [{ name: 'W', slot: 1, points: U.slice(10).map(u => [u, 100 * whitecapCoverage(u)]) }] });
}

// FIG: surface slicks: the mask and the slopes -----------------------------------------------------
function figSlicks(fig) {
  const canvas = fig.querySelector('canvas');
  const N = 256;
  let field = null;
  const draw = v => {
    if (!field) field = slickField(1, N);
    const S = Math.min(360, fig.querySelector('.slick-canvas').clientWidth || 360), dpr = window.devicePixelRatio || 1;
    canvas.width = N; canvas.height = N;
    canvas.style.width = S + 'px'; canvas.style.height = S + 'px';
    const ctx = canvas.getContext('2d'), img = ctx.createImageData(N, N);
    const slick = hexToRgb(css('--s2')), sea = hexToRgb(css('--ramp-4'));
    const values = v.mode == 'patches' ? field.rank : field.bandRank;
    for (let i = 0; i < N * N; i++) {
      const on = values[i] < v.coverage;
      const c = on ? slick : sea;
      img.data[4 * i] = c[0]; img.data[4 * i + 1] = c[1]; img.data[4 * i + 2] = c[2]; img.data[4 * i + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    const out = fig.querySelector('[data-out="crossings"]');
    if (out) out.textContent = fmt(field.crossingsPerTile);
  };
  controls(fig, draw);
  // Slopes against the wind: Cox & Munk clean and slick, and what the simulation gives inside a slick
  const host = fig.querySelector('.fig-body.slick-chart');
  const U = linspace(0, 14, 141);
  const chart = new LineChart(host, { title: 'Mean square slope: clean, slick (Cox & Munk 1954) and simulated in a slick', xLabel: 'U₁₀ (m/s)', yLabel: 'σ²',
    height: 230, fmtX: v => fmt(v) + ' m/s', series: [
      { name: 'clean (C&M)', slot: 1, points: U.map(u => [u, 0.003 + 0.00512 * u]) },
      { name: 'slick (C&M)', slot: 2, points: U.map(u => [u, 0.008 + 0.00156 * u]) }] });
  const cov = new LineChart(fig.querySelector('.fig-body.slick-cov'), { title: 'Slick coverage with windDependent (default 8%)', xLabel: 'U₁₀ (m/s)',
    yLabel: 'coverage (%)', height: 170, y: [0, 9], fmtX: v => fmt(v) + ' m/s', fmtY: v => fmt(v) + ' %',
    refsX: [{ x: 20 / 3.6, label: '20 km/h (Whitney et al.)', anchor: 'start' }],
    series: [{ name: 'coverage', slot: 2, points: U.map(u => [u, 100 * slickCoverage(DEFAULT_SLICK_SETTINGS, u)]) }] });
  // Simulated: the ripple budget of a Pierson-Moskowitz sea at each wind, damped by the slick (lazy: a few FFT grids)
  const run = () => {
    const pts = [];
    for (const u of [2, 4, 6, 8, 10, 12, 14]) {
      const sea = SS.generateFFTSea({ Hm0: Math.max(0.05, WS.piersonMoskowitz(u).Hm0) }, 128);
      const r = RS.generateRipples([], { mode: 'wind', windSpeed: u, windDir: 0 }, sea, 256);
      pts.push([u, slickDamping(r, DEFAULT_SLICK_SETTINGS).slopes.inSlick]);
    }
    chart.set({ ...chart.spec, series: [...chart.spec.series, { name: 'simulated in a slick', slot: 3, points: pts, markers: true }] });
  };
  onVisible(fig, () => setTimeout(run, 50));
}
function hexToRgb(h) {
  h = h.replace('#', '');
  if (h.length == 3) h = h.split('').map(c => c + c).join('');
  const n = parseInt(h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function onVisible(el, cb) {
  const io = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) { io.disconnect(); cb(); } }, { rootMargin: '200px' });
  io.observe(el);
}

// FIG: mean Fresnel over Gaussian slopes (Bruneton et al. 2010, as in the shader) -----------------
const meanFresnel = (c, s) => 0.02 + 0.98 * Math.pow(1 - c, 5 * Math.exp(-2.69 * s)) / (1 + 22.7 * Math.pow(s, 1.5));
function figFresnel(fig) {
  const th = linspace(0, 89.5, 180);
  new LineChart(fig.querySelector('.fig-body'), { xLabel: 'view angle from the normal (deg)', yLabel: 'mean Fresnel reflectance', height: 240,
    x: [0, 90], y: [0, 1], fmtX: v => fmt(v) + '°', series: [0, 0.1, 0.2, 0.3].map((s, i) => ({ name: `σ = ${s}`, slot: i + 1,
      points: th.map(t => [t, meanFresnel(Math.cos(t * DEG), s)]) })) });
}

// FIG: dispersion --------------------------------------------------------------------------------
function figDispersion(fig) {
  const lam = logspace(1e-3, 100, 300), sig = 7.4e-5;
  new LineChart(fig.querySelector('.fig-body'), { xLog: true, yLog: true, xLabel: 'wavelength (m)', yLabel: 'phase speed (m/s)', height: 240, directLabels: false,
    y: [0.1, 20], fmtX: v => fmt(v) + ' m', fmtY: v => fmt(v) + ' m/s',
    refsX: [{ x: 0.017, label: '1.7 cm, c = 0.23 m/s' }, { x: 0.089, label: 'end of ripple grid', row: 1 }],
    series: [
      { name: 'gravity, deep: ω² = g k', slot: 1, points: lam.map(l => { const k = TWO_PI / l; return [l, Math.sqrt(G / k)]; }) },
      { name: 'capillary–gravity: ω² = g k + (σ/ρ) k³', slot: 2, points: lam.map(l => { const k = TWO_PI / l; return [l, Math.sqrt(G / k + sig * k)]; }) },
      { name: 'finite depth h = 10 m', slot: 3, dash: true, points: lam.map(l => { const k = TWO_PI / l; return [l, SS.dispersion(k, 10).w / k]; }) }] });
}

// FIG: omnidirectional spectra of the wind-driven models, and Elfouhaily's saturation -------------
function figSpectra(fig) {
  const [h1, h2] = fig.querySelectorAll('.fig-body');
  const chart = new LineChart(h1, { series: [] });
  const stats = fig.querySelector('[data-out="stats"]');
  const f = logspace(0.03, 3, 400);
  controls(fig, v => {
    const series = ['pm', 'jonswap', 'tma', 'elfouhaily'].map((m, i) => {
      const s = seaOf(m, v.U, v.fetch, v.depth);
      return { name: MODEL_NAMES[m], slot: i + 1, s, points: f.map(x => [x, SS.spectralDensity(x, s)]) };
    });
    const max = Math.max(...series.flatMap(s => s.points.map(p => p[1])));
    const Tp = series[1].s.Tp, L = SS.fftTileSize(Tp), kCut = SS.FFT_K_FRACTION * Math.PI * SS.FFT_N / L;
    chart.set({ xLog: true, yLog: true, xLabel: 'frequency f (Hz)', yLabel: 'S(f) (m²/Hz)', height: 270, directLabels: false, x: [0.03, 3], y: [max * 1e-6, max * 3],
      fmtX: v => fmt(v) + ' Hz (' + fmt(1 / v) + ' s)', fmtY: v => fmt(v) + ' m²/Hz',
      refsX: [{ x: Math.sqrt(G * kCut) / TWO_PI, label: 'FFT sea grid ends (high)', anchor: 'end' }], series });
    stats.innerHTML = series.map(s => `<span><b>${s.name}</b> H<sub>m0</sub> ${fmt(s.s.Hm0Spectrum ?? s.s.Hm0)} m, T<sub>p</sub> ${fmt(s.s.Tp)} s</span>`).join(' · ');
  });
  const k = logspace(0.05, 4000, 400);
  new LineChart(h2, { title: 'Elfouhaily et al. (1997) saturation B(k), fully developed (Ω = 0.84)', xLog: true, yLog: true, xLabel: 'wavenumber k (rad/m)',
    yLabel: 'B(k)', height: 240, y: [1e-5, 0.1], directLabels: false, fmtX: v => fmt(v) + ' rad/m (λ ' + fmt(TWO_PI / v) + ' m)',
    refsX: [{ x: 370, label: 'k_m 370 (1.7 cm)', anchor: 'end' }, { x: 1.57, label: 'ripples start' }],
    series: [3, 7, 12, 20].map((U, i) => ({ name: `U₁₀ ${U} m/s`, slot: i + 1, points: k.map(x => [x, EL.elfouhailyB(x, EL.elfouhailyParams(U))]) })) });
}

// FIG: Kitaigorodskii depth attenuation (TMA) ------------------------------------------------------
function figTMA(fig) {
  const wh = linspace(0, 2.6, 261);
  new LineChart(fig.querySelector('.fig-body'), { xLabel: 'ω_h = ω √(h/g)', yLabel: 'Φ(ω_h)', height: 200, y: [0, 1.05],
    series: [{ name: 'Φ', slot: 1, points: wh.map(w => [w, SS.depthAttenuation(w / TWO_PI / Math.sqrt(1 / G), 1)]) }] });
}

// FIG: directional spreading -----------------------------------------------------------------------
function figSpreading(fig) {
  const [h1, h2] = fig.querySelectorAll('.fig-body');
  const dChart = new LineChart(h1, { series: [] }), sChart = new LineChart(h2, { series: [] });
  const fp = 0.1;
  controls(fig, v => {
    const U = v.iwa * G / (TWO_PI * fp);
    const sp = DS.createSpreading({ model: v.model, spread: v.spread, windSpeed: U, smax: v.smax }, fp);
    const th = linspace(-180, 180, 361);
    dChart.set({ title: `D(f, θ) of ${DS.SPREAD_MODELS.find(m => m.id == v.model).title}`, xLabel: 'θ from the mean direction (deg)', yLabel: 'D (1/rad)',
      height: 230, x: [-180, 180], xTicks: [-180, -90, 0, 90, 180], fmtX: v => fmt(v) + '°', directLabels: false,
      series: [0.7, 1, 2, 4].map((r, i) => ({ name: `f = ${r} fp (σ₁ ${fmt(sp.sigma1(r * fp), 2)}°)`, label: `${r} fp`, slot: i + 1,
        points: th.map(t => [t, sp.D(r * fp, t * DEG)]) })) });
    const rs = logspace(0.5, 6, 120);
    sChart.set({ title: 'Directional spread σ₁(f) of every model (same U₁₀/c_p)', xLog: true, xLabel: 'f / fp', yLabel: 'σ₁ (deg)', height: 230,
      y: [0, 80], fmtY: v => fmt(v) + '°', directLabels: false,
      series: DS.SPREAD_MODELS.map((m, i) => {
        const s = DS.createSpreading({ model: m.id, spread: v.spread, windSpeed: U, smax: v.smax }, fp);
        return { name: m.title, slot: i + 1, width: m.id == v.model ? 3 : 1.6, points: rs.map(r => [r, s.sigma1(r * fp)]) };
      }) });
  });
}

// FIG: polar directional spectrum E(f, θ) ------------------------------------------------------------
function figPolar(fig) {
  const canvas = fig.querySelector('canvas'), wrap = fig.querySelector('.fig-body');
  const tip = htmlEl('div', 'tooltip', wrap);
  let state = null;
  const draw = v => {
    const s = seaOf(v.model, v.U, v.fetch, v.depth, { spreadModel: v.spreadModel, smax: v.smax, windDir: v.dir });
    const spreading = SS.seaSpreading(s), fp = 1 / s.Tp, fmax = 3 * fp;
    const nf = 120, nt = 180, E = new Float64Array(nf * nt);
    let max = 0;
    for (let i = 0; i < nf; i++) {
      const f = (i + 0.5) / nf * fmax, S = SS.spectralDensity(f, s);
      for (let j = 0; j < nt; j++) {
        const bearing = (j + 0.5) / nt * TWO_PI, rel = Math.atan2(Math.sin(bearing - s.Mdir * DEG), Math.cos(bearing - s.Mdir * DEG));
        const e = S * spreading.D(f, rel) * DEG; // m^2/Hz/deg
        E[i * nt + j] = e; if (e > max) max = e;
      }
    }
    const size = Math.min(420, wrap.clientWidth), dpr = window.devicePixelRatio || 1, P = Math.round(size * dpr);
    canvas.width = P; canvas.height = P; canvas.style.width = size + 'px'; canvas.style.height = size + 'px';
    const ctx = canvas.getContext('2d'), img = ctx.createImageData(P, P);
    const ramp = [0, 1, 2, 3, 4, 5].map(i => hexToRgb(css('--ramp-' + i))), bg = hexToRgb(css('--surface') || '#fff');
    const c = P / 2, R = P / 2 - 26 * dpr, decades = 3;
    for (let y = 0; y < P; y++) for (let x = 0; x < P; x++) {
      const dx = x - c, dy = y - c, r = Math.hypot(dx, dy) / R;
      const o = 4 * (y * P + x);
      let col = bg;
      if (r <= 1) {
        const bearing = (Math.atan2(dx, -dy) + TWO_PI) % TWO_PI;
        const i = Math.min(nf - 1, Math.floor(r * nf)), j = Math.min(nt - 1, Math.floor(bearing / TWO_PI * nt));
        const e = E[i * nt + j], t = e > 0 ? clamp(1 + Math.log10(e / max) / decades, 0, 1) : 0;
        const u = t * 5, k = Math.min(4, Math.floor(u)), w = u - k;
        col = ramp[k].map((a, q) => a + (ramp[k + 1][q] - a) * w);
      }
      img.data[o] = col[0]; img.data[o + 1] = col[1]; img.data[o + 2] = col[2]; img.data[o + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    // Rings (periods) and compass
    ctx.strokeStyle = css('--axis'); ctx.fillStyle = css('--text-2'); ctx.lineWidth = dpr;
    ctx.font = `${11 * dpr}px Inter, system-ui, sans-serif`; ctx.textAlign = 'center';
    [1, 2, 3].forEach(m => {
      ctx.beginPath(); ctx.setLineDash([3 * dpr, 4 * dpr]); ctx.arc(c, c, R * m / 3, 0, TWO_PI); ctx.stroke();
      ctx.setLineDash([]); ctx.fillText(`${fmt(1 / (m * fp), 2)} s`, c + 4 * dpr + 14 * dpr, c - R * m / 3 + 12 * dpr);
    });
    [['N', 0], ['E', 90], ['S', 180], ['W', 270]].forEach(([t, a]) => {
      ctx.fillText(t, c + Math.sin(a * DEG) * (R + 13 * dpr), c - Math.cos(a * DEG) * (R + 13 * dpr) + 4 * dpr);
    });
    state = { E, nf, nt, fmax, R: R / dpr, c: c / dpr, max };
    fig.querySelector('[data-out="polar"]').innerHTML = `H<sub>m0</sub> ${fmt(s.Hm0Spectrum)} m, T<sub>p</sub> ${fmt(s.Tp)} s, `
      + `peak σ₁ ${fmt(spreading.sigma1(fp), 2)}°, max ${fmt(max)} m²/Hz/deg`;
    const bar = fig.querySelector('.colorbar .bar');
    bar.style.background = `linear-gradient(90deg, ${[0, 1, 2, 3, 4, 5].map(i => css('--ramp-' + i)).join(',')})`;
  };
  controls(fig, draw);
  canvas.addEventListener('pointermove', ev => {
    if (!state) return;
    const r0 = canvas.getBoundingClientRect(), x = ev.clientX - r0.left - state.c, y = ev.clientY - r0.top - state.c;
    const r = Math.hypot(x, y) / state.R;
    if (r > 1) { tip.style.display = 'none'; return; }
    const bearing = ((Math.atan2(x, -y) + TWO_PI) % TWO_PI);
    const i = Math.min(state.nf - 1, Math.floor(r * state.nf)), j = Math.min(state.nt - 1, Math.floor(bearing / TWO_PI * state.nt));
    const f = r * state.fmax;
    tip.innerHTML = `<div class="tt-head">from ${fmt(bearing / DEG, 3)}°, f ${fmt(f)} Hz (T ${fmt(1 / f)} s)</div>E = <b>${fmt(state.E[i * state.nt + j])}</b> m²/Hz/deg`;
    tip.style.display = 'block';
    const hr = wrap.getBoundingClientRect();
    tip.style.left = Math.min(hr.width - 200, ev.clientX - hr.left + 14) + 'px';
    tip.style.top = (ev.clientY - hr.top + 12) + 'px';
  });
  canvas.addEventListener('pointerleave', () => tip.style.display = 'none');
}

// FIG: fetch-limited growth (JONSWAP to Pierson-Moskowitz) ----------------------------------------
function figGrowth(fig) {
  const [h1, h2] = fig.querySelectorAll('.fig-body');
  const F = logspace(1, 1000, 200), Us = [5, 10, 15, 20];
  new LineChart(h1, { title: 'Significant wave height', xLog: true, xLabel: 'fetch (km)', yLabel: 'Hm0 (m)', height: 220,
    fmtX: v => fmt(v) + ' km', fmtY: v => fmt(v) + ' m',
    series: Us.map((U, i) => ({ name: `${U} m/s`, slot: i + 1, points: F.map(x => [x, WS.jonswap(U, x).Hm0]) })) });
  new LineChart(h2, { title: 'Peak period', xLog: true, xLabel: 'fetch (km)', yLabel: 'Tp (s)', height: 220,
    fmtX: v => fmt(v) + ' km', fmtY: v => fmt(v) + ' s',
    series: Us.map((U, i) => ({ name: `${U} m/s`, slot: i + 1, points: F.map(x => [x, WS.jonswap(U, x).Tp]) })) });
}

// FIG: what the wind drives besides the spectrum (Physics-based ramps) ----------------------------
function figRamps(fig) {
  const [h1, h2] = fig.querySelectorAll('.fig-body');
  const U = linspace(0, 16, 161);
  new LineChart(h1, { title: 'Ripple strain factor (strainFor)', xLabel: 'U₁₀ (m/s)', yLabel: 'strain ×', height: 190, y: [0, 11],
    fmtX: v => fmt(v) + ' m/s (' + fmt(v * PB.KNOTS_PER_MS) + ' kn)', series: [{ name: 'strain', slot: 1, points: U.map(u => [u, PB.strainFor(u)]) }] });
  new LineChart(h2, { title: 'Breaking threshold on J (breakingThresholdFor)', xLabel: 'U₁₀ (m/s)', yLabel: 'J threshold', height: 190, y: [0.5, 0.85],
    fmtX: v => fmt(v) + ' m/s (' + fmt(v * PB.KNOTS_PER_MS) + ' kn)', series: [{ name: 'threshold', slot: 2, points: U.map(u => [u, PB.breakingThresholdFor(u)]) }] });
}

// ================================================================================================
// Page: theme toggle, table of contents, KaTeX, figure numbers
// ================================================================================================
const FIGURES = { 'fig-ladder': figLadder, 'fig-jacobian': figJacobian, 'fig-strain': figStrain, 'fig-wind': figWind,
  'fig-slicks': figSlicks, 'fig-fresnel': figFresnel, 'fig-dispersion': figDispersion, 'fig-spectra': figSpectra,
  'fig-tma': figTMA, 'fig-spreading': figSpreading, 'fig-polar': figPolar, 'fig-growth': figGrowth, 'fig-ramps': figRamps };

function initTheme() {
  const btn = document.getElementById('theme-toggle');
  const saved = (() => { try { return localStorage.getItem('ots-docs-theme'); } catch (e) { return null; } })();
  if (saved) document.documentElement.dataset.theme = saved;
  const redraw = () => window.dispatchEvent(new Event('resize'));
  btn?.addEventListener('click', () => {
    const dark = document.documentElement.dataset.theme ? document.documentElement.dataset.theme == 'dark'
      : matchMedia('(prefers-color-scheme: dark)').matches;
    document.documentElement.dataset.theme = dark ? 'light' : 'dark';
    try { localStorage.setItem('ots-docs-theme', document.documentElement.dataset.theme); } catch (e) { /* not kept */ }
    rerenderCanvases();
  });
}
function rerenderCanvases() {
  document.querySelectorAll('figure.fig [data-k]').forEach(i => { if (i.closest('#fig-polar, #fig-slicks')) i.dispatchEvent(new Event('input')); });
}

function initTOC() {
  const links = [...document.querySelectorAll('nav.toc a[href^="#"]')];
  const targets = links.map(a => document.getElementById(a.getAttribute('href').slice(1))).filter(Boolean);
  const io = new IntersectionObserver(() => {
    let current = targets[0];
    for (const t of targets) if (t.getBoundingClientRect().top < 120) current = t;
    links.forEach(a => a.classList.toggle('active', a.getAttribute('href') == '#' + current.id));
  }, { rootMargin: '0px 0px -70% 0px' });
  targets.forEach(t => io.observe(t));
}

function numberFigures() {
  // Figures and tables numbered in order; <a href="#fig-x" class="figref"></a> gets "Fig. n"
  const n = {};
  document.querySelectorAll('figure.fig').forEach((f, i) => {
    n[f.id] = i + 1;
    const num = f.querySelector('.fig-num');
    if (num) num.textContent = `Figure ${i + 1}.`;
  });
  document.querySelectorAll('a.figref').forEach(a => {
    const id = a.getAttribute('href').slice(1);
    if (n[id]) a.textContent = `Fig. ${n[id]}`;
  });
  // Equations: \tag{} labels are KaTeX's; references to sections get their numbers
  const sec = {};
  document.querySelectorAll('[data-sec]').forEach(h => sec[h.id] = h.dataset.sec);
  document.querySelectorAll('a.secref').forEach(a => { const id = a.getAttribute('href').slice(1); if (sec[id]) a.textContent = '§' + sec[id]; });
}

function initKatex() {
  if (window.renderMathInElement) {
    window.renderMathInElement(document.querySelector('article'), {
      delimiters: [{ left: '\\[', right: '\\]', display: true }, { left: '\\(', right: '\\)', display: false }],
      throwOnError: false,
    });
  } else setTimeout(initKatex, 100);
}

numberFigures();
initTheme();
initTOC();
initKatex();
Object.entries(FIGURES).forEach(([id, fn]) => {
  const fig = document.getElementById(id);
  if (!fig) return;
  try { fn(fig); } catch (e) { console.error(id, e); const p = htmlEl('p', 'where', fig, 'This figure failed to render: ' + e.message); }
  addTools(fig);
});
document.querySelectorAll('figure.fig').forEach(addTools);
window.__docsReady = true;
