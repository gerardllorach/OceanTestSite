// Clouds of the sky, from data (CloudData.js): rendered into the sky cube (SkyCube.js), so that the background and the
// water reflections show them, lit by the sun and the moon through the atmosphere.
//
// Geometry: the clouds are layers on spheres centred on the Earth's centre (curvature: near the horizon they are far,
// thin and low). A ray from the observer is mapped to the point of the data grid below it: its great-circle distance
// and bearing from the observer give a latitude and longitude (exact on the sphere).
//
// Each texel of the data has a cover, a top height (satellite: Cloud Top Height) and an effective emissivity (IR).
// The base is not observed: it is estimated from the top and the emissivity (heuristics, cloudBase below):
//   low clouds (top < 2.5 km): 0.35 to 1.1 km thick (stratocumulus, cumulus), thicker when more opaque;
//   mid-level (to ~6 km): 0.8 to 2 km;
//   high: thin cirrus (emissivity < 0.6) 0.3 to 1.5 km; opaque high tops are deep convection, base at ~1 km.
// Within that slab the density is the cover times a 3D Perlin-Worley noise (generated on the GPU, tiled every 14 km),
// shaped by a vertical profile (flat base, rounded top).
//
// Rendering (quality):
//   volumetric (medium, high): adaptive ray march (big steps to the slab, ~2 cube texels inside it; at most 112 / 192
//     iterations), with Beer-Lambert extinction, a few samples
//     of the optical depth towards the sun, multiple scattering by octaves (Wrenninge 2013; Hillaire 2016): a
//     dual-lobe Henyey-Greenstein phase whose forward lobe draws the silver lining near the sun, the "powder" darkening
//     of the edges seen away from the sun (Schneider 2015), the ambient light of the sky, and the sun's colour at the
//     cloud's height from the transmittance (sunset tints on the undersides);
//   flat (low): one layer at the middle of the slab, its optical depth from the noise.
// Aerial perspective: the atmosphere between the observer and the cloud is in front of it (distant clouds fade into
// the haze). Crepuscular rays: the atmosphere ray march is shadowed by the clouds towards the sun.
// Wind: the clouds drift with the wind at 850 hPa (Open-Meteo) since the time of the data.

import * as THREE from 'three';
import * as CloudData from './CloudData.js';

export const CLOUD_SOURCES = ['satellite', 'model', 'manual', 'off'];
export const DEFAULT_CLOUD_SETTINGS = {
  source: 'satellite',
  manual: { cover: 0.5, top: 2.0, eps: 0.9 }, // cover 0..1, top km, emissivity 0..1
};
const NOISE_SIZE = 64;
const REFRESH_LIVE_MS = 10 * 60e3;  // New satellite data every 10 min
const REFRESH_TIME_MS = 10 * 60e3;  // A fixed date: new data when the sky time moves more than this from the data
const MIN_FETCH_INTERVAL_MS = 3000; // Time-lapse: at most one request every 3 s
const DRIFT_STEP_KM = 0.08;         // Re-render the sky cube when the clouds drifted more than this


// NOISE: tileable 3D Perlin-Worley (R) and Worley fBm at three frequencies (G, B, A), 64^3, on the GPU
const noiseFragment = /* glsl */`
  precision highp float;
  uniform float u_layer;
  varying vec2 vUv;
  const float SIZE = ${NOISE_SIZE}.0;

  vec3 hash33(vec3 p) {
    p = fract(p * vec3(0.1031, 0.1030, 0.0973));
    p += dot(p, p.yxz + 33.33);
    return fract((p.xxy + p.yxx) * p.zyx);
  }
  // Gradient noise, periodic with 'period' cells, in [-1, 1]
  float gradientNoise(vec3 x, float period) {
    vec3 i = floor(x), f = fract(x);
    vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
    float n[8];
    for (int k = 0; k < 8; k++) {
      vec3 o = vec3(float(k & 1), float((k >> 1) & 1), float((k >> 2) & 1));
      vec3 g = normalize(hash33(mod(i + o, period)) * 2.0 - 1.0);
      n[k] = dot(g, f - o);
    }
    return mix(mix(mix(n[0], n[1], u.x), mix(n[2], n[3], u.x), u.y),
               mix(mix(n[4], n[5], u.x), mix(n[6], n[7], u.x), u.y), u.z) * 1.5;
  }
  float perlinFbm(vec3 p, float freq, int octaves) {
    float g = exp2(-0.85), amp = 1.0, sum = 0.0, norm = 0.0;
    for (int o = 0; o < 8; o++) {
      if (o >= octaves) break;
      sum += amp * gradientNoise(p * freq, freq);
      norm += amp;
      freq *= 2.0;
      amp *= g;
    }
    return sum / norm;
  }
  // 1 - distance to the nearest feature point (cells of a periodic grid)
  float worley(vec3 p, float period) {
    vec3 id = floor(p), f = fract(p);
    float d = 1.0;
    for (int k = 0; k < 27; k++) {
      vec3 o = vec3(float(k % 3), float((k / 3) % 3), float(k / 9)) - 1.0;
      vec3 q = o + hash33(mod(id + o, period));
      vec3 v = f - q;
      d = min(d, dot(v, v));
    }
    return 1.0 - sqrt(d);
  }
  float worleyFbm(vec3 p, float freq) {
    return worley(p * freq, freq) * 0.625 + worley(p * freq * 2.0, freq * 2.0) * 0.25
      + worley(p * freq * 4.0, freq * 4.0) * 0.125;
  }
  float remap(float x, float a, float b, float c, float d) { return c + (x - a) / (b - a) * (d - c); }

  void main() {
    vec3 p = vec3(vUv, (u_layer + 0.5) / SIZE);
    float freq = 4.0;
    float pfbm = mix(1.0, perlinFbm(p, 4.0, 7), 0.5);
    pfbm = abs(pfbm * 2.0 - 1.0); // Billowy
    float g = worleyFbm(p, freq), b = worleyFbm(p, freq * 2.0), a = worleyFbm(p, freq * 4.0);
    float r = remap(pfbm, 0.0, 1.0, g, 1.0); // Perlin-Worley
    gl_FragColor = vec4(clamp(r, 0.0, 1.0), g, b, a);
  }
`;

