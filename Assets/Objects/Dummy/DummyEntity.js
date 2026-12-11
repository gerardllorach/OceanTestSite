import * as THREE from 'three';
import { ObjectEntity, OBJECTS_PATH } from '/SeaStateVirtualLab/Assets/Objects/ObjectEntity.js';
import { Ragdoll, BONE_MAP, restPositionsFromBones } from '/SeaStateVirtualLab/Assets/Objects/Dummy/Ragdoll.js';
import { driftVelocity } from '/SeaStateVirtualLab/Assets/Objects/Drift.js';

// WATER RESCUE DUMMY (Environment > Objects): a low-poly mannequin in an orange coverall (like the Ruth Lee dummies),
// RescueDummy.glb (built by buildDummy.py: 3.3k triangles, 17 bones, ~240 KB), floating as a ragdoll (Ragdoll.js).
//  - alive: life jacket on, face up, the head out of the water and tilted back, the legs down
//  - deceased: face down, limbs hanging
// The surface is sampled under each particle of the ragdoll (Eulerian probes, so that a limb on a crest is lifted and
// one in a trough sinks), and at the anchor (Lagrangian: the orbital motion of the water, which drags the body).
//
// It drifts (Drift.js): Stokes drift near the surface and a leeway of ~1% of the 10 m wind (person in water,
// Allen & Plourde 1999), and the breakers throw it forward.
//
// options: {state: 'alive' | 'deceased', lifeJacket (shown), heading (rad: where the head points), drifting, lowOnly,
//   onStatus}

export const DUMMY_HEIGHT = 1.78;
// Effective depth (m) for the Stokes drift and leeway (fraction of U10) of each state
const DRIFT = { alive: { depth: 0.3, leeway: 0.011 }, deceased: { depth: 0.2, leeway: 0.010 } };
const PROBE_FOOTPRINT = 0.3;

class DummyEntity extends ObjectEntity {

  constructor(scene, options = {}) {
    super(scene, options);
    this.state = options.state == 'deceased' ? 'deceased' : 'alive';
    this.anchor = new THREE.Vector2();
    this.anchorProbe = -1;
    this.particleProbes = [];
    this.water = { vx: 0, vz: 0 };
    this.lastAnchor = null;
    this.vSurge = new THREE.Vector2();
    this.drifting = options.drifting !== false;
    this.drift = { x: 0, z: 0 };
    this.D = { x: 0, z: 0 }; // Displacement of the anchor's surface particle
    this.loadModels(null, OBJECTS_PATH + 'Dummy/RescueDummy.glb', gltf => this.prepareModel(gltf));
  }

  prepareModel(gltf) {
    const model = gltf.scene;
    model.position.set(0, 0, 0);
    model.quaternion.identity();
    model.updateMatrixWorld(true);
    // Bones by name (GLTFLoader drops the '.' of 'upperArm.L')
    const bones = {};
    model.traverse(o => {
      if (o.isBone) bones[o.name] = o;
      if (o.isSkinnedMesh) o.frustumCulled = false; // Its bounds are those of the rest pose
      if (o.name == 'LifeJacket') this.jacket = o;
    });
    this.bones = bones;
    // Rest pose: the bind pose of the model. Keep the rest world rotations of the bones to drive them from the
    // particles (see poseBones)
    if (!gltf.userData.rest) {
      gltf.userData.rest = {
        particles: restPositionsFromBones(bones),
        bones: Object.fromEntries(Object.entries(bones).map(([n, b]) => [n, {
          quaternion: b.quaternion.clone(), position: b.position.clone(), world: b.getWorldQuaternion(new THREE.Quaternion()),
        }])),
      };
    }
    const rest = gltf.userData.rest;
    // Restore the rest pose (the cached model may have been posed by a previous dummy)
    for (const [n, b] of Object.entries(bones)) { b.quaternion.copy(rest.bones[n].quaternion); b.position.copy(rest.bones[n].position); }
    this.ragdoll = new Ragdoll(rest.particles);
    this.ragdoll.setState(this.state);
    this.ragdoll.reset(this.anchor.x, this.anchor.y, this.options.heading || 0);
    this.prepareBoneMap(rest);
    this.setLifeJacket(this.options.lifeJacket ?? this.state == 'alive');
    this.placed = false;
    this.root.visible = false;
    return model;
  }

