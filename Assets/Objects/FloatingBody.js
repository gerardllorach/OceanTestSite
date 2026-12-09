import * as THREE from 'three';

// RIGID FLOATING BODY (buoys, drifters, vessel): a few numbers per object, on the CPU, every frame.
//
// The forcing is the sea surface under the hull (WaveProbe.js), averaged over the hull: a body does not feel the
// waves shorter than itself. The response is that of a body with a restoring force and damping, a linear oscillator
// per degree of freedom, each with its own natural period (the period at which it bobs or rocks in calm water):
//
//   heave   z'' = w^2 (eta - z) + 2 zeta w (eta' - z') - sink * breaking
//   tilt    a'' = w^2 (follow * a_surface - a) - 2 zeta w a' + kick * breaking      (pitch and roll, small angles)
//
// eta: mean height of the surface at the probes; a_surface: its slope (normal) along the bow and along the side.
// A body much smaller than the waves (w large) follows the surface; a large one (w small) lags and filters it.
// `follow` < 1 for bodies that stay upright (a spar, a drifter held by its drogue).
//
// Horizontally the body follows the surface particle of its anchor (Lagrangian): the orbital motion of the waves
// (Gerstner / Tessendorf), around the anchor. A breaking crest pushes it forward (towards the speed of the breaker)
// and down.
//  - moored (drifting false): a slow spring (the mooring) brings it back to its anchor.
//  - drifting: the anchor itself moves, with the drift velocity (Stokes drift and leeway, Drift.js) and the push of
//    the breakers, which the water slows down (drag) but does not undo.
//
// Probes: body-frame offsets [side (+x, starboard), forward (+z, bow)] in metres. One probe: the slope is the normal of
// the surface averaged over the footprint. Several: the plane through the surface points (vessel: bow, stern, sides).

const G = 9.8;
const MAX_STEP = 1 / 120;  // Substeps (s): stable for natural periods down to ~0.1 s
const MAX_EXTRAPOLATION = 0.15; // s: the readback is a frame or two late

export const DEFAULT_BODY = {
  footprint: 1,         // m: width of the hull (filter of the surface)
  probes: [[0, 0]],
  heavePeriod: 1.5,     // s
  heaveDamping: 0.3,    // fraction of critical damping
  pitchPeriod: 2,       // s (rotation about the side axis: bow up / down)
  rollPeriod: 2,        // s
  tiltDamping: 0.25,
  tiltFollow: 1,        // how far the body tilts with the surface (0: stays upright)
  surgeTime: 1,         // s: response of the body to the push of a breaker (small: light body)
  returnPeriod: 15,     // s: spring back to the anchor
  maxSurge: 3,          // m: furthest from the anchor
  sink: 3,              // m/s^2 down while a crest breaks on it
  kick: 2,              // rad/s^2: the breaker tilts it forward
};

class FloatingBody {

  heading = 0;                 // rad: bearing of the bow, clockwise from north (north: -z, east: +x)
  anchor = new THREE.Vector2(); // Rest position (x, z) of the surface particle the body follows

  // Output: pose of the waterline frame (the model is placed with its waterline at y = 0 of this frame)
  position = new THREE.Vector3();
  quaternion = new THREE.Quaternion();

  // State
  initialised = false;
  z = 0; vz = 0;               // Heave
  pitch = 0; vPitch = 0;       // Horizontal component of the body's up vector along the bow
  roll = 0; vRoll = 0;         // ... along the starboard side
  surge = new THREE.Vector2(); vSurge = new THREE.Vector2();
  breaking = 0;                // Smoothed breaking on the body (0..1)

  drifting = false;
  driftVelocity = new THREE.Vector2(); // m/s, world xz (set each frame by the object, Drift.js)
  waterVelocity = new THREE.Vector2(); // Orbital velocity of the surface particle at the anchor (m/s)

  // Surface samples (two, for the rate and the extrapolation): [time, eta, Dx, Dz, nPitch, nRoll, breaking, speed]
  // (Dx, Dz: horizontal displacement of the surface particle from its rest position)
  samples = [null, null];
  probeIndex = [];

  constructor(spec = {}) {
    this.spec = { ...DEFAULT_BODY, ...spec };
  }

  setSpec(partial) {
    Object.assign(this.spec, partial);
  }

  // Axes of the body for its heading: forward (bow) and starboard in world xz
  axes() {
    const b = this.heading;
    // Bow bearing b: world direction (sin b, -cos b); starboard: 90 degrees clockwise
    return { fx: Math.sin(b), fz: -Math.cos(b), sx: Math.cos(b), sz: Math.sin(b) };
  }