export function createCloudNoise(renderer) {
  const target = new THREE.WebGL3DRenderTarget(NOISE_SIZE, NOISE_SIZE, NOISE_SIZE, {
    type: THREE.UnsignedByteType, format: THREE.RGBAFormat, depthBuffer: false });
  const texture = target.texture;
  texture.wrapS = texture.wrapT = texture.wrapR = THREE.RepeatWrapping;
  texture.minFilter = texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  const material = new THREE.ShaderMaterial({
    vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: noiseFragment, uniforms: { u_layer: { value: 0 } }, depthTest: false, depthWrite: false });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  quad.frustumCulled = false;
  const scene = new THREE.Scene(); scene.add(quad);
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const previous = renderer.getRenderTarget();
  for (let layer = 0; layer < NOISE_SIZE; layer++) {
    material.uniforms.u_layer.value = layer;
    renderer.setRenderTarget(target, layer);
    renderer.render(scene, camera);
  }
  renderer.setRenderTarget(previous);
  material.dispose();
  quad.geometry.dispose();
  return { target, texture };
}


// GLSL of the clouds, inserted in the sky cube shader (needs ATMOSPHERE_GLSL and the sun/moon uniforms of SkyCube.js)
export const CLOUDS_GLSL = /* glsl */`
  uniform sampler2D u_cloudData;     // R cover, G top (km), B emissivity (half floats)
  uniform vec4 u_cloudRegion;        // minLat, minLon, maxLat, maxLon (rad)
  uniform vec2 u_observerLatLon;     // rad
  uniform vec2 u_cloudOffset;        // km (east, north) the clouds drifted since the data
  uniform highp sampler3D u_cloudNoise;
  uniform float u_cloudProcedural;   // 0: the data draws the shapes (satellite), 1: smooth data, shapes from the noise
  uniform vec3 u_cloudAmbient;       // Sky radiance that lights the clouds from above (unexposed)
  uniform float u_cloudsOn;
  uniform float u_cloudMaxTop;       // km: highest top in the data (the march stops there)

  const float NOISE_TILE = 30.0;     // km: base shapes (features of ~1-3 km)
  const float DETAIL_TILE = 6.0;     // km: erosion of the edges (near clouds only)
  const float CLOUD_SIGMA = 24.0;    // 1/km: extinction of the densest cloud
  const float CLOUD_MIN_H = 0.2;     // km: the lowest cloud base

  float remapC(float x, float a, float b, float c, float d) { return c + (x - a) / max(b - a, 1e-4) * (d - c); }
  // Base shape of the clouds from the noise (Perlin-Worley eroded by Worley fBm, Schneider 2015), stretched to ~0..1:
  // measured on the generated texture, it spans 0.62 (5 %) to 0.80 (95 %). So a cover c is about that fraction
  float cloudShape(vec4 n) {
    float wfbm = n.g * 0.625 + n.b * 0.25 + n.a * 0.125;
    float s = clamp(remapC(n.r, wfbm - 1.0, 1.0, 0.0, 1.0), 0.0, 1.0);
    return clamp((s - 0.6) / 0.22, 0.0, 1.0);
  }
  float hashDir(vec3 d) { return fract(sin(dot(d, vec3(12.9898, 78.233, 37.719))) * 43758.5453); }

  // Latitude and longitude (rad) of the point of the Earth below p (sky frame: observer at +y, north -z, east +x)
  vec2 latLonOf(vec3 p) {
    vec3 n = normalize(p);
    float delta = atan(length(n.xz), n.y);
    float theta = atan(n.x, -n.z);
    float lat0 = u_observerLatLon.x;
    float sinLat = sin(lat0) * cos(delta) + cos(lat0) * sin(delta) * cos(theta);
    float lat = asin(clamp(sinLat, -1.0, 1.0));
    float lon = u_observerLatLon.y + atan(sin(theta) * sin(delta) * cos(lat0), cos(delta) - sin(lat0) * sinLat);
    return vec2(lat, lon);
  }

  // (cover, top km, emissivity, inside the data) at the point below p, drifted with the wind
  vec4 cloudDataAt(vec3 p) {
    vec2 ll = latLonOf(p);
    ll -= vec2(u_cloudOffset.y, u_cloudOffset.x / max(cos(ll.x), 0.1)) / BOTTOM_RADIUS;
    vec2 uv = vec2((ll.y - u_cloudRegion.y) / (u_cloudRegion.w - u_cloudRegion.y),
                   (ll.x - u_cloudRegion.x) / (u_cloudRegion.z - u_cloudRegion.x));
    if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) return vec4(0.0);
    // Fade out at the edges of the data (beyond them nothing is known)
    float edge = smoothstep(0.0, 0.02, min(min(uv.x, uv.y), min(1.0 - uv.x, 1.0 - uv.y)));
    vec4 c = texture2D(u_cloudData, uv);
    return vec4(c.r * edge, c.g, c.b, 1.0);
  }

  // Base of the cloud (km) from its top and emissivity (see the header of Clouds.js)
  float cloudBase(float top, float eps) {
    float low = mix(0.35, 1.1, eps);
    float mid = mix(0.8, 2.0, eps);
    float high = eps < 0.6 ? mix(0.3, 1.5, eps / 0.6) : mix(1.5, max(1.5, top - 1.0), (eps - 0.6) / 0.4);
    float th = top < 3.0 ? mix(low, mid, smoothstep(2.0, 3.0, top)) : mix(mid, high, smoothstep(5.5, 7.0, top));
    return max(CLOUD_MIN_H, top - th);
  }

  // Relative density (0..1) at p (height h km), with its data. far: 0 near .. 1 far, where the noise is finer than a
  // texel of the cube and is replaced by its mean (no speckles)
  float cloudDensityLod(vec3 p, float h, vec4 data, bool detail, float far) {
    float cover = data.x, top = data.y, eps = data.z;
    if (cover < 0.01 || h > top) return 0.0;
    float base = cloudBase(top, eps);
    if (h < base) return 0.0;
    float hf = (h - base) / max(top - base, 0.05);
    // Vertical profile: flat base, rounded top (cumuliform when opaque; cirrus more even)
    float profile = smoothstep(0.0, 0.1, hf) * (1.0 - smoothstep(mix(0.8, 0.4, eps), 1.0, hf));
    float shape = mix(cloudShape(texture(u_cloudNoise, p / NOISE_TILE)), 0.5, far);
    // Coverage (Schneider 2015): the noise above 1 - cover. With satellite data the cover already has the shapes
    // (1 km): the noise only breaks it up a little; with smooth model data the noise makes the clouds
    float c = mix(min(1.0, cover * 1.25), cover, u_cloudProcedural);
    float d = clamp(remapC(shape * profile, 1.0 - c, 1.0, 0.0, 1.0), 0.0, 1.0);
    d = mix(max(d, cover * profile * 0.5 * smoothstep(0.3, 0.7, shape)), d, u_cloudProcedural);
    if (detail && d > 0.0) {
      vec4 nd = texture(u_cloudNoise, p / DETAIL_TILE);
      float dfbm = nd.g * 0.625 + nd.b * 0.25 + nd.a * 0.125;
      d = clamp(remapC(d, dfbm * 0.35 * (1.0 - 0.5 * hf), 1.0, 0.0, 1.0), 0.0, 1.0);
    }
    return d * mix(0.12, 1.0, eps);
  }
  float cloudDensity(vec3 p, float h, vec4 data, bool detail) { return cloudDensityLod(p, h, data, detail, 0.0); }

  float hgPhase(float nu, float g) {
    float g2 = g * g;
    return (1.0 - g2) / (4.0 * PI_A * pow(max(1.0 + g2 - 2.0 * g * nu, 1e-4), 1.5));
  }
  // Light scattered by a cloud sample: octaves of multiple scattering (each one less attenuated, less forward)
  float cloudScattering(float nu, float tau) {
    float a = 1.0, b = 1.0, c = 1.0, sum = 0.0;
    for (int o = 0; o < 3; o++) {
      float phase = mix(hgPhase(nu, 0.8 * c), hgPhase(nu, -0.25 * c), 0.3);
      sum += a * exp(-b * tau) * phase;
      a *= 0.5; b *= 0.4; c *= 0.5;
    }
    return sum;
  }

  // Optical depth from p towards the light, through the clouds (a few samples, then the rest of the slab)
  float lightOpticalDepth(vec3 p, vec3 L, vec4 data, bool detail) {
    const int N = 4;
    float tau = 0.0, prev = 0.0;
    float dists[4];
    dists[0] = 0.08; dists[1] = 0.3; dists[2] = 0.75; dists[3] = 1.6;
    for (int k = 0; k < N; k++) {
      vec3 q = p + L * dists[k];
      float hq = length(q) - BOTTOM_RADIUS;
      tau += cloudDensity(q, hq, data, detail && k < 2) * CLOUD_SIGMA * (dists[k] - prev);
      prev = dists[k];
    }
    return tau;
  }

  // Ray march through the clouds along rd from ro. Returns (radiance, transmittance); tMean: mean distance of the
  // light received (aerial perspective)
  vec4 marchClouds(vec3 ro, vec3 rd, out float tMean) {
    tMean = 0.0;
    if (u_cloudsOn < 0.5 || rd.y < -0.03) return vec4(0.0, 0.0, 0.0, 1.0);
    float tIn = raySphere(ro, rd, BOTTOM_RADIUS + CLOUD_MIN_H);
    float tOut = raySphere(ro, rd, BOTTOM_RADIUS + u_cloudMaxTop);
    if (tOut <= 0.0) return vec4(0.0, 0.0, 0.0, 1.0);
    tIn = max(tIn, 0.0);
    // Adaptive steps: outside the slab of the cloud below (between its base and top), towards it in big steps; inside,
    // steps of about two texels of the cube at that distance (40 m near, coarser far away)
    vec3 L = vec3(0.0);
    float T = 1.0, wsum = 0.0;
    bool moonUp = u_moonDirection.y > -0.1 && u_moonE.g > 0.0;
    float coarse = (tOut - tIn) / 24.0;
    float t = tIn;
    // Where a ray enters a slab varies in steps between neighbouring texels (bands): a small random offset at each
    // entry turns the bands into a faint noise, softened by the mipmaps
    float jitter = hashDir(rd);
    bool inside = false;
    for (int i = 0; i < CLOUD_STEPS; i++) {
      if (t > tOut) break;
      vec3 p = ro + rd * t;
      float r = length(p);
      vec3 up = p / r;
      float h = r - BOTTOM_RADIUS;
      vec4 data = cloudDataAt(p);
      float fine = max(0.04, 0.006 * t);
      float base = cloudBase(data.y, data.z);
      if (data.x < 0.01 || h > data.y || h < base) {
        // Distance along the ray to the height of the slab here (clamped: the slab changes along the way)
        // At most 0.3 km of height per step: no slab thicker than that is stepped over (the data changes along the way)
        float cosUp = max(abs(dot(rd, up)), 0.02);
        float dh = data.x < 0.01 ? 0.3 : min(h < base ? base - h : h - data.y, 0.3);
        t += clamp(dh / cosUp, fine, max(min(coarse, 0.3 / cosUp), fine));
        inside = false;
        continue;
      }
      if (!inside) { inside = true; t += jitter * fine * (1.0 - smoothstep(20.0, 60.0, t)); jitter = fract(jitter * 7.13 + 0.37); }
      float dt = fine;
      vec3 pm = ro + rd * (t + 0.5 * dt); // Middle of the step
      float far = smoothstep(30.0, 160.0, t);
      bool detail = t < 25.0; // Detail noise only on the near clouds
      float hm = length(pm) - BOTTOM_RADIUS;
      float dens = cloudDensityLod(pm, hm, data, detail, far);
      t += dt;
      if (dens <= 0.0) continue;
      float sigma = dens * CLOUD_SIGMA;
      float hf = clamp((hm - base) / max(data.y - base, 0.05), 0.0, 1.0);
      // Sun: its colour at this height (through the air), the optical depth towards it through the cloud
      vec3 S = vec3(0.0);
      float muS = dot(up, u_sunDirection);
      vec3 sunAt = u_sunE * transmittanceToTop(r, muS) * planetShadow(r, muS);
      if (sunAt.r + sunAt.g + sunAt.b > 0.0) {
        // Far away: the optical depth from the rest of the slab above (no samples)
        float tau = far < 0.5 ? lightOpticalDepth(pm, u_sunDirection, data, detail)
          : sigma * (data.y - hm) / max(muS, 0.1) * 0.5;
        float nu = dot(rd, u_sunDirection);
        // Powder: inner parts scatter more light out than thin edges, seen away from the sun
        float powder = mix(1.0, 1.0 - exp(-2.0 * sigma * 0.15), 0.5 * (1.0 - smoothstep(-0.6, 0.6, nu)));
        S += sunAt * cloudScattering(nu, tau) * powder;
      }
      if (moonUp) {
        float muM = dot(up, u_moonDirection);
        vec3 moonAt = u_moonE * transmittanceToTop(r, muM) * planetShadow(r, muM);
        float tauM = sigma * (data.y - hm) / max(muM, 0.15) * 0.5;
        S += moonAt * cloudScattering(dot(rd, u_moonDirection), tauM);
      }
      // Sky light: from above, less at the bottom of the cloud
      S += u_cloudAmbient * mix(0.3, 1.0, hf) * 0.9;
      float Ti = exp(-sigma * dt);
      float w = T * (1.0 - Ti);
      L += S * w; // Albedo 1: in-scattering sigma_s = sigma
      tMean += w * t;
      wsum += w;
      T *= Ti;
      // Opaque: stop. T = 0 exactly, as what is left would still let the sun's disc (~1e6 times the sky) through
      if (T < 0.01) { T = 0.0; break; }
    }
    tMean = wsum > 0.0 ? tMean / wsum : tOut;
    return vec4(L, T);
  }

  // Flat layer (low quality): the cloud at the middle of its slab, its optical depth from the 2D noise
  vec4 flatClouds(vec3 ro, vec3 rd, out float tMean) {
    tMean = 0.0;
    if (u_cloudsOn < 0.5 || rd.y < -0.03) return vec4(0.0, 0.0, 0.0, 1.0);
    // First guess at 2 km, then at the middle of the slab found there
    float t = raySphere(ro, rd, BOTTOM_RADIUS + 2.0);
    if (t <= 0.0) return vec4(0.0, 0.0, 0.0, 1.0);
    vec4 data = cloudDataAt(ro + rd * t);
    float base = cloudBase(data.y, data.z);
    float hm = 0.5 * (base + data.y);
    t = raySphere(ro, rd, BOTTOM_RADIUS + max(hm, CLOUD_MIN_H));
    if (t <= 0.0) return vec4(0.0, 0.0, 0.0, 1.0);
    vec3 p = ro + rd * t;
    data = cloudDataAt(p);
    if (data.x < 0.01) return vec4(0.0, 0.0, 0.0, 1.0);
    base = cloudBase(data.y, data.z);
    float thick = max(data.y - base, 0.0);
    float shape = cloudShape(texture(u_cloudNoise, vec3(p.xz / NOISE_TILE, 0.37)));
    float c = mix(min(1.0, data.x * 1.25), data.x, u_cloudProcedural);
    float d = clamp(remapC(shape, 1.0 - c, 1.0, 0.0, 1.0), 0.0, 1.0) * mix(0.12, 1.0, data.z);
    vec3 up = normalize(p);
    float cosV = max(abs(dot(rd, up)), 0.08);
    float tau = d * CLOUD_SIGMA * thick * 0.6 / cosV;
    float T = exp(-tau);
    float r = length(p);
    float muS = dot(up, u_sunDirection);
    vec3 sunAt = u_sunE * transmittanceToTop(r, muS) * planetShadow(r, muS);
    float tauS = d * CLOUD_SIGMA * thick * 0.3 / max(muS, 0.1);
    vec3 S = sunAt * cloudScattering(dot(rd, u_sunDirection), tauS) + u_cloudAmbient * 0.7;
    tMean = t;
    return vec4(S * (1.0 - T), T);
  }

  // Shadow of the clouds on the sun light at p (crepuscular rays): the cloud met along the sun direction
  float cloudShadow(vec3 p) {
    if (u_cloudsOn < 0.5) return 1.0;
    float r = length(p);
    vec3 up = p / r;
    float muS = dot(up, u_sunDirection);
    float h = r - BOTTOM_RADIUS;
    if (muS < 0.02 || h > u_cloudMaxTop) return 1.0;
    // Where the sun ray from p crosses 2 km, then the middle of the cloud found there
    vec4 data = cloudDataAt(p + u_sunDirection * max(0.0, 2.0 - h) / muS);
    if (data.x < 0.01) return 1.0;
    float base = cloudBase(data.y, data.z);
    float hm = 0.5 * (base + data.y);
    if (h > hm) return 1.0;
    vec3 q = p + u_sunDirection * (hm - h) / muS;
    data = cloudDataAt(q);
    if (data.x < 0.01) return 1.0;
    base = cloudBase(data.y, data.z);
    float thick = max(data.y - base, 0.0);
    float shape = cloudShape(texture(u_cloudNoise, q / NOISE_TILE));
    float c = mix(min(1.0, data.x * 1.25), data.x, u_cloudProcedural);
    float d = clamp(remapC(shape, 1.0 - c, 1.0, 0.0, 1.0), 0.0, 1.0) * mix(0.12, 1.0, data.z);
    float tau = d * CLOUD_SIGMA * thick * 0.5 / muS;
    return exp(-min(tau, 30.0));
  }
`;