  // For each driven bone: the rotation from the frame of its particles (direction head -> tail, and a reference
  // across it) to the bone's world rotation, in the rest pose. Then each frame: world rotation = frame now x that
  prepareBoneMap(rest) {
    const r = this.ragdoll, I = r.index, P = r.rest;
    const refs = r.references(P, {});
    this.boneMap = [];
    for (const [name, head, tail, ref] of BONE_MAP) {
      const bone = this.bones[name];
      if (!bone) continue;
      const frame = particleFrame(P[I[head]], P[I[tail]], refs[ref], refs.up, new THREE.Quaternion());
      const offset = frame.invert().multiply(rest.bones[name].world); // frame^-1 x rest world
      this.boneMap.push({ bone, head: I[head], tail: I[tail], ref, offset, world: new THREE.Quaternion() });
    }
    this.byBone = new Map(this.boneMap.map(b => [b.bone, b]));
  }

  setLifeJacket(on) {
    this.options.lifeJacket = on;
    if (this.jacket) this.jacket.visible = !!on;
  }

  setHeading(heading) {
    super.setHeading(heading);
    if (this.ragdoll) { this.ragdoll.reset(this.anchor.x, this.anchor.y, heading); this.placed = false; }
  }

  requestProbes(probe) {
    this.anchorProbe = probe.add(this.anchor.x, this.anchor.y, 1.0, false);
    this.particleProbes.length = 0;
    if (!this.ragdoll) return;
    for (const p of this.ragdoll.pos) this.particleProbes.push(probe.add(p.x, p.z, PROBE_FOOTPRINT, true));
  }

  update(dt, ctx) {
    const r = this.ragdoll;
    if (!r) return;
    const probe = ctx.probe;
    if (ctx.fresh && this.lastVersion !== probe.resultVersion && this.anchorProbe >= 0 && this.anchorProbe < probe.resultCount) {
      this.lastVersion = probe.resultVersion;
      const a = probe.get(this.anchorProbe, this._a || (this._a = {}));
      // Orbital velocity of the water at the anchor (its Lagrangian particle: displacement from its rest position)
      const Dx = a.x - a.restX, Dz = a.z - a.restZ;
      if (this.lastAnchor && probe.resultTime > this.lastAnchor.time) {
        const span = probe.resultTime - this.lastAnchor.time;
        this.orbit = { vx: (Dx - this.lastAnchor.x) / span, vz: (Dz - this.lastAnchor.z) / span };
      }
      this.lastAnchor = { x: Dx, z: Dz, time: probe.resultTime };
      this.D.x = Dx; this.D.z = Dz;
      this.breaking = a.breaking;
      this.breakerSpeed = Math.sqrt(9.8 * ctx.lambda0 * Math.pow(2, 3 * a.scale) / (2 * Math.PI));
      const s = this._s || (this._s = {});
      let maxBreaking = a.breaking;
      this.particleProbes.forEach((index, i) => {
        if (index < 0 || index >= probe.resultCount) return;
        probe.get(index, s);
        r.setSurface(i, s.y, probe.resultTime);
        maxBreaking = Math.max(maxBreaking, s.breaking);
      });
      r.surfaceDone(probe.resultTime);
      this.breaking = maxBreaking;
      if (!this.placed) {
        // Drop it onto the surface where it is
        const lift = r.eta[r.index.spine] - r.pos[r.index.spine].y;
        r.pos.forEach((p, i) => { p.y += lift; r.prev[i].y += lift; });
        this.placed = true;
      }
    }
    if (!this.placed) return;
    // Drift: the anchor moves with the Stokes drift and the leeway, and with the push of the breakers (slowed down by
    // the water, not undone). Not drifting: the body is held around its anchor
    const step = Math.min(Math.max(dt, 0), 0.1);
    if (this.drifting && ctx.stokes) driftVelocity(ctx.stokes, ctx.wind, DRIFT[this.state], this.drift);
    else { this.drift.x = this.drift.z = 0; }
    const brk = this.breaking || 0, push = brk * (this.breakerSpeed || 0);
    for (const [c, d, w] of [['x', ctx.seaDirection.x, 'x'], ['y', ctx.seaDirection.y, 'z']]) {
      this.vSurge[c] += (brk / 0.8 * (push * d - this.vSurge[c]) - this.vSurge[c] / 2.5) * step;
      if (this.drifting) this.anchor[c] += (this.drift[w] + this.vSurge[c]) * step;
    }
    // The body's centre is held at the anchor's surface particle; the water moves with its orbit and the drift
    const target = this._t || (this._t = { x: 0, z: 0 });
    target.x = this.anchor.x + this.D.x; target.z = this.anchor.y + this.D.z;
    const orbit = this.orbit || { vx: 0, vz: 0 };
    this.water.vx = orbit.vx + this.drift.x + (this.drifting ? this.vSurge.x : 0);
    this.water.vz = orbit.vz + this.drift.z + (this.drifting ? this.vSurge.y : 0);
    r.step(dt, this.water, target, brk, this.breakerSpeed || 0, ctx.seaDirection);
    this.poseBones();
    this.root.visible = true;
  }