  // Ask the probe for the surface under the hull (each frame, before WaveProbe.run)
  requestProbes(probe) {
    const { fx, fz, sx, sz } = this.axes();
    this.probeIndex.length = 0;
    for (const [side, forward] of this.spec.probes) {
      const x = this.anchor.x + side * sx + forward * fx, z = this.anchor.y + side * sz + forward * fz;
      this.probeIndex.push(probe.add(x, z, this.spec.footprint, false));
    }
  }

  // New surface from the probe (if any)
  receive(probe, lambda0 = 4) {
    if (this.lastVersion === probe.resultVersion) return;
    this.lastVersion = probe.resultVersion;
    const r = {}, n = this.probeIndex.length;
    if (!n || this.probeIndex.some(i => i < 0 || i >= probe.resultCount)) return;
    const { fx, fz, sx, sz } = this.axes();
    let eta = 0, x = 0, z = 0, nx = 0, nz = 0, breaking = 0, scale = 0;
    const pts = [];
    for (let k = 0; k < n; k++) {
      probe.get(this.probeIndex[k], r);
      const [side, forward] = this.spec.probes[k];
      eta += r.y; x += r.x - r.restX; z += r.z - r.restZ;
      nx += r.nx; nz += r.nz;
      if (r.breaking > breaking) { breaking = r.breaking; scale = r.scale; }
      pts.push([r.x, r.y, r.z]);
    }
    eta /= n; x /= n; z /= n; nx /= n; nz /= n;
    // Several probes: slope of the plane through the surface points (least squares)
    if (n >= 3) {
      const fit = planeSlope(pts);
      if (fit) { nx = -fit[0]; nz = -fit[1]; } // normal ~ (-dh/dx, 1, -dh/dz)
    }
    // Slope along the bow and along the starboard side
    const nPitch = nx * fx + nz * fz, nRoll = nx * sx + nz * sz;
    // Speed of the breaker: phase speed of its wavelength (breakers of scale s: lambda0 * 2^(3 s), Foam.js)
    const lambda = lambda0 * Math.pow(2, 3 * scale);
    const speed = Math.sqrt(G * lambda / (2 * Math.PI));
    this.samples[0] = this.samples[1];
    this.samples[1] = [probe.resultTime, eta, x, z, nPitch, nRoll, breaking, speed];
    if (!this.initialised) {
      this.z = eta; this.pitch = nPitch * this.spec.tiltFollow; this.roll = nRoll * this.spec.tiltFollow;
      this.initialised = true;
    }
  }

  // Surface at `time` (linear extrapolation of the last two samples) and its vertical speed
  surfaceAt(time, out) {
    const s1 = this.samples[1], s0 = this.samples[0];
    for (let i = 0; i < 8; i++) out[i] = s1[i];
    out[8] = 0; out[9] = 0; out[10] = 0; // eta', x', z'
    if (s0 && s1[0] > s0[0]) {
      const span = s1[0] - s0[0];
      const t = Math.min(Math.max(time - s1[0], 0), MAX_EXTRAPOLATION);
      for (const i of [1, 2, 3, 4, 5]) {
        const rate = (s1[i] - s0[i]) / span;
        out[i] = s1[i] + rate * t;
        if (i <= 3) out[7 + i] = rate;
      }
    }
    return out;
  }

