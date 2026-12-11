// Sky state: where the sun, the moon, the planets and the stars are, seen from a place at a time, and the light they
// give after crossing the atmosphere.
//
// Astronomy: astronomy-engine (Don Cross, MIT, lib/astronomy-engine). Topocentric apparent positions (precession,
// nutation, aberration, parallax of the moon) and refraction ('normal'). The stars come from the Yale Bright Star
// Catalogue (Assets/Sky/stars.bin, J2000 unit vectors): one rotation, EQJ (J2000 equator) to the local horizon, places
// them all.
//
// Scene frame: north = -z, east = +x, up = +y. The horizontal frame of astronomy-engine (HOR) is x north, y west,
// z zenith, so scene = (-y, z, -x).
//
// Light: the atmosphere of Atmosphere.js (Hillaire 2020 parameters). A CPU copy of its transmittance gives the sun and
// moon colours, and a single-scattering estimate of the sky luminance sets the exposure (eye adaptation). The GPU sky
// is the reference; the CPU only needs to agree in colour and order of magnitude.
//
// Units: SUN_E is the sun irradiance at the top of the atmosphere. It is chosen so that the daytime sky radiance is of
// the order of 1 (the brightness of the sky before this module), so that the exposure of a day scene is ~1.

import * as Astronomy from '/SeaStateVirtualLab/lib/astronomy-engine/astronomy.js';
import { ATMOSPHERE, SUN_E, SUN_ANGULAR_RADIUS, MOON_ANGULAR_RADIUS } from './Atmosphere.js';

// Boia del Somorrostro (Barcelona), the buoy of boiasomorrostro (MapBuoyLocation.vue)
export const DEFAULT_LOCATION = { lat: 41.375694, lon: 2.216194, name: 'Somorrostro buoy, Barcelona' };

// Magnitudes: the sun is -26.74. Irradiance of a body of magnitude m relative to the sun's
const SUN_MAG = -26.74;
export const magnitudeToIrradiance = m => SUN_E * Math.pow(10, -0.4 * (m - SUN_MAG));

// Planets drawn with the stars (brightness from their magnitude)
const PLANETS = ['Venus', 'Mars', 'Jupiter', 'Saturn', 'Mercury'];

// Natural night sky (airglow, zodiacal light, unresolved stars): ~22 mag/arcsec^2, a radiance relative to the sun of
// 10^(-0.4 (22 + 26.74)) / 2.35e-11 sr ~ 1.3e-9. Times SUN_E
export const NIGHT_SKY_RADIANCE = 1.3e-9 * SUN_E;

// EXPOSURE (eye adaptation): exposure = EXPOSURE_KEY / L^EXPOSURE_POWER, L the adapting luminance (mean of the zenith
// and the horizon). A power < 1 adapts partially: nights stay darker than days, as they look. The sun 45° high
// (L = 3.27) gives 0.4: a deep blue zenith and a pale horizon that does not saturate; a moonless night (L ~ 1.5e-7)
// shows the sky at ~0.09 of white, dark blue, with the stars standing out
export const DAY_EXPOSURE = 0.4;
const EXPOSURE_POWER = 0.84;
const EXPOSURE_KEY = DAY_EXPOSURE * Math.pow(3.27, EXPOSURE_POWER);