  // Bones from the particles: world rotation = frame of the particles x rest offset; the hips at the pelvis
  poseBones() {
    const r = this.ragdoll, P = r.pos;
    const refs = r.references(P, this._refs || (this._refs = {}));
    const parentWorld = this._pw || (this._pw = new THREE.Quaternion());
    const m = this._m || (this._m = new THREE.Matrix4());
    for (const b of this.boneMap) {
      particleFrame(P[b.head], P[b.tail], refs[b.ref], refs.up, b.world).multiply(b.offset);
      const parent = b.bone.parent;
      const pb = this.byBone.get(parent);
      if (pb) parentWorld.copy(pb.world);
      else parent.getWorldQuaternion(parentWorld);
      b.bone.quaternion.copy(parentWorld.invert().multiply(b.world));
      if (!pb) {
        // Root bone: its head at the pelvis particle (in the space of its parent)
        parent.updateWorldMatrix(true, false);
        b.bone.position.copy(P[b.head]).applyMatrix4(m.copy(parent.matrixWorld).invert());
      }
    }
    this.root.updateMatrixWorld(true);
  }

  canDrift() { return true; }
  setDrifting(drifting) { this.drifting = drifting; }
  resetPosition() {
    this.anchor.set(0, 0);
    this.vSurge.set(0, 0);
    if (this.ragdoll) { this.ragdoll.reset(0, 0, this.options.heading || 0); this.placed = false; }
  }
  followPoint(out) {
    if (!this.placed) return null;
    return out.set(this.anchor.x, 0, this.anchor.y);
  }

  getState() {
    if (!this.placed) return {};
    const s = this.ragdoll.getState();
    const st = { faceClearance: s.faceClearance, faceUp: s.faceUp, breaking: s.breaking, x: this.anchor.x, z: this.anchor.y };
    if (this.drifting) Object.assign(st, { drift: Math.hypot(this.drift.x, this.drift.z), stokes: this.drift.stokes,
      leeway: this.drift.leeway, driftDir: Math.atan2(this.drift.x, -this.drift.z) * 180 / Math.PI });
    return st;
  }
}

// Rotation of the frame (x, y = head -> tail, z = reference made perpendicular)
const _x = new THREE.Vector3(), _y = new THREE.Vector3(), _z = new THREE.Vector3(), _basis = new THREE.Matrix4();
function particleFrame(head, tail, ref, fallback, out) {
  _y.subVectors(tail, head).normalize();
  _z.copy(ref).addScaledVector(_y, -ref.dot(_y));
  if (_z.lengthSq() < 0.02) _z.copy(fallback).addScaledVector(_y, -fallback.dot(_y));
  _z.normalize();
  _x.crossVectors(_y, _z);
  _basis.makeBasis(_x, _y, _z);
  return out.setFromRotationMatrix(_basis);
}

export { DummyEntity };
