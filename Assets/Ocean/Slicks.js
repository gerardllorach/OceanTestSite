import * as THREE from 'three';

// SURFACE SLICKS: films of natural surfactants that gather in bands and patches on a calm sea (a few percent of the
// surface, ~8% by default). They damp the capillary and short gravity waves (Marangoni damping), so the water there is
// smoother: it reflects the sky and the sun more like a mirror and shows as glassy bands (brighter towards the horizon,
// where the rough water around reflects a darker, blurred sky). As the wind rises, Langmuir circulation lines them up
// along the wind (windrows); in stronger wind they break up.
//
// MASK: a tileable texture computed once on the CPU (one fetch per pixel instead of noise evaluated in the shader).
// Periodic Perlin fBm with a periodic domain warp, equalised to a uniform histogram (value -> rank r in [0, 1]):
//   bands    R = rank of the distance to the median isoline of the noise, |n - median| / |grad n|: long, thin,
//            meandering bands of about even width. Coverage c: R < c
//   patches  R = r: the slick is where the noise is lowest, glassy blobs with ragged edges. Coverage c: R < c
//   windrows the bands, stretched along the wind (Langmuir circulation)
// Because R is equalised, the threshold IS the coverage. Channels:
//   R  the equalised field. Near the camera the shader thresholds it at the coverage: its isolines are smooth curves,
//      so the edges are sharp even with metre-sized texels
//   G  the mask at the coverage (soft edges), mipmapped: far away its mips are the slick fraction of the pixel area,
//      so distant bands fade correctly instead of aliasing (thresholding a blurred R would lose them)
// The shader samples it rotated (bands along the slick direction) and stretched along that direction.
//
// DAMPING: only the waves shorter than `wavelength` (1 m by default): the ripples longer than that and the sea hardly
// feel the film. In a slick their slope variance drops by `damping` (0.85: slopes x 0.39, the order of the radar
// contrast of slicks, 3-10 dB at centimetre waves). For comparison, Cox & Munk (1954) measured on slick-covered
// water a mean square slope of 0.008 + 0.00162 U (clean: 0.003 + 0.00508 U).
//
// Pure module apart from the texture (no shader code): also usable in node for the checks.

export const SLICK_N = 512;          // Texels of the tile
export const SLICK_CELLS = 8;        // Noise cells per tile (first fBm octave)
export const SLICK_MODES = ['bands', 'patches', 'windrows'];
export const WINDROW_STRETCH = 4;    // Windrows: extra stretch along the wind
export const SLICK_FADE_WIND = [4, 6];     // m/s: Auto, coverage from full to none (the wind breaks the films up; seen up
                                           // to ~5.6 m/s, Whitney et al. 2021: 10% of the coverage left there)
export const SLICK_ALIGN_WIND = [2, 5];    // m/s: Auto, from the chosen direction and stretch to along the wind, x4

export const DEFAULT_SLICK_SETTINGS = {
  enabled: true,
  mode: 'bands',
  coverage: 0.08,        // Fraction of the surface covered (calm sea)
  spacing: 120,          // m, mean distance between bands (median crossings of the noise)
  stretch: 2,            // Elongation along the slick direction (1: none)
  directionMode: 'wind', // 'wind': the slicks run along the wind (ripple direction). 'custom': `direction`
  direction: 0,          // deg, compass bearing the bands run along (custom)
  windDependent: true,   // Auto: fewer slicks in stronger wind, aligned with it as Langmuir windrows
  damping: 0.85,         // Fraction of the short-wave slope variance removed in a slick (0: no effect)
  wavelength: 1,         // m, the waves shorter than this are damped
  seed: 1,
};

const DEG2RAD = Math.PI / 180;
const TWO_PI = 2 * Math.PI;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

export function resolveSlickSettings(settings = {}) {
  const s = { ...DEFAULT_SLICK_SETTINGS, ...settings };
  if (!SLICK_MODES.includes(s.mode)) s.mode = 'bands';
  s.coverage = clamp(Number(s.coverage) || 0, 0, 0.5);
  s.spacing = clamp(Number(s.spacing) || 120, 5, 2000);
  s.stretch = clamp(Number(s.stretch) || 1, 1, 20);
  s.damping = clamp(Number(s.damping ?? 0.85), 0, 1);
  s.wavelength = clamp(Number(s.wavelength) || 1, 0.05, 4);
  s.seed = Math.round(Number(s.seed) || 1);
  return s;
}