// CPU ATMOSPHERE (same model and parameters as the GPU, Atmosphere.js). Lengths in km
const A = ATMOSPHERE;
function extinctionAt(h, out) {
  const dR = Math.exp(-h / A.rayleighScaleHeight), dM = Math.exp(-h / A.mieScaleHeight);
  const dO = Math.max(0, 1 - Math.abs(h - A.ozoneCenter) / A.ozoneHalfWidth);
  for (let i = 0; i < 3; i++)
    out[i] = A.rayleighScattering[i] * dR + A.mieExtinction * dM + A.ozoneAbsorption[i] * dO;
  return out;
}
const tmp3 = [0, 0, 0];
// Transmittance from height h (km above the ground) towards a direction of cosine mu with the vertical, to the top of
// the atmosphere. 0 if the ray hits the ground
export function transmittance(h, mu, steps = 40) {
  const r = A.bottomRadius + h;
  const disc = r * r * (mu * mu - 1) + A.bottomRadius * A.bottomRadius;
  if (mu < 0 && disc >= 0) return [0, 0, 0];
  const dTop = -r * mu + Math.sqrt(Math.max(0, r * r * (mu * mu - 1) + A.topRadius * A.topRadius));
  const dt = dTop / steps, od = [0, 0, 0];
  for (let i = 0; i < steps; i++) {
    const t = (i + 0.5) * dt;
    const hs = Math.sqrt(r * r + t * t + 2 * r * t * mu) - A.bottomRadius;
    extinctionAt(hs, tmp3);
    for (let c = 0; c < 3; c++) od[c] += tmp3[c] * dt;
  }
  return od.map(x => Math.exp(-x));
}

// Single-scattered radiance (times a multiple-scattering factor) seen from height h towards direction d (unit, y up),
// lit by a source of irradiance E (rgb) in direction s. Cheap estimate for the exposure and the fallback gradient
const MS_FACTOR = 1.35;
function skyRadianceCPU(d, s, E, h = 0.01, steps = 12) {
  const r = A.bottomRadius + h;
  const mu = d[1];
  const discG = r * r * (mu * mu - 1) + A.bottomRadius * A.bottomRadius;
  const hitsGround = mu < 0 && discG >= 0;
  const tMax = hitsGround ? -r * mu - Math.sqrt(discG)
    : -r * mu + Math.sqrt(Math.max(0, r * r * (mu * mu - 1) + A.topRadius * A.topRadius));
  const nu = d[0] * s[0] + d[1] * s[1] + d[2] * s[2];
  const phaseR = 3 / (16 * Math.PI) * (1 + nu * nu);
  const g = A.mieG, k = 3 / (8 * Math.PI) * (1 - g * g) / (2 + g * g);
  const phaseM = k * (1 + nu * nu) / Math.pow(1 + g * g - 2 * g * nu, 1.5);
  const L = [0, 0, 0], T = [1, 1, 1];
  let tPrev = 0;
  for (let i = 0; i < steps; i++) {
    const t = tMax * Math.pow((i + 0.5) / steps, 2);
    const dt = t - tPrev; tPrev = t;
    const p = [d[0] * t, r + d[1] * t, d[2] * t];
    const rs = Math.hypot(p[0], p[1], p[2]);
    const hs = rs - A.bottomRadius;
    const muS = (p[0] * s[0] + p[1] * s[1] + p[2] * s[2]) / rs;
    const Ts = transmittance(hs, muS, 12);
    const dR = Math.exp(-hs / A.rayleighScaleHeight), dM = Math.exp(-hs / A.mieScaleHeight);
    extinctionAt(hs, tmp3);
    for (let c = 0; c < 3; c++) {
      const scatR = A.rayleighScattering[c] * dR, scatM = A.mieScattering * dM;
      const S = E[c] * Ts[c] * (scatR * phaseR + scatM * phaseM) * MS_FACTOR;
      const Ti = Math.exp(-tmp3[c] * dt);
      L[c] += T[c] * S * (1 - Ti) / Math.max(tmp3[c], 1e-9);
      T[c] *= Ti;
    }
  }
  return L;
}
const luminance = c => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];


// SCENE FRAME
const horToScene = v => [-v.y, v.z, -v.x];
function directionFromHorizon(altitudeDeg, azimuthDeg) {
  const a = altitudeDeg * Math.PI / 180, z = azimuthDeg * Math.PI / 180;
  // Azimuth clockwise from north: north = -z, east = +x
  return [Math.cos(a) * Math.sin(z), Math.sin(a), -Math.cos(a) * Math.cos(z)];
}