  // dt: seconds of sea time; time: sea time now; seaDirection: travel direction of the sea (unit xz)
  step(dt, time, seaDirection) {
    if (!this.samples[1]) return false;
    dt = Math.min(Math.max(dt, 0), 0.25);
    const s = this.spec, sf = this.sf || (this.sf = new Float64Array(11));
    const wh = 2 * Math.PI / s.heavePeriod, wp = 2 * Math.PI / s.pitchPeriod, wr = 2 * Math.PI / s.rollPeriod;
    const wReturn = 2 * Math.PI / s.returnPeriod;
    const { fx, fz, sx, sz } = this.axes();
    const dirPitch = seaDirection.x * fx + seaDirection.y * fz, dirRoll = seaDirection.x * sx + seaDirection.y * sz;
    const steps = Math.max(1, Math.ceil(dt / MAX_STEP)), h = dt / steps;
    for (let k = 0; k < steps; k++) {
      const t = time - dt + (k + 1) * h;
      this.surfaceAt(t, sf);
      const eta = sf[1], etaRate = sf[8];
      // Breaking: rises at once, fades in ~0.5 s
      const b = sf[6];
      this.breaking = b > this.breaking ? b : this.breaking + (b - this.breaking) * Math.min(1, h / 0.5);
      const brk = this.breaking;
      // Heave
      const az = wh * wh * (eta - this.z) + 2 * s.heaveDamping * wh * (etaRate - this.vz) - s.sink * brk;
      this.vz += az * h; this.z += this.vz * h;
      // Pitch and roll
      const ap = wp * wp * (s.tiltFollow * sf[4] - this.pitch) - 2 * s.tiltDamping * wp * this.vPitch + s.kick * brk * dirPitch;
      const ar = wr * wr * (s.tiltFollow * sf[5] - this.roll) - 2 * s.tiltDamping * wr * this.vRoll + s.kick * brk * dirRoll;
      this.vPitch += ap * h; this.pitch += this.vPitch * h;
      this.vRoll += ar * h; this.roll += this.vRoll * h;
      this.pitch = THREE.MathUtils.clamp(this.pitch, -0.8, 0.8);
      this.roll = THREE.MathUtils.clamp(this.roll, -0.8, 0.8);
      // Surge: dragged towards the speed of the breaker while it breaks. Moored: then back to the anchor. Drifting:
      // the water slows it down (~3 surge times) and the anchor keeps the distance
      const target = brk * sf[7];
      const drag = brk / s.surgeTime;
      for (const [c, d] of [['x', seaDirection.x], ['y', seaDirection.y]]) {
        let a = drag * (target * d - this.vSurge[c]);
        if (this.drifting) a -= this.vSurge[c] / (3 * s.surgeTime);
        else a -= wReturn * wReturn * this.surge[c] + 2 * 0.8 * wReturn * this.vSurge[c];
        this.vSurge[c] += a * h;
        if (this.drifting) this.anchor[c] += (this.driftVelocity[c] + this.vSurge[c]) * h;
        else this.surge[c] += this.vSurge[c] * h;
      }
      const len = this.surge.length();
      if (len > s.maxSurge) { this.surge.multiplyScalar(s.maxSurge / len); this.vSurge.multiplyScalar(0.5); }
    }
    // Pose: waterline frame at the surface particle (its rest position, the anchor, plus its displacement) plus the
    // surge, tilted, turned to its heading
    this.waterVelocity.set(sf[9], sf[10]);
    this.position.set(this.anchor.x + sf[2] + this.surge.x, this.z, this.anchor.y + sf[3] + this.surge.y);
    const up = this._up || (this._up = new THREE.Vector3());
    up.set(this.pitch * fx + this.roll * sx, 1, this.pitch * fz + this.roll * sz).normalize();
    const yaw = this._yaw || (this._yaw = new THREE.Quaternion());
    yaw.setFromAxisAngle(Y_AXIS, Math.PI - this.heading); // Model bow along +z
    this.quaternion.setFromUnitVectors(Y_AXIS, up).multiply(yaw);
    return true;
  }

  // Back to (x, z), at rest
  resetPosition(x = 0, z = 0) {
    this.anchor.set(x, z);
    this.surge.set(0, 0); this.vSurge.set(0, 0);
  }

  // Where the body is, without the orbital motion of the waves (for a camera that follows it)
  centre(out) {
    return out.set(this.anchor.x + this.surge.x, this.anchor.y + this.surge.y);
  }

  // For the panel
  getState() {
    return {
      heave: this.z, pitch: Math.atan(this.pitch) * 180 / Math.PI, roll: Math.atan(this.roll) * 180 / Math.PI,
      breaking: this.breaking, surge: this.drifting ? 0 : this.surge.length(),
      x: this.anchor.x + this.surge.x, z: this.anchor.y + this.surge.y,
    };
  }
}

const Y_AXIS = new THREE.Vector3(0, 1, 0);

// Least-squares plane h = a + b x + c z through points [x, h, z]: returns [b, c] (slopes), or null
function planeSlope(pts) {
  const n = pts.length;
  let mx = 0, mz = 0, mh = 0;
  for (const p of pts) { mx += p[0]; mh += p[1]; mz += p[2]; }
  mx /= n; mz /= n; mh /= n;
  let sxx = 0, szz = 0, sxz = 0, sxh = 0, szh = 0;
  for (const p of pts) {
    const dx = p[0] - mx, dz = p[2] - mz, dh = p[1] - mh;
    sxx += dx * dx; szz += dz * dz; sxz += dx * dz; sxh += dx * dh; szh += dz * dh;
  }
  const det = sxx * szz - sxz * sxz;
  if (Math.abs(det) < 1e-9) return null;
  return [(sxh * szz - szh * sxz) / det, (szh * sxx - sxh * sxz) / det];
}

export { FloatingBody };
