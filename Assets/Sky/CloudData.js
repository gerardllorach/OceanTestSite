// Cloud data around a place: where the clouds are, how high their tops are and how opaque they are, over the part of
// the sky that can be seen from the sea surface (the Earth's curvature hides a cloud top at height h beyond
// sqrt(2 R h): 160 km at 2 km, 360 km at 10 km).
//
// Sources (all open to any website, no key):
// - 'satellite': EUMETSAT EUMETView WMS (https://view.eumetsat.int), Meteosat (0° service), every 10-15 minutes, any
//   time since 2020 (TIME parameter):
//   * msg_fes:cth  Cloud Top Height (NWC SAF / MSG, ~3-5 km here): colour ramp, decoded with its legend (320 m to
//     16 km, linear; transparent: no cloud).
//   * mtg_fd:ir105_hrfi  MTG FCI 10.5 µm brightness temperature, 1 km (since 2024-09-23): grey, decoded with its
//     legend (-80 to +30 °C). It gives the shape of the clouds at 1 km and their effective emissivity
//     eps = (T_clear - T_ir) / (T_clear - T_top), T_clear the clear sea around (warm), T_top the temperature at the
//     cloud top (lapse rate 6.5 K/km from the clear sea): thin cirrus eps ~0.2, thick clouds ~1.
// - 'model': Open-Meteo (best model at the place), low / mid / high cloud cover on a grid of points: smooth fields,
//   the shapes come from noise in the shader. Used when the satellite is not available, or chosen.
// - 'manual': a uniform cover, height and type.
//
// Output: an RGBA float grid (EPSG:4326, rows from the south) around the place: R cover (0..1), G top height (km),
// B emissivity (0..1); and its bounding box. Floats: 8-bit heights (63 m steps) showed as terraces from below. The renderer (Clouds.js) places the cloud bases from the
// top and the emissivity (heuristics, see there).

const EUMETVIEW = 'https://view.eumetsat.int/geoserver/wms';
const CTH_LAYER = 'msg_fes:cth';
const IR_LAYER = 'mtg_fd:ir105_hrfi';
const IR_FIRST_DATE = Date.UTC(2024, 8, 23);
const OPEN_METEO = 'https://api.open-meteo.com/v1/forecast';

export const EARTH_RADIUS = 6371; // km
export const MAX_CLOUD_TOP = 16;  // km, the highest top of the CTH legend
const VISIBLE_TOP = 13;           // km: clouds up to here are fetched (higher ones are rare and far)
const TEXTURE_WIDTH = 1024;

// Legend bars of the EUMETView layers (GetLegendGraphic 640 x 80): the bar is on row 20 from x = 150 to 633, the
// ticks below it (found on the legend images, 2026-12)
const CTH_TICKS = [[148.5, 320], [270.5, 4240], [392.5, 8160], [514.5, 12080], [634.5, 16000]]; // x, metres
const IR_TICKS = [[148.5, -80], [237.5, -60], [368.5, -30], [494.5, 0], [634.5, 30]];            // x, °C
const BAR_ROW = 20, BAR_X0 = 150, BAR_X1 = 633;

const interpTicks = (ticks, x) => {
  let i = 1;
  while (i < ticks.length - 1 && ticks[i][0] < x) i++;
  const [x0, v0] = ticks[i - 1], [x1, v1] = ticks[i];
  return v0 + (v1 - v0) * (x - x0) / (x1 - x0);
};

// Distance (km) to the horizon of a cloud top at height h (km), seen from the sea surface
export const horizonDistance = h => Math.sqrt(2 * EARTH_RADIUS * h + h * h);

// Bounding box (degrees) of everything visible around (lat, lon): {minLat, minLon, maxLat, maxLon}
export function visibleRegion(lat, lon, maxTop = VISIBLE_TOP) {
  const d = horizonDistance(maxTop) * 1.02;
  const dLat = d / 111.195;
  const dLon = d / (111.195 * Math.max(0.1, Math.cos(lat * Math.PI / 180)));
  return {
    minLat: Math.max(-80, lat - dLat), maxLat: Math.min(80, lat + dLat),
    minLon: lon - dLon, maxLon: lon + dLon, radiusKm: d,
  };
}


export class FutureDateError extends Error {
  constructor() { super('No satellite images of the future: model forecast instead'); this.name = 'FutureDateError'; }
}