// SKY STATE
// compute(lat, lon, date) -> {
//   date, lat, lon,
//   sun:  {direction [x,y,z], elevation, azimuth (deg), irradiance [r,g,b] at the surface (E times transmittance),
//          radiance (of the disc)},
//   moon: {direction, elevation, azimuth, phaseAngle (deg, 0 full), fraction (illuminated), phase (deg, 0 new, 180
//          full: ecliptic longitude of the moon minus the sun's), irradiance [r,g,b], magnitude, name,
//          libration {elat, elon} (deg)},
//   planets: [{name, direction, magnitude, irradiance (top of atmosphere), eqj (J2000 unit vector)}],
//   starRotation: 9 numbers, column-major (THREE.Matrix3.fromArray): J2000 equatorial to scene,
//   celestialNorth: the celestial pole in the scene,
//   skyLuminance: adapting luminance, exposure, skyZenith, skyHorizon (rgb, for the gradient fallback)
// }
// options.sunDirection: overrides the sun (manual mode of the Environment panel); the moon and the stars stay real
export function compute(lat, lon, date, options = {}) {
  const observer = new Astronomy.Observer(lat, lon, 0);
  const time = Astronomy.MakeTime(date);

  const bodyHorizon = (body) => {
    const eq = Astronomy.Equator(body, time, observer, true, true);
    const hor = Astronomy.Horizon(time, observer, eq.ra, eq.dec, 'normal');
    return { elevation: hor.altitude, azimuth: hor.azimuth, direction: directionFromHorizon(hor.altitude, hor.azimuth) };
  };

  // Sun
  const sun = bodyHorizon(Astronomy.Body.Sun);
  if (options.sunDirection) {
    const d = options.sunDirection;
    const n = Math.hypot(d[0], d[1], d[2]) || 1;
    sun.direction = [d[0] / n, d[1] / n, d[2] / n];
    sun.elevation = Math.asin(Math.max(-1, Math.min(1, sun.direction[1]))) * 180 / Math.PI;
    sun.azimuth = ((Math.atan2(sun.direction[0], -sun.direction[2]) * 180 / Math.PI) + 360) % 360;
  }
  const sunT = transmittance(0.0, sun.direction[1]);
  sun.irradiance = sunT.map(t => SUN_E * t);
  sun.transmittance = sunT;
  sun.radiance = SUN_E / (Math.PI * SUN_ANGULAR_RADIUS * SUN_ANGULAR_RADIUS);

  // Moon (topocentric: the parallax of the moon is up to 1°)
  const moon = bodyHorizon(Astronomy.Body.Moon);
  const illum = Astronomy.Illumination(Astronomy.Body.Moon, time);
  moon.phaseAngle = illum.phase_angle;
  moon.fraction = illum.phase_fraction;
  moon.magnitude = illum.mag;
  moon.phase = Astronomy.MoonPhase(time);
  moon.name = moonPhaseName(moon.phase);
  const moonT = transmittance(0.0, moon.direction[1]);
  moon.irradianceTop = magnitudeToIrradiance(illum.mag);
  moon.irradiance = moonT.map(t => moon.irradianceTop * t);
  moon.transmittance = moonT;
  // Libration (deg): the sub-Earth point of the moon moves by up to ~7° in longitude and latitude
  const lib = Astronomy.Libration(time);
  moon.libration = { elat: lib.elat, elon: lib.elon };

  // Planets
  const planets = PLANETS.map(name => {
    const body = Astronomy.Body[name];
    const p = bodyHorizon(body);
    const mag = Astronomy.Illumination(body, time).mag;
    // J2000 equatorial unit vector (topocentric), drawn with the stars through starRotation
    const v = Astronomy.Equator(body, time, observer, false, true).vec;
    const n = Math.hypot(v.x, v.y, v.z);
    return { name, direction: p.direction, elevation: p.elevation, magnitude: mag, irradiance: magnitudeToIrradiance(mag),
      eqj: [v.x / n, v.y / n, v.z / n] };
  });

  // Stars: EQJ -> HOR -> scene. RotateVector: v' = rot^T-style (rot[j][i] v_j); columns of the scene matrix are the
  // images of the EQJ axes
  const rot = Astronomy.Rotation_EQJ_HOR(time, observer);
  const axis = (x, y, z) => horToScene(Astronomy.RotateVector(rot, new Astronomy.Vector(x, y, z, time)));
  const starRotation = [...axis(1, 0, 0), ...axis(0, 1, 0), ...axis(0, 0, 1)];
  // Celestial north pole in the scene (the image of the EQJ z axis): orients the moon's disc
  const celestialNorth = starRotation.slice(6, 9);

  // Sky luminance (sun and moon light scattered by the air) and exposure
  const sources = [[sun.direction, [SUN_E, SUN_E, SUN_E]], [moon.direction, [moon.irradianceTop, moon.irradianceTop, moon.irradianceTop]]];
  const radianceTowards = (d) => {
    const L = [NIGHT_SKY_RADIANCE * 0.6, NIGHT_SKY_RADIANCE * 0.75, NIGHT_SKY_RADIANCE];
    for (const [s, E] of sources) {
      if (s[1] < -0.35) continue; // Below -20°: no light left
      const Ls = skyRadianceCPU(d, s, E);
      for (let c = 0; c < 3; c++) L[c] += Ls[c];
    }
    return L;
  };
  const skyZenith = radianceTowards([0, 1, 0]);
  // Horizon: the mean of four bearings 10° up (towards the sun, away and across)
  const sunAz = Math.atan2(sun.direction[0], -sun.direction[2]);
  const horizonSamples = [0, 0.5, 1, 1.5].map(k => {
    const az = sunAz + k * Math.PI, e = 10 * Math.PI / 180;
    return radianceTowards([Math.cos(e) * Math.sin(az), Math.sin(e), -Math.cos(e) * Math.cos(az)]);
  });
  const skyHorizon = [0, 1, 2].map(c => horizonSamples.reduce((s, L) => s + L[c], 0) / horizonSamples.length);
  const skyLuminance = 0.5 * luminance(skyZenith) + 0.5 * luminance(skyHorizon);
  const exposure = exposureFor(skyLuminance);

  return { date: new Date(date.getTime()), lat, lon, sun, moon, planets, starRotation, celestialNorth, skyZenith,
    skyHorizon, skyLuminance, exposure };
}

