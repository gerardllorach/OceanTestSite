import * as THREE from 'three';

// RAGDOLL OF THE RESCUE DUMMY (DummyEntity.js): particles at the joints, joined by distance constraints (position-based
// dynamics, Verlet integration), floating on the surface sampled under each particle (WaveProbe.js, Eulerian probes).
//
// Each particle has a mass and a volume: gravity pulls it down, the water pushes it up in proportion to how much of it
// is under the surface (a sphere of its radius). Under water it is dragged towards the motion of the water. The posture
// is not animated: it comes from where the buoyancy is.
//  - alive: the life jacket (buoyant lobes on the chest and a collar behind the neck) turns the body face up and keeps
//    the head out of the water and tilted back; the legs, slightly denser than water, hang: the body lies at ~45°.
//  - deceased: no jacket. The air in the lungs keeps the back at the surface while the head and the limbs, denser than
//    water, hang down: the body floats face down.
// The torso is two rigid groups (chest and pelvis) with a flexible spine. Knees and elbows only bend one way.
//
// Cost: 25 particles, ~90 constraints, 6 iterations, two substeps per frame: a few microseconds.

const G = 9.8;
const RHO_WATER = 1025;
const MAX_STEP = 1 / 90;
const ITERATIONS = 6;

// name: [bone whose head is the particle | null, mass (kg), density (kg/m^3), radius (m)]. Masses: the mass of each
// segment on its far joint; ~78 kg in all
const PARTICLES = {
  pelvis: ['hips', 6, 1000, 0.12],
  hipL: ['thighL', 3, 1000, 0.1], hipR: ['thighR', 3, 1000, 0.1],
  spine: ['spine', 6, 980, 0.12],
  belly: [null, 3, 980, 0.08],
  chest: ['chest', 8, 950, 0.12],
  sternum: [null, 3, 950, 0.08], back: [null, 3, 950, 0.08],
  shoulderL: ['upperArmL', 2, 1000, 0.07], shoulderR: ['upperArmR', 2, 1000, 0.07],
  neck: ['neck', 1, 1050, 0.06],
  head: ['head', 5, 1070, 0.11], headTop: [null, 0.3, 1070, 0.06],
  elbowL: ['forearmL', 2, 1035, 0.05], elbowR: ['forearmR', 2, 1035, 0.05],
  wristL: ['handL', 1.3, 1035, 0.045], wristR: ['handR', 1.3, 1035, 0.045],
  handTipL: [null, 0.5, 1035, 0.04], handTipR: [null, 0.5, 1035, 0.04],
  kneeL: ['shinL', 8, 1070, 0.07], kneeR: ['shinR', 8, 1070, 0.07],
  ankleL: ['footL', 3.5, 1080, 0.06], ankleR: ['footR', 3.5, 1080, 0.06],
  toeL: [null, 1.2, 1100, 0.05], toeR: [null, 1.2, 1100, 0.05],
};
// Joints that are not the head of a bone (three.js coordinates of buildDummy.py: y up, the dummy faces +z, its left
// is +x), or offsets from a bone head
const EXTRA = {
  headTop: [0, 1.80, 0],
  handTipL: [0.735, 0.98, 0], handTipR: [-0.735, 0.98, 0],
  toeL: [0.11, 0.03, 0.17], toeR: [-0.11, 0.03, 0.17],
};
const OFFSETS = { sternum: ['chest', [0, 0.02, 0.13]], back: ['chest', [0, 0.02, -0.11]], belly: ['spine', [0, 0, 0.11]] };

// Extra buoyancy (litres of displaced water, at the particle) in each state
const STATES = {
  // Life jacket (~275 N, SOLAS): lobes on the chest, the collar behind the neck and under the back of the head
  alive: { sternum: 14, neck: 6, head: 6, chest: 2 },
  deceased: { back: 5, chest: 2 },            // Air in the lungs, towards the back
};
// Densities changed in a state
const DENSITY = {
  alive: {},
  deceased: { head: 1110, sternum: 1020, belly: 1020, elbowL: 1080, elbowR: 1080, wristL: 1080, wristR: 1080,
    handTipL: 1080, handTipR: 1080 },
};

