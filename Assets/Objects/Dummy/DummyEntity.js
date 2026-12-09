import * as THREE from 'three';
import { ObjectEntity, OBJECTS_PATH } from '/OceanTestSite/Assets/Objects/ObjectEntity.js';
import { Ragdoll, BONE_MAP, restPositionsFromBones } from '/OceanTestSite/Assets/Objects/Dummy/Ragdoll.js';

// WATER RESCUE DUMMY (Environment > Objects): a low-poly mannequin in an orange coverall (like the Ruth Lee dummies),
// RescueDummy.glb (built by buildDummy.py: 3.3k triangles, 17 bones, ~240 KB), floating as a ragdoll (Ragdoll.js).
//  - alive: life jacket on, face up, the head out of the water and tilted back, the legs down
//  - deceased: face down, limbs hanging
// The surface is sampled under each particle of the ragdoll (Eulerian probes, so that a limb on a crest is lifted and
// one in a trough sinks), and at the anchor (Lagrangian: the orbital motion of the water, which drags the body).
//
// options: {state: 'alive' | 'deceased', lifeJacket (shown), heading (rad: where the head points), lowOnly, onStatus}

export const DUMMY_HEIGHT = 1.78;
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
    this.surge = new THREE.Vector2(); this.vSurge = new THREE.Vector2();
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
      // Velocity of the water at the anchor (Lagrangian particle)
      if (this.lastAnchor && probe.resultTime > this.lastAnchor.time) {
        const span = probe.resultTime - this.lastAnchor.time;
        this.water.vx = (a.x - this.lastAnchor.x) / span;
        this.water.vz = (a.z - this.lastAnchor.z) / span;
      }
      this.lastAnchor = { x: a.x, z: a.z, time: probe.resultTime };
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
    // Held around the anchor: the Lagrangian position of the anchor plus a surge from the breakers, like the floating
    // bodies (FloatingBody.js), here as a target for the body's centre
    const target = this._t || (this._t = { x: 0, z: 0 });
    const lag = this.lastAnchor || { x: this.anchor.x, z: this.anchor.y };
    target.x = lag.x; target.z = lag.z;
    r.step(dt, this.water, target, this.breaking || 0, this.breakerSpeed || 0, ctx.seaDirection);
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

  getState() {
    if (!this.placed) return {};
    const s = this.ragdoll.getState();
    return { faceClearance: s.faceClearance, faceUp: s.faceUp, breaking: s.breaking };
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