// The sky cube fragment shader with the clouds. mode: 'volumetric' | 'flat'; steps: of the volumetric march
export function cloudSkyFragment(ATMOSPHERE_GLSL, MULTISCATTERING_GLSL, SKY_RADIANCE_GLSL, mode, steps) {
  return /* glsl */`
  precision highp float;
  precision highp sampler3D;
  #define CLOUDS
  #define CLOUD_STEPS ${steps}
  uniform sampler2D u_transmittanceLUT;
  uniform sampler2D u_multiScatteringLUT;
  ${ATMOSPHERE_GLSL}
  ${MULTISCATTERING_GLSL}
  // Forward declarations: the atmosphere march is shadowed by the clouds (crepuscular rays)
  float cloudShadow(vec3 p);
  ${SKY_RADIANCE_GLSL}
  ${CLOUDS_GLSL}
  varying vec3 vDir;
  void main() {
    vec3 d = normalize(vDir);
    vec3 ro = vec3(0.0, BOTTOM_RADIUS + u_observerHeight, 0.0);
    vec3 L = clearSkyRadiance(d);
    float tc;
    vec4 cl = ${mode == 'flat' ? 'flatClouds' : 'marchClouds'}(ro, d, tc);
    #ifdef CLOUD_DEBUG
    if (CLOUD_DEBUG == 1) { gl_FragColor = vec4(cl.rgb, cl.a); return; }
    if (CLOUD_DEBUG == 2) { gl_FragColor = vec4(tc, 0.0, 0.0, cl.a); return; }
    if (CLOUD_DEBUG == 3) { vec3 Tq; gl_FragColor = vec4(atmosphereRadiance(d, tc, Tq), cl.a); return; }
    if (CLOUD_DEBUG == 4) { gl_FragColor = vec4(L, cl.a); return; }
    #endif
    if (cl.a < 0.999) {
      // Aerial perspective: the air in front of the cloud, then the cloud, then what is behind it, dimmed
      vec3 Tf;
      vec3 Lf = atmosphereRadiance(d, tc, Tf);
      L = Lf + Tf * cl.rgb + cl.a * max(L - Lf, vec3(0.0));
    }
    gl_FragColor = vec4(L * u_preExposure, cl.a);
  }
`;
}