// Bones driven by the particles: bone, head particle, tail particle, reference ('front', 'lowerFront', 'footUp')
export const BONE_MAP = [
  ['hips', 'pelvis', 'spine', 'lowerFront'],
  ['spine', 'spine', 'chest', 'midFront'],
  ['chest', 'chest', 'neck', 'front'],
  ['neck', 'neck', 'head', 'front'],
  ['head', 'head', 'headTop', 'front'],
  ['upperArmL', 'shoulderL', 'elbowL', 'front'], ['upperArmR', 'shoulderR', 'elbowR', 'front'],
  ['forearmL', 'elbowL', 'wristL', 'front'], ['forearmR', 'elbowR', 'wristR', 'front'],
  ['handL', 'wristL', 'handTipL', 'front'], ['handR', 'wristR', 'handTipR', 'front'],
  ['thighL', 'hipL', 'kneeL', 'lowerFront'], ['thighR', 'hipR', 'kneeR', 'lowerFront'],
  ['shinL', 'kneeL', 'ankleL', 'lowerFront'], ['shinR', 'kneeR', 'ankleR', 'lowerFront'],
  ['footL', 'ankleL', 'toeL', 'footUpL'], ['footR', 'ankleR', 'toeR', 'footUpR'],
];

class Ragdoll {

  names = Object.keys(PARTICLES);
  state = 'alive';
  breaking = 0;

  // restPositions: {particle: Vector3} in the dummy's rest frame (standing, three.js coordinates)
  constructor(restPositions) {
    const n = this.names.length;
    this.index = Object.fromEntries(this.names.map((name, i) => [name, i]));
    this.rest = this.names.map(name => restPositions[name].clone());
    this.pos = this.rest.map(p => p.clone());
    this.prev = this.rest.map(p => p.clone());
    this.mass = new Float64Array(n);
    this.invMass = new Float64Array(n);
    this.volume = new Float64Array(n);
    this.radius = new Float64Array(n);
    // Surface under each particle (from the probes): height, its rate, time of the sample
    this.eta = new Float64Array(n).fill(0);
    this.etaRate = new Float64Array(n).fill(0);
    this.etaTime = -1;
    this.names.forEach((name, i) => {
      this.mass[i] = PARTICLES[name][1];
      this.invMass[i] = 1 / this.mass[i];
      this.radius[i] = PARTICLES[name][3];
    });
    this.buildConstraints();
    this.setState('alive');
  }

  buildConstraints() {
    const c = this.constraints = []; // [i, j, min, max, stiffness]
    const add = (a, b, minF = 1, maxF = 1, k = 1) => {
      const i = this.index[a], j = this.index[b];
      const d = this.rest[i].distanceTo(this.rest[j]);
      c.push([i, j, d * minF, d * maxF, k]);
    };
    const rigid = group => group.forEach((a, i) => group.slice(i + 1).forEach(b => add(a, b)));
    rigid(['chest', 'neck', 'shoulderL', 'shoulderR', 'sternum', 'back']);
    rigid(['pelvis', 'hipL', 'hipR', 'spine', 'belly']);
    // Spine: bends a little, twists a little
    add('spine', 'chest');
    add('pelvis', 'chest', 0.93, 1.01, 0.6);
    add('belly', 'sternum', 0.8, 1.1, 0.6);
    add('spine', 'back', 0.9, 1.1, 0.6);
    add('spine', 'sternum', 0.9, 1.1, 0.6);
    add('hipL', 'shoulderL', 0.9, 1.04, 0.5);
    add('hipR', 'shoulderR', 0.9, 1.04, 0.5);
    // Neck and head: the head nods and turns within limits
    add('neck', 'head'); add('head', 'headTop');
    add('chest', 'head', 0.92, 1.03, 0.8);
    add('neck', 'headTop', 0.95, 1.02, 0.8);
    add('back', 'headTop', 0.85, 1.1, 1);                  // Head tilts back ~40° at most
    add('sternum', 'headTop', 0.8, 1.1, 1);                // ... and forward ~45°
    for (const s of ['L', 'R']) {
      const o = s == 'L' ? 'R' : 'L';
      // Arms
      add('shoulder' + s, 'elbow' + s); add('elbow' + s, 'wrist' + s); add('wrist' + s, 'handTip' + s);
      add('shoulder' + s, 'wrist' + s, 0.35, 1, 1);        // Elbow folds to ~150°, not further
      add('elbow' + s, 'handTip' + s, 0.9, 1, 0.5);        // Wrist nearly straight
      add('elbow' + s, 'spine', 0.55, 3, 0.5);             // Arms stay outside the body
      add('elbow' + s, 'shoulder' + o, 0.75, 3, 0.5);
      add('wrist' + s, 'belly', 0.4, 3, 0.3);
      // Legs
      add('hip' + s, 'knee' + s); add('knee' + s, 'ankle' + s); add('ankle' + s, 'toe' + s);
      add('hip' + s, 'ankle' + s, 0.55, 1, 1);             // Knee folds to ~110°
      add('knee' + s, 'toe' + s, 0.95, 1.05, 0.8);         // Foot at ~90° to the shin
      add('knee' + s, 'chest', 0.88, 1.05, 0.8);           // Hips flex ~55° at most, extend a little
      add('knee' + s, 'hip' + o, 0.85, 1.4, 0.5);          // Legs apart, within limits
      add('knee' + s, 'back', 0.8, 1.3, 0.4);              // Thigh not far behind the body
    }
    add('kneeL', 'kneeR', 0.6, 3, 0.4);
    add('ankleL', 'ankleR', 0.5, 4, 0.3);
  }