// NOISE (periodic over the tile [0, 1)^2)
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Periodic Perlin (gradient) noise with `cells` cells per tile, about -0.7..0.7. Gradient noise rather than value
// noise: its isolines have no grid-aligned bias
function perlin(cells, rand) {
  const gx = new Float32Array(cells * cells), gy = new Float32Array(cells * cells);
  for (let i = 0; i < cells * cells; i++) { const a = rand() * TWO_PI; gx[i] = Math.cos(a); gy[i] = Math.sin(a); }
  const fade = t => t * t * t * (t * (t * 6 - 15) + 10);
  return (u, v) => {
    const x = u * cells, y = v * cells;
    const xi = Math.floor(x), yi = Math.floor(y), fx = x - xi, fy = y - yi;
    const i0 = ((xi % cells) + cells) % cells, j0 = ((yi % cells) + cells) % cells;
    const i1 = (i0 + 1) % cells, j1 = (j0 + 1) % cells;
    const dot = (i, j, dx, dy) => gx[j * cells + i] * dx + gy[j * cells + i] * dy;
    const n00 = dot(i0, j0, fx, fy), n10 = dot(i1, j0, fx - 1, fy);
    const n01 = dot(i0, j1, fx, fy - 1), n11 = dot(i1, j1, fx - 1, fy - 1);
    const sx = fade(fx), sy = fade(fy);
    const a = n00 + (n10 - n00) * sx, b = n01 + (n11 - n01) * sx;
    return a + (b - a) * sy;
  };
}

// Rank field of the warped fBm for a seed: Float32Array N*N of ranks in [0, 1], plus the mean number of median
// crossings per tile (sets the band spacing). Cached: only the seed changes it
const fieldCache = new Map();
export function slickField(seed = 1, N = SLICK_N) {
  const key = seed + ':' + N;
  if (fieldCache.has(key)) return fieldCache.get(key);
  const t0 = typeof performance != 'undefined' ? performance.now() : Date.now();
  const rand = mulberry32(0x5eed + seed * 7919);
  const octaves = [1, 2, 4, 8].map(m => perlin(SLICK_CELLS * m, rand));
  const gains = [1, 0.45, 0.2, 0.09];
  const warpU = perlin(4, rand), warpV = perlin(4, rand);
  const WARP = 0.06; // Tile fractions: meanders of the bands
  const values = new Float32Array(N * N);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const u = x / N, v = y / N;
      const wu = u + WARP * warpU(u, v), wv = v + WARP * warpV(u, v);
      let n = 0;
      for (let o = 0; o < 4; o++) n += gains[o] * octaves[o](wu, wv);
      values[y * N + x] = n;
    }
  }
  // Equalise: value -> rank
  const equalise = v => {
    const order = new Uint32Array(N * N).map((_, i) => i).sort((a, b) => v[a] - v[b]);
    const out = new Float32Array(N * N);
    const scale = 1 / (N * N - 1);
    order.forEach((index, r) => { out[index] = r * scale; });
    return { out, order };
  };
  const { out: rank, order } = equalise(values);
  // Bands: distance to the median isoline, |n - median| / |grad n| (texels), so that the bands keep about the same width
  // where the noise is flat (where |n - median| alone would swell into blobs). The epsilon keeps some variation
  const median = values[order[(N * N) >> 1]];
  const grad = new Float32Array(N * N);
  let meanGrad = 0;
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const gx = 0.5 * (values[y * N + (x + 1) % N] - values[y * N + (x + N - 1) % N]);
    const gy = 0.5 * (values[((y + 1) % N) * N + x] - values[((y + N - 1) % N) * N + x]);
    grad[y * N + x] = Math.hypot(gx, gy);
    meanGrad += grad[y * N + x];
  }
  meanGrad /= N * N;
  const distance = new Float32Array(N * N);
  for (let i = 0; i < N * N; i++) distance[i] = Math.abs(values[i] - median) / (grad[i] + 0.25 * meanGrad);
  const bandRank = equalise(distance).out;
  // Median crossings per tile, along x and along y (periodic)
  let crossings = 0;
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const a = rank[y * N + x] < 0.5;
    if (a != (rank[y * N + (x + 1) % N] < 0.5)) crossings++;
    if (a != (rank[((y + 1) % N) * N + x] < 0.5)) crossings++;
  }
  const field = { seed, N, rank, bandRank, crossingsPerTile: crossings / (2 * N),
    buildMs: (typeof performance != 'undefined' ? performance.now() : Date.now()) - t0 };
  fieldCache.set(key, field);
  return field;
}

// R channel value of the field for a mode at texel i: the slick is where R < coverage
const fieldValue = (field, mode, i) => mode == 'patches' ? field.rank[i] : field.bandRank[i];

// Fill (or create) the RG8 texture for a field, mode and coverage
export function writeSlickTexture(field, mode, coverage, texture = null) {
  const N = field.N, data = texture ? texture.image.data : new Uint8Array(N * N * 2);
  const c = coverage, soft = Math.max(0.004, 0.2 * c); // Soft edge of the far mask (rank units)
  for (let i = 0; i < N * N; i++) {
    const R = fieldValue(field, mode, i);
    data[2 * i] = Math.round(255 * R);
    data[2 * i + 1] = c > 0 ? Math.round(255 * (1 - smoothstep(c - soft, c + soft, R))) : 0;
  }
  if (!texture) {
    texture = new THREE.DataTexture(data, N, N, THREE.RGFormat, THREE.UnsignedByteType);
    texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.generateMipmaps = true;
    texture.anisotropy = 4; // The lookup is stretched: sharper mips along the bands
  }
  texture.needsUpdate = true;
  return texture;
}