// CLOUD SHADOWS ON THE SEA: transmittance of the sun light through the clouds, over a window around the observer
// (x east, z south, km), marching from each point of the sea towards the sun through the same clouds as the sky
export const SHADOW_WINDOW = 4;  // km: half-size of the window
const SHADOW_SIZE = 256;          // texels: ~30 m each
function cloudShadowFragment(ATMOSPHERE_GLSL, MULTISCATTERING_GLSL, SKY_RADIANCE_GLSL) {
  return /* glsl */`
  precision highp float;
  precision highp sampler3D;
  #define CLOUD_STEPS 1
  uniform sampler2D u_transmittanceLUT;
  uniform sampler2D u_multiScatteringLUT;
  uniform float u_shadowWindow;
  ${ATMOSPHERE_GLSL}
  ${MULTISCATTERING_GLSL}
  ${SKY_RADIANCE_GLSL}
  ${CLOUDS_GLSL}
  varying vec2 vUv;
  void main() {
    vec3 L = u_sunDirection;
    if (L.y < 0.02 || u_cloudsOn < 0.5) { gl_FragColor = vec4(1.0); return; }
    vec2 g = (vUv * 2.0 - 1.0) * u_shadowWindow;
    vec3 p0 = vec3(g.x, BOTTOM_RADIUS, g.y);
    float t0 = CLOUD_MIN_H / L.y, t1 = u_cloudMaxTop / L.y;
    const int N = 32;
    float dt = (t1 - t0) / float(N);
    float tau = 0.0;
    for (int i = 0; i < N; i++) {
      vec3 p = p0 + L * (t0 + (float(i) + 0.5) * dt);
      float h = length(p) - BOTTOM_RADIUS;
      vec4 data = cloudDataAt(p);
      if (data.x < 0.01) continue;
      tau += cloudDensity(p, h, data, false) * CLOUD_SIGMA * dt;
    }
    // Light scattered forward through the cloud still reaches the sea (the shadow of a thin cloud is not black)
    float T = exp(-tau) + (1.0 - exp(-tau)) * 0.12 * exp(-0.1 * tau);
    gl_FragColor = vec4(T, T, T, 1.0);
  }
`;
}