// IMAGES
async function loadImage(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  const type = res.headers.get('content-type') || '';
  if (!type.includes('image')) throw new Error('Not an image: ' + (await res.text()).slice(0, 200));
  const bitmap = await createImageBitmap(await res.blob());
  const canvas = typeof OffscreenCanvas != 'undefined' ? new OffscreenCanvas(bitmap.width, bitmap.height)
    : Object.assign(document.createElement('canvas'), { width: bitmap.width, height: bitmap.height });
  const g = canvas.getContext('2d', { willReadFrequently: true });
  g.drawImage(bitmap, 0, 0);
  return { width: bitmap.width, height: bitmap.height, data: g.getImageData(0, 0, bitmap.width, bitmap.height).data };
}

const legendUrl = layer => EUMETVIEW + '?' + new URLSearchParams({ service: 'WMS', version: '1.3.0',
  request: 'GetLegendGraphic', format: 'image/png', width: 640, height: 80, layer });

// Colours of the CTH legend bar and their heights (km)
let cthLegendPromise = null;
function cthLegend() {
  if (!cthLegendPromise) cthLegendPromise = loadImage(legendUrl(CTH_LAYER)).then(img => {
    const entries = [];
    for (let x = BAR_X0; x <= BAR_X1; x++) {
      const i = (BAR_ROW * img.width + x) * 4;
      entries.push({ r: img.data[i], g: img.data[i + 1], b: img.data[i + 2], km: interpTicks(CTH_TICKS, x) / 1000 });
    }
    return entries;
  }).catch(e => { cthLegendPromise = null; throw e; });
  return cthLegendPromise;
}

// Grey level (0..255) of the IR layer -> brightness temperature (°C): mean of the bar positions with that grey, the
// missing levels interpolated
let irLegendPromise = null;
function irLegend() {
  if (!irLegendPromise) irLegendPromise = loadImage(legendUrl(IR_LAYER)).then(img => {
    const sum = new Float64Array(256), count = new Float64Array(256);
    for (let x = BAR_X0; x <= BAR_X1; x++) {
      const i = (BAR_ROW * img.width + x) * 4;
      const grey = img.data[i];
      sum[grey] += interpTicks(IR_TICKS, x);
      count[grey]++;
    }
    const lut = new Float32Array(256).fill(NaN);
    for (let k = 0; k < 256; k++) if (count[k]) lut[k] = sum[k] / count[k];
    // Fill the gaps (linear between known levels, constant at the ends)
    let prev = -1;
    for (let k = 0; k < 256; k++) {
      if (isNaN(lut[k])) continue;
      if (prev < 0) for (let j = 0; j < k; j++) lut[j] = lut[k];
      else for (let j = prev + 1; j < k; j++) lut[j] = lut[prev] + (lut[k] - lut[prev]) * (j - prev) / (k - prev);
      prev = k;
    }
    for (let j = prev + 1; j < 256; j++) lut[j] = lut[prev];
    return lut;
  }).catch(e => { irLegendPromise = null; throw e; });
  return irLegendPromise;
}

const wmsUrl = (layer, region, width, height, time) => EUMETVIEW + '?' + new URLSearchParams({
  service: 'WMS', version: '1.3.0', request: 'GetMap', layers: layer, styles: '', crs: 'EPSG:4326',
  bbox: [region.minLat, region.minLon, region.maxLat, region.maxLon].map(v => v.toFixed(4)).join(','),
  width, height, format: 'image/png', transparent: 'true', ...(time ? { time: time.toISOString() } : {}),
});


