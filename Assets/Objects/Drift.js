import { spectralDensity, G } from '/SeaStateVirtualLab/Assets/Ocean/SeaSpectrum.js';

// DRIFT OF THE FLOATING OBJECTS (ObjectsManager.js). The waves of the simulation are linear: their particles move on
// closed orbits and carry nothing. What makes a floating object drift is, here:
//
//  - Stokes drift: the net forward motion of the water particles under the waves (second order). For a spectrum
//    S(f) in deep water (Kenyon 1969):
//        u_s(z) = (16 pi^3 / g) integral f^3 S(f) exp(8 pi^2 f^2 z / g) df        (z < 0: depth)
//    and for each discrete wave omega k a^2 exp(2 k z). It is strongest at the surface and decays with depth (the short
//    waves first): a drogue at 15 m hardly feels it. Each object feels it at an effective depth (its draft, sail, drogue).
//    Directional spreading lowers it a little (ignored); the spectrum is taken up to 1 Hz (the waves drawn stop
//    earlier, at the FFT grid, but the real drift comes mostly from the short waves).
//  - Leeway: the push of the wind on the part above the water, as a fraction of the 10 m wind, downwind (search and
//    rescue leeway tables: Allen & Plourde 1999, Breivik et al. 2011). The divergence angle of the leeway is ignored.
//  - Breakers: a crest breaking on the object throws it forward (FloatingBody.js, Ragdoll.js): kept, not undone.
//
// There is no current in the simulation (no tide, no wind-driven current) yet.

const F_MIN = 0.03, F_MAX = 1.0, NF = 160;
const FREQS = Array.from({ length: NF + 1 }, (_, i) => F_MIN * Math.pow(F_MAX / F_MIN, i / NF));

// Stokes drift profile of the current sea: a function z (m, negative down) -> {x, z} (m/s, world xz)
export function stokesDriftOf(ocean) {
  const fftSea = ocean.getFFTSea(), sea = ocean.getSea();
  const params = ocean.oceanParams;
  const spectra = []; // [{settings, dir: unit travel xz}]
  const discrete = []; // [{omega, k, a, dx, dz}]
  const u = ocean.oceanTile.material.uniforms;
  const travel = settings => {
    // Mdir: where the waves come FROM, clockwise from north; travel vector (sin(-dir), cos(-dir)) as the shader
    const dir = (settings.Mdir || 0) * Math.PI / 180;
    return { x: Math.sin(-dir), z: Math.cos(-dir) };
  };
  if (fftSea) {
    spectra.push({ settings: fftSea.settings, dir: u.u_seaDirection.value ? { x: u.u_seaDirection.value.x, z: u.u_seaDirection.value.y } : travel(fftSea.settings) });
  } else if (sea) {
    spectra.push({ settings: sea.settings, dir: travel(sea.settings) });
  }
  // Discrete waves (swell with the FFT sea; all the waves when they were set by hand)
  if (fftSea || !sea) {
    for (let i = 0; i < params.numWaves; i++) {
      const T = Math.max(params.wavePeriods[i], 0.1), omega = 2 * Math.PI / T, k = omega * omega / G;
      const dir = params.waveDirections[i] * Math.PI / 180;
      discrete.push({ omega, k, a: Math.abs(params.waveHeights[i]) / 2, dx: Math.sin(-dir), dz: Math.cos(-dir) });
    }
  }
  // Spectral weights f^3 S(f) df, once
  const weights = spectra.map(({ settings }) => FREQS.slice(0, -1).map((f, i) => {
    const f1 = FREQS[i + 1], fm = Math.sqrt(f * f1);
    return { f: fm, w: fm * fm * fm * spectralDensity(fm, settings) * (f1 - f) };
  }));
  return z => {
    const out = { x: 0, z: 0 };
    spectra.forEach(({ dir }, s) => {
      let us = 0;
      for (const { f, w } of weights[s]) us += w * Math.exp(8 * Math.PI * Math.PI * f * f * z / G);
      us *= 16 * Math.PI ** 3 / G;
      out.x += us * dir.x; out.z += us * dir.z;
    });
    for (const w of discrete) {
      const us = w.omega * w.k * w.a * w.a * Math.exp(2 * w.k * z);
      out.x += us * w.dx; out.z += us * w.dz;
    }
    return out;
  };
}

// Wind at 10 m: {speed (m/s), x, z (unit vector downwind, world xz)} from the wind of the ripples (the wind of the sea)
export function windOf(ocean) {
  const r = ocean.getRipples && ocean.getRipples();
  const speed = r ? r.windSpeed || 0 : 0;
  const to = ((r ? r.windDir || 0 : 0) + 180) * Math.PI / 180; // Comes FROM windDir: blows to windDir + 180
  return { speed, x: Math.sin(to), z: -Math.cos(to) };              // North is -z, east is +x
}

// Drift velocity (m/s, world xz) of an object: Stokes drift at its depth plus its leeway
// drift: {depth (m, positive: effective depth for the Stokes drift), leeway (fraction of U10)}
export function driftVelocity(stokes, wind, drift, out = { x: 0, z: 0 }) {
  const s = stokes ? stokes(-Math.abs(drift.depth || 0)) : { x: 0, z: 0 };
  out.x = s.x + drift.leeway * wind.speed * wind.x;
  out.z = s.z + drift.leeway * wind.speed * wind.z;
  out.stokes = Math.hypot(s.x, s.z);
  out.leeway = drift.leeway * wind.speed;
  return out;
}