// CLOUD MANAGER: fetches the data for the place and time of the sky, keeps the texture and the uniforms
export class Clouds {
  // skyCube: SkyCube.js. glsl: {ATMOSPHERE_GLSL, MULTISCATTERING_GLSL, SKY_RADIANCE_GLSL}
  constructor(renderer, skyCube, glsl, quality = 'high') {
    this.renderer = renderer;
    this.cube = skyCube;
    this.glsl = glsl;
    this.settings = JSON.parse(JSON.stringify(DEFAULT_CLOUD_SETTINGS));
    this.noise = createCloudNoise(renderer);
    this.dataTexture = null;
    this.data = null;      // Last data (CloudData.js)
    this.status = { state: 'idle', message: '' };
    this.wind = { speed: 8, direction: 270, source: 'default' }; // m/s, from (deg)
    this.lastFetch = -Infinity;
    this.fetching = false;
    this.request = null;    // {lat, lon, date | null, source}
    this.offset = new THREE.Vector2();
    this.renderedOffset = new THREE.Vector2(1e9, 1e9);
    this.onStatus = null;

    this.uniforms = {
      u_cloudData: { value: null },
      u_cloudRegion: { value: new THREE.Vector4() },
      u_observerLatLon: { value: new THREE.Vector2() },
      u_cloudOffset: { value: new THREE.Vector2() },
      u_cloudNoise: { value: this.noise.texture },
      u_cloudProcedural: { value: 0 },
      u_cloudAmbient: { value: new THREE.Vector3(1, 1.4, 2) },
      u_cloudsOn: { value: 0 },
      u_cloudMaxTop: { value: 13 },
    };
    this.setQuality(quality);

    // Shadow map, rendered at the start of every refresh of the sky cube (same sun, same drift)
    this.shadowTarget = new THREE.WebGLRenderTarget(SHADOW_SIZE, SHADOW_SIZE, { type: THREE.UnsignedByteType,
      minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false, generateMipmaps: false });
    const cubeU = skyCube.material.uniforms;
    this.shadowMaterial = new THREE.ShaderMaterial({
      vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: cloudShadowFragment(glsl.ATMOSPHERE_GLSL, glsl.MULTISCATTERING_GLSL, glsl.SKY_RADIANCE_GLSL),
      // The uniforms of the sky cube (sun, moon, LUTs: the snapshot of the refresh) and of the clouds
      uniforms: { ...cubeU, ...this.uniforms, u_shadowWindow: { value: SHADOW_WINDOW } },
      depthTest: false, depthWrite: false });
    this.shadowScene = new THREE.Scene();
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.shadowMaterial);
    quad.frustumCulled = false;
    this.shadowScene.add(quad);
    this.shadowCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.onShadow = null; // callback(texture | null, windowKm)
    skyCube.onBeforeRefresh = () => this.renderShadow();
  }

  // Shadows only with volumetric clouds (medium, high): the flat layers of 'low' have no shadow pass
  renderShadow() {
    const on = this.uniforms.u_cloudsOn.value > 0.5 && this.quality != 'low';
    if (on) {
      const r = this.renderer, previous = r.getRenderTarget();
      r.setRenderTarget(this.shadowTarget);
      r.render(this.shadowScene, this.shadowCamera);
      r.setRenderTarget(previous);
    }
    if (this.onShadow) this.onShadow(on ? this.shadowTarget.texture : null, SHADOW_WINDOW);
  }

  // 'low': flat layers; 'medium': 40 steps; 'high': 64 steps
  setQuality(name) {
    this.quality = name;
    const mode = name == 'low' ? 'flat' : 'volumetric';
    const steps = name == 'high' ? 192 : 112; // Iterations of the adaptive march (empty space takes big steps)
    this.cube.setMaterial(cloudSkyFragment(this.glsl.ATMOSPHERE_GLSL, this.glsl.MULTISCATTERING_GLSL,
      this.glsl.SKY_RADIANCE_GLSL, mode, steps), this.uniforms);
  }

  setSettings(partial) {
    const s = this.settings;
    if (partial.source) s.source = partial.source;
    if (partial.manual) Object.assign(s.manual, partial.manual);
    this.request = null; // Fetch again
    if (s.source == 'off') {
      this.uniforms.u_cloudsOn.value = 0;
      this.setStatus('off', 'No clouds');
      this.cube.requestUpdate();
    }
  }
  getSettings() { return JSON.parse(JSON.stringify(this.settings)); }

  setStatus(state, message) {
    this.status = { state, message, source: this.data ? this.data.source : null, time: this.data ? this.data.time : null,
      wind: this.wind };
    if (this.onStatus) this.onStatus(this.status);
  }

  // Every frame: the place and time of the sky. dtSky: seconds of sky time since the last call
  update(lat, lon, skyTime, live, skyAmbient) {
    const u = this.uniforms;
    u.u_observerLatLon.value.set(lat * Math.PI / 180, lon * Math.PI / 180);
    if (skyAmbient) u.u_cloudAmbient.value.fromArray(skyAmbient);
    const s = this.settings;
    if (s.source == 'off') return;

    // New data needed? (place, source, time)
    const req = this.request;
    const moved = !req || Math.abs(req.lat - lat) > 0.05 || Math.abs(req.lon - lon) > 0.05 || req.source != s.source;
    const stale = req && (live ? (!req.live || Date.now() - req.at > REFRESH_LIVE_MS)
      : (req.live || Math.abs(req.time - skyTime) > REFRESH_TIME_MS));
    if ((moved || stale) && !this.fetching && (s.source == 'manual' || performance.now() - this.lastFetch > MIN_FETCH_INTERVAL_MS))
      this.fetch(lat, lon, live ? null : new Date(skyTime));

    // Drift with the wind since the time of the data
    if (this.data) {
      const dataTime = this.data.live ? (this.request ? this.request.at : Date.now()) - 15 * 60e3 : this.data.time.getTime();
      const dtSec = (skyTime - dataTime) / 1000;
      const w = this.wind, toward = (w.direction + 180) * Math.PI / 180;
      const km = w.speed * dtSec / 1000;
      this.offset.set(km * Math.sin(toward), km * Math.cos(toward)); // east, north
      if (this.offset.distanceTo(this.renderedOffset) > DRIFT_STEP_KM) {
        this.renderedOffset.copy(this.offset);
        u.u_cloudOffset.value.copy(this.offset);
        this.cube.requestUpdate();
      }
    }
  }

  async fetch(lat, lon, date) {
    const s = this.settings;
    const request = { lat, lon, live: !date, time: date ? date.getTime() : Date.now(), source: s.source, at: Date.now() };
    this.request = request;
    this.fetching = true;
    this.lastFetch = performance.now();
    this.setStatus('loading', s.source == 'satellite' ? 'Loading Meteosat clouds…' : s.source == 'model' ? 'Loading model clouds…' : '');
    let data = null;
    try {
      if (s.source == 'manual') data = CloudData.manualClouds(lat, lon, s.manual);
      else if (s.source == 'model') data = await CloudData.fetchModel(lat, lon, date);
      else {
        try { data = await CloudData.fetchSatellite(lat, lon, date); }
        catch (e) {
          if (!(e instanceof CloudData.FutureDateError)) console.warn('Clouds: satellite failed, model instead', e);
          data = await CloudData.fetchModel(lat, lon, date);
          data.fallback = e instanceof CloudData.FutureDateError ? 'future' : 'error';
        }
      }
      // Wind at the height of the clouds (850 hPa, ~1.5 km)
      if (s.source != 'manual') this.fetchWind(lat, lon, date).catch(e => console.warn('Clouds: no wind', e));
    } catch (e) {
      console.warn('Clouds: no data', e);
      this.fetching = false;
      this.setStatus('error', 'Could not load the clouds: ' + (e.message || e));
      return;
    }
    this.fetching = false;
    if (request != this.request) return; // Superseded
    this.applyData(data);
  }

  async fetchWind(lat, lon, date) {
    const params = { latitude: lat.toFixed(3), longitude: lon.toFixed(3), wind_speed_unit: 'ms', timezone: 'GMT' };
    const vars = 'wind_speed_850hPa,wind_direction_850hPa';
    if (date) { const day = date.toISOString().slice(0, 10); Object.assign(params, { hourly: vars, start_date: day, end_date: day }); }
    else params.current = vars;
    const json = await fetch('https://api.open-meteo.com/v1/forecast?' + new URLSearchParams(params)).then(r => r.json());
    if (json.error) throw new Error(json.reason);
    const k = date ? Math.min(23, date.getUTCHours()) : 0;
    const speed = date ? json.hourly.wind_speed_850hPa[k] : json.current.wind_speed_850hPa;
    const direction = date ? json.hourly.wind_direction_850hPa[k] : json.current.wind_direction_850hPa;
    if (Number.isFinite(speed) && Number.isFinite(direction)) {
      this.wind = { speed, direction, source: 'Open-Meteo 850 hPa' };
      this.renderedOffset.set(1e9, 1e9); // Re-render with the new drift
      this.setStatus(this.status.state, this.status.message);
    }
  }

  applyData(data) {
    this.data = data;
    if (this.dataTexture) this.dataTexture.dispose();
    // Half floats: filterable on every WebGL2 device (float32 needs an extension)
    const half = new Uint16Array(data.data.length);
    for (let i = 0; i < half.length; i++) half[i] = THREE.DataUtils.toHalfFloat(data.data[i]);
    const tex = new THREE.DataTexture(half, data.width, data.height, THREE.RGBAFormat, THREE.HalfFloatType);
    tex.minFilter = tex.magFilter = THREE.LinearFilter;
    tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    this.dataTexture = tex;
    const r = data.region, d2r = Math.PI / 180;
    const u = this.uniforms;
    u.u_cloudData.value = tex;
    u.u_cloudRegion.value.set(r.minLat * d2r, r.minLon * d2r, r.maxLat * d2r, r.maxLon * d2r);
    u.u_cloudProcedural.value = data.source == 'satellite' ? 0 : 1;
    // Highest top with some cover (the march ends there)
    let maxTop = 0.5;
    for (let i = 0; i < data.data.length; i += 4) if (data.data[i] > 0.05) maxTop = Math.max(maxTop, data.data[i + 1]);
    u.u_cloudMaxTop.value = Math.min(13, maxTop + 0.3);
    u.u_cloudsOn.value = 1;
    this.renderedOffset.set(1e9, 1e9);
    this.cube.requestUpdate();
    const names = { satellite: 'Meteosat (EUMETSAT)', model: 'Model (Open-Meteo)', manual: 'Manual' };
    const why = { future: ' (forecast: no satellite images of the future)', error: ' (satellite not available)' };
    this.setStatus('ready', names[data.source] + (why[data.fallback] || ''));
  }

  dispose() {
    this.noise.target.dispose();
    this.shadowTarget.dispose();
    this.shadowMaterial.dispose();
    if (this.dataTexture) this.dataTexture.dispose();
  }
}