export function exposureFor(skyLuminance) {
  return EXPOSURE_KEY / Math.pow(Math.max(skyLuminance, 1e-12), EXPOSURE_POWER);
}

// Name of the phase from the elongation (0 new, 90 first quarter, 180 full, 270 last quarter): the four principal
// phases within ±7° (about half a day), the crescents and gibbous moons between them
export function moonPhaseName(phase) {
  const p = ((phase % 360) + 360) % 360;
  const near = (a) => Math.abs(((p - a + 540) % 360) - 180) < 7;
  if (near(0)) return 'New moon';
  if (near(90)) return 'First quarter';
  if (near(180)) return 'Full moon';
  if (near(270)) return 'Last quarter';
  return p < 90 ? 'Waxing crescent' : p < 180 ? 'Waxing gibbous' : p < 270 ? 'Waning gibbous' : 'Waning crescent';
}

// Stars of Assets/Sky/stars.bin: Float32 records (x, y, z, V magnitude, B-V), J2000 equatorial unit vectors, sorted by
// magnitude (brightest first). Bright Star Catalogue (Hoffleit & Warren 1991, public domain), magnitude <= 6
let starsPromise = null;
export function loadStars() {
  if (!starsPromise) starsPromise = fetch(new URL('./stars.bin', import.meta.url)).then(r => {
    if (!r.ok) throw new Error('stars.bin: ' + r.status);
    return r.arrayBuffer();
  }).then(buffer => new Float32Array(buffer));
  return starsPromise;
}

export { SUN_E, SUN_ANGULAR_RADIUS, MOON_ANGULAR_RADIUS };