// Fraction of the surface covered at wind U (m/s)
export function slickCoverage(settings, U) {
  const s = resolveSlickSettings(settings);
  if (!s.enabled) return 0;
  return s.windDependent ? s.coverage * (1 - smoothstep(SLICK_FADE_WIND[0], SLICK_FADE_WIND[1], U)) : s.coverage;
}

// Geometry of the lookup at wind U from windDirDeg (the ripple direction, where the wind comes from):
// {angle (rad, bearing the bands run along), stretch, tile (m)}
export function slickLayout(settings, U, windDirDeg, field) {
  const s = resolveSlickSettings(settings);
  const wrapPi = a => Math.atan2(Math.sin(a), Math.cos(a));
  const windAngle = windDirDeg * DEG2RAD;
  let angle = s.directionMode == 'custom' && s.mode != 'windrows' ? s.direction * DEG2RAD : windAngle;
  let stretch = s.stretch * (s.mode == 'windrows' ? WINDROW_STRETCH : 1);
  if (s.windDependent && s.mode != 'windrows') {
    const t = smoothstep(SLICK_ALIGN_WIND[0], SLICK_ALIGN_WIND[1], U);
    angle += t * wrapPi(windAngle - angle);
    stretch *= 1 + (WINDROW_STRETCH - 1) * t;
  }
  // Tile so that the mean spacing between bands (across them) is `spacing`
  const tile = s.spacing * (field ? field.crossingsPerTile : 2 * SLICK_CELLS);
  return { angle, stretch, tile };
}


// DAMPING NUMBERS for the ripples `ripples` (generateRipples output) at their wind:
//   d       amplitude factor of the short waves in a slick (sqrt(1 - damping))
//   lodSplit mip level of the ripple maps where the waves shorter than `wavelength` are averaged out (lambda_l =
//           4 dx 2^l, as in Foam.js)
//   phi     per mip level l (0..15): share of the cascade slope variance finer than level l that is shorter than
//           `wavelength` (what the slick damps in the roughness of a pixel at that level)
//   slopes  mean square slopes (up + cross): clean, in a slick, surface average, Cox-Munk slick for comparison
export function slickDamping(ripples, settings) {
  const s = resolveSlickSettings(settings);
  const U = ripples ? ripples.windSpeed : 0;
  const coverage = slickCoverage(s, U);
  const d = Math.sqrt(1 - s.damping);
  const out = { d, coverage, lodSplit: 0, phi: new Array(16).fill(1), wavelength: s.wavelength, windSpeed: U };
  if (!ripples) return out;
  const kc = TWO_PI / s.wavelength;
  // Slope variance of the cascade components by wavenumber
  const ks = [], vs = [];
  if (ripples.amp && ripples.N && ripples.dk) {
    const N = ripples.N, dk = ripples.dk;
    for (let m = 0; m < N; m++) for (let n = 0; n < N; n++) {
      const a = ripples.amp[m * N + n];
      if (!(a > 0)) continue;
      const nn = n < N / 2 ? n : n - N, mm = m < N / 2 ? m : m - N;
      const k = Math.hypot(nn * dk, mm * dk);
      ks.push(k); vs.push(0.5 * a * a * k * k);
    }
  }
  const varAbove = k0 => { let v = 0; for (let i = 0; i < ks.length; i++) if (ks[i] > k0) v += vs[i]; return v; };
  const cascade = varAbove(0), cascadeShort = varAbove(kc);
  const tail = ripples.tailSigma2 ? ripples.tailSigma2.up + ripples.tailSigma2.cross : 0; // detail + tail: all short
  const dx = ripples.L && ripples.N ? ripples.L / ripples.N : 1;
  out.lodSplit = Math.max(0, Math.log2(s.wavelength / (4 * dx)));
  for (let l = 0; l < out.phi.length; l++) {
    const kl = TWO_PI / (4 * dx * Math.pow(2, l));
    const unresolved = varAbove(kl);
    out.phi[l] = unresolved > 0 ? varAbove(Math.max(kl, kc)) / unresolved : 1;
  }
  const t = ripples.slopes ? ripples.slopes.total : { up: 0, cross: 0 };
  const clean = t.up + t.cross;
  const removed = s.damping * (cascadeShort + tail);
  out.shortVariance = cascadeShort + tail;
  out.shortShare = clean > 0 ? (cascadeShort + tail) / clean : 0;
  out.cascadeShortShare = cascade > 0 ? cascadeShort / cascade : 0;
  out.slopes = {
    clean,
    inSlick: clean - removed,
    average: clean - coverage * removed,
    coxMunkSlick: 0.008 + 0.00162 * U,
    coxMunkClean: 0.003 + 0.00508 * U,
  };
  return out;
}