// SATELLITE: {width, height, data (RGBA8), region, time, source}
export async function fetchSatellite(lat, lon, date = null) {
  // The satellite has no future (the model forecast does: Clouds.js falls back to it). Close to now: the latest image
  if (date && date.getTime() > Date.now() + 5 * 60e3) throw new FutureDateError();
  if (date && date.getTime() > Date.now() - 20 * 60e3) date = null;
  const region = visibleRegion(lat, lon);
  const width = TEXTURE_WIDTH;
  const height = Math.round(width * (region.maxLat - region.minLat) / (region.maxLon - region.minLon));
  const time = date ? new Date(Math.round(date.getTime() / 6e5) * 6e5) : null; // Nearest 10 minutes
  const useIR = !date || date.getTime() >= IR_FIRST_DATE;
  const [legend, irLut, cth, ir] = await Promise.all([
    cthLegend(), useIR ? irLegend() : null,
    loadImage(wmsUrl(CTH_LAYER, region, width, height, time)),
    useIR ? loadImage(wmsUrl(IR_LAYER, region, width, height, time)).catch(e => { console.warn('Clouds: no IR', e); return null; }) : null,
  ]);

  const n = width * height;
  // Cloud top (km, 0: none) from the CTH colours: nearest colour of the legend (cached per colour)
  const top = new Float32Array(n);
  const cache = new Map();
  for (let p = 0; p < n; p++) {
    const i = p * 4;
    if (cth.data[i + 3] < 128) continue;
    const key = (cth.data[i] << 16) | (cth.data[i + 1] << 8) | cth.data[i + 2];
    let km = cache.get(key);
    if (km === undefined) {
      let best = Infinity;
      for (const e of legend) {
        const d = (e.r - cth.data[i]) ** 2 + (e.g - cth.data[i + 1]) ** 2 + (e.b - cth.data[i + 2]) ** 2;
        if (d < best) { best = d; km = e.km; }
      }
      cache.set(key, km);
    }
    top[p] = Math.max(0.3, km);
  }

  // Brightness temperature (°C) and the clear-sky reference: a high percentile of the pixels without cloud (warm sea)
  let T = null, Tclear = 15;
  if (ir && irLut) {
    T = new Float32Array(n);
    for (let p = 0; p < n; p++) T[p] = irLut[ir.data[p * 4]];
    const clear = [];
    for (let p = 0; p < n; p += 7) if (top[p] == 0) clear.push(T[p]);
    const sample = clear.length > 200 ? clear : Array.from(T.filter((_, p) => p % 7 == 0));
    sample.sort((a, b) => a - b);
    Tclear = sample[Math.floor(sample.length * 0.9)];
  }

  // Fill the top height into the cloud-free pixels next to clouds (the IR draws edges finer than the CTH boxes), then
  // smooth the heights and the mask: the CTH comes in boxes of 3 x 3 Meteosat pixels (~10 km here), which would show
  // as rectangles from below
  const filled = boxBlur(fillHeights(top, width, height, 8), width, height, 7, true);
  const mask = boxBlur(top.map(h => h > 0 ? 1 : 0), width, height, 7, false);

  const data = new Float32Array(n * 4);
  for (let p = 0; p < n; p++) {
    const hasCTH = mask[p] > 0.5;
    let h = filled[p];
    let cover, eps;
    if (T) {
      const coldness = Tclear - T[p]; // K colder than the clear sea
      if (!h) h = Math.max(0.5, coldness / 6.5);
      const Ttop = Tclear - 6.5 * h;
      eps = Math.min(1, Math.max(0, coldness / Math.max(Tclear - Ttop, 4)));
      // Cover: the CTH mask, with the 1-km edges of the IR. A low warm cloud may barely differ from the sea in IR:
      // where the CTH sees a cloud it stays at least partly covered. Away from the CTH clouds (beyond the filled
      // margin, ~6 km) the IR alone is not trusted: in winter the land is colder than the sea and would look cloudy
      const irCloud = smoothstep(1.5, 6, coldness);
      cover = Math.max(irCloud * Math.min(1, 1.5 * mask[p] + (filled[p] > 0 ? 0.5 : 0)), 0.5 * mask[p]);
      if (hasCTH) eps = Math.max(eps, 0.25);
    } else {
      cover = mask[p];
      eps = hasCTH ? 0.8 : 0;
    }
    const i = p * 4;
    data[i] = cover;
    data[i + 1] = Math.min(MAX_CLOUD_TOP, h);
    data[i + 2] = eps;
    data[i + 3] = 1;
  }
  flipRows(data, width, height); // Image rows from the north; texture rows from the south
  return { width, height, data, region, time: time || new Date(), live: !date, source: 'satellite', Tclear,
    ir: !!T };
}

// Spread the heights of the cloudy pixels into their cloud-free neighbours (passes of 3 x 3 means)
function fillHeights(top, width, height, passes) {
  let a = Float32Array.from(top), b = new Float32Array(a.length);
  for (let k = 0; k < passes; k++) {
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const p = y * width + x;
      if (a[p] > 0) { b[p] = a[p]; continue; }
      let s = 0, c = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= width) continue;
          const v = a[yy * width + xx];
          if (v > 0) { s += v; c++; }
        }
      }
      b[p] = c ? s / c : 0;
    }
    [a, b] = [b, a];
  }
  return a;
}

// Separable box blur of radius r (passes: 2, about a Gaussian). positiveOnly: average only the values > 0 (heights:
// the cloud-free pixels do not pull the heights down)
function boxBlur(src, width, height, r, positiveOnly) {
  let a = Float32Array.from(src), b = new Float32Array(src.length);
  for (let pass = 0; pass < 2; pass++) {
    for (const horizontal of [true, false]) {
      const len = horizontal ? width : height, lines = horizontal ? height : width;
      for (let l = 0; l < lines; l++) {
        for (let k = 0; k < len; k++) {
          let s = 0, c = 0;
          for (let j = Math.max(0, k - r); j <= Math.min(len - 1, k + r); j++) {
            const v = a[horizontal ? l * width + j : j * width + l];
            if (positiveOnly && !(v > 0)) continue;
            s += v; c++;
          }
          const p = horizontal ? l * width + k : k * width + l;
          b[p] = positiveOnly ? (a[p] > 0 && c ? s / c : 0) : s / (c || 1);
        }
      }
      [a, b] = [b, a];
    }
  }
  return a;
}