  // 'alive' (face up, life jacket) or 'deceased' (face down)
  setState(state) {
    this.state = STATES[state] ? state : 'alive';
    const extra = STATES[this.state], density = DENSITY[this.state];
    this.names.forEach((name, i) => {
      const rho = density[name] || PARTICLES[name][2];
      this.volume[i] = this.mass[i] / rho + (extra[name] || 0) / 1000;
    });
  }

  // Place the body on the surface: lying on its back (alive) or face down (deceased), centred on (cx, cz), the head
  // towards `bearing` (rad, clockwise from north)
  reset(cx, cz, bearing) {
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), this.state == 'alive' ? -Math.PI / 2 * 0.7 : Math.PI / 2);
    // Head towards the bearing: after the tilt the head points to -z (alive) or +z (deceased)
    const headDir = this.state == 'alive' ? 0 : Math.PI;
    q.premultiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), headDir - bearing));
    const centre = this.rest[this.index.spine];
    this.rest.forEach((p, i) => {
      this.pos[i].copy(p).sub(centre).applyQuaternion(q);
      this.pos[i].x += cx; this.pos[i].z += cz;
      this.prev[i].copy(this.pos[i]);
    });
  }

  // Centre of the body (between the chest and the pelvis)
  centre(out) {
    return out.copy(this.pos[this.index.chest]).add(this.pos[this.index.pelvis]).multiplyScalar(0.5);
  }

  // Surface under particle i (from a probe): its height now, at time t
  setSurface(i, eta, time) {
    if (this.etaTime >= 0 && time > this.etaTime) this.etaRate[i] = (eta - this.eta[i]) / (time - this.etaTime);
    this.eta[i] = eta;
  }
  surfaceDone(time) { this.etaTime = time; }

  // One frame. water: {vx, vz} horizontal velocity of the water (the surface particle of the anchor), target: {x, z}
  // where the body is held (anchor + surge), breaking (0..1), breakerSpeed (m/s), seaDirection (unit Vector2)
  step(dt, water, target, breaking, breakerSpeed, seaDirection) {
    dt = Math.min(Math.max(dt, 0), 0.1);
    if (dt <= 0) return;
    const steps = Math.max(1, Math.ceil(dt / MAX_STEP)), h = dt / steps;
    this.breaking = breaking > this.breaking ? breaking : this.breaking + (breaking - this.breaking) * Math.min(1, dt / 0.5);
    const n = this.names.length, pos = this.pos, prev = this.prev;
    const wCentre = 2 * Math.PI / 10; // Spring back to the target (s^-1)
    const c = this.centre(this._c || (this._c = new THREE.Vector3()));
    const pushX = this.breaking * breakerSpeed * seaDirection.x, pushZ = this.breaking * breakerSpeed * seaDirection.y;
    for (let s = 0; s < steps; s++) {
      const ax = -wCentre * wCentre * (c.x - target.x), az = -wCentre * wCentre * (c.z - target.z);
      const extrapolate = (s + 1) * h;
      for (let i = 0; i < n; i++) {
        const p = pos[i], q = prev[i];
        let vx = (p.x - q.x) / h, vy = (p.y - q.y) / h, vz = (p.z - q.z) / h;
        const eta = this.eta[i] + this.etaRate[i] * Math.min(extrapolate, 0.15);
        const r = this.radius[i];
        // Fraction under water (sphere of radius r)
        const x = THREE.MathUtils.clamp((eta - p.y) / (2 * r) + 0.5, 0, 1);
        const sub = x * x * (3 - 2 * x);
        // Gravity and buoyancy
        let ay = G * (RHO_WATER * this.volume[i] * sub - this.mass[i]) * this.invMass[i];
        ay -= 2.5 * this.breaking * sub; // The breaker pushes it down
        // Drag towards the water (strong under water, weak in the air)
        const k = 0.2 + 3.5 * sub;
        const decay = Math.exp(-k * h);
        const wx = water.vx + pushX, wz = water.vz + pushZ, wy = this.etaRate[i] * sub;
        vx = wx + (vx - wx) * decay;
        vz = wz + (vz - wz) * decay;
        vy = wy + (vy - wy) * decay;
        q.copy(p);
        p.x += (vx + ax * h * sub) * h;
        p.y += vy * h + ay * h * h;
        p.z += (vz + az * h * sub) * h;
      }
      this.solve();
    }
  }

  solve() {
    const pos = this.pos, inv = this.invMass, d = this._d || (this._d = new THREE.Vector3());
    for (let it = 0; it < ITERATIONS; it++) {
      for (const [i, j, min, max, k] of this.constraints) {
        d.subVectors(pos[j], pos[i]);
        const len = d.length();
        if (len < 1e-6) continue;
        let target = len < min ? min : len > max ? max : len;
        if (target == len) continue;
        const w = inv[i] + inv[j];
        const corr = k * (len - target) / (len * w);
        pos[i].addScaledVector(d, corr * inv[i]);
        pos[j].addScaledVector(d, -corr * inv[j]);
      }
      this.hinges();
    }
  }

  // Knees bend backwards only (the shin goes behind the thigh) and elbows forwards only
  hinges() {
    const I = this.index, pos = this.pos;
    const front = this.front(this._f || (this._f = new THREE.Vector3()));
    const m = this._m || (this._m = new THREE.Vector3());
    for (const s of ['L', 'R']) {
      for (const [a, b, c, sign] of [['hip' + s, 'knee' + s, 'ankle' + s, 1], ['shoulder' + s, 'elbow' + s, 'wrist' + s, -1]]) {
        const pa = pos[I[a]], pb = pos[I[b]], pc = pos[I[c]];
        m.addVectors(pa, pc).multiplyScalar(0.5).sub(pb).negate(); // From the middle of a-c to the joint
        const off = sign * m.dot(front);
        if (off < 0) {
          pb.addScaledVector(front, -sign * off * 0.5);
          pc.addScaledVector(front, sign * off * 0.5);
        }
      }
    }
  }

  // Unit vector out of the chest
  front(out) {
    return out.subVectors(this.pos[this.index.sternum], this.pos[this.index.back]).normalize();
  }

  // Reference vectors for the bones (BONE_MAP), from positions p (the current ones or the rest ones)
  references(p, out) {
    const I = this.index;
    const v = k => out[k] || (out[k] = new THREE.Vector3());
    v('front').subVectors(p[I.sternum], p[I.back]).normalize();
    v('lowerFront').subVectors(p[I.belly], p[I.spine]).normalize();
    v('midFront').addVectors(out.front, out.lowerFront).normalize();
    v('footUpL').subVectors(p[I.kneeL], p[I.ankleL]).normalize();
    v('footUpR').subVectors(p[I.kneeR], p[I.ankleR]).normalize();
    v('up').subVectors(p[I.neck], p[I.pelvis]).normalize();
    return out;
  }

  getState() {
    const I = this.index;
    // Face: in front of the head centre, the way the chest faces
    const front = this.front(new THREE.Vector3());
    const face = front.clone().multiplyScalar(0.1).add(this.pos[I.head]);
    return {
      faceClearance: face.y - this.eta[I.head],
      faceUp: front.y,
      breaking: this.breaking,
    };
  }
}

// Rest positions of the particles from the bones of the dummy (world positions in its rest pose)
export function restPositionsFromBones(bonesByName) {
  const out = {};
  const head = name => new THREE.Vector3().setFromMatrixPosition(bonesByName[name].matrixWorld);
  for (const [name, [bone]] of Object.entries(PARTICLES)) {
    if (bone) out[name] = head(bone);
    else if (EXTRA[name]) out[name] = new THREE.Vector3(...EXTRA[name]);
  }
  for (const [name, [bone, offset]] of Object.entries(OFFSETS)) out[name] = head(bone).add(new THREE.Vector3(...offset));
  return out;
}

export { Ragdoll };