function flipRows(data, width, height) {
  const row = width * 4, tmp = new data.constructor(row);
  for (let y = 0; y < height >> 1; y++) {
    const a = y * row, b = (height - 1 - y) * row;
    tmp.set(data.subarray(a, a + row));
    data.copyWithin(a, b, b + row);
    data.set(tmp, b);
  }
}

const smoothstep = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };


// MODEL (Open-Meteo): low (~1.5 km), mid (~4.5 km) and high (~9 km) cover on a grid of GRID x GRID points
const GRID = 9;
const LAYER_TOPS = { low: 1.6, mid: 4.5, high: 9.5 };
export async function fetchModel(lat, lon, date = null) {
  const region = visibleRegion(lat, lon);
  const lats = [], lons = [];
  for (let j = 0; j < GRID; j++) for (let i = 0; i < GRID; i++) {
    lats.push((region.minLat + (region.maxLat - region.minLat) * j / (GRID - 1)).toFixed(3));
    lons.push((((region.minLon + (region.maxLon - region.minLon) * i / (GRID - 1)) + 540) % 360 - 180).toFixed(3));
  }
  const variables = 'cloud_cover_low,cloud_cover_mid,cloud_cover_high';
  const params = { latitude: lats.join(','), longitude: lons.join(','), timezone: 'GMT' };
  if (date) {
    const day = date.toISOString().slice(0, 10);
    Object.assign(params, { hourly: variables, start_date: day, end_date: day });
  } else params.current = variables;
  const url = (date && date < Date.now() - 86400e3 * 90 ? 'https://archive-api.open-meteo.com/v1/archive' : OPEN_METEO)
    + '?' + new URLSearchParams(params);
  const json = await fetch(url).then(r => r.json());
  if (json.error) throw new Error('Open-Meteo: ' + json.reason);
  const list = Array.isArray(json) ? json : [json];
  const hourIndex = date ? Math.min(23, Math.round(date.getUTCHours() + date.getUTCMinutes() / 60)) : 0;
  const value = (loc, name) => (date ? loc.hourly[name][hourIndex] : loc.current[name]) / 100 || 0;
  const grid = list.map(loc => ({ low: value(loc, 'cloud_cover_low'), mid: value(loc, 'cloud_cover_mid'), high: value(loc, 'cloud_cover_high') }));

  // Texture: bilinear in the grid. The dominant layer sets the top; the cover is the total
  const width = 256, height = Math.round(width * (region.maxLat - region.minLat) / (region.maxLon - region.minLon));
  const data = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const gx = x / (width - 1) * (GRID - 1), gy = y / (height - 1) * (GRID - 1);
    const i0 = Math.min(GRID - 2, Math.floor(gx)), j0 = Math.min(GRID - 2, Math.floor(gy));
    const fx = gx - i0, fy = gy - j0;
    const at = (i, j, k) => grid[j * GRID + i][k];
    const bil = k => (at(i0, j0, k) * (1 - fx) + at(i0 + 1, j0, k) * fx) * (1 - fy) + (at(i0, j0 + 1, k) * (1 - fx) + at(i0 + 1, j0 + 1, k) * fx) * fy;
    const low = bil('low'), mid = bil('mid'), high = bil('high');
    const cover = 1 - (1 - low) * (1 - mid) * (1 - high);
    // Top of the cloud seen from below: the lowest layer that covers a good part of the sky
    const layer = low > 0.25 ? 'low' : mid > 0.25 ? 'mid' : high > 0.1 ? 'high' : 'low';
    const eps = layer == 'high' ? 0.35 : 0.9;
    const p = (y * width + x) * 4; // Row 0 is the south (minLat), as the texture
    data[p] = cover;
    data[p + 1] = LAYER_TOPS[layer];
    data[p + 2] = eps;
    data[p + 3] = 1;
  }
  return { width, height, data, region, time: date || new Date(), live: !date, source: 'model', grid };
}


// MANUAL: {cover (0..1), top (km), eps (0..1)}
export function manualClouds(lat, lon, { cover = 0.5, top = 2, eps = 0.9 } = {}) {
  const region = visibleRegion(lat, lon);
  const data = new Float32Array([cover, top, eps, 1]);
  return { width: 1, height: 1, data, region, time: new Date(), live: true, source: 'manual', procedural: true };
}
