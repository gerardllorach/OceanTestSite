import * as THREE from 'three';
import { OBJECT_LAYER } from '/SeaStateVirtualLab/Assets/Ocean/Transmission.js';
import { underwater } from '/SeaStateVirtualLab/Assets/Ocean/Underwater.js';

// TETHER AND DROGUE OF THE SVP DRIFTER (DrifterEntity.js): a chain of bones, moved by a hanging rope.
//
// The model: float (sphere at the surface), a thin tether from y -0.25 to -11.95 m, and the holey-sock drogue (0.4 m
// across) from -11.95 to -17.6 m. The tether of the model has almost no vertices along it, so it is replaced by a tube
// that can bend; the drogue keeps the model's geometry. Both are skinned to 10 bones between 11 joints.
//
// The joints are a rope (Verlet + distance constraints, like Ragdoll.js): the top joint hangs from the float; the
// others sink slowly (tether slightly heavier than water, weight at the bottom of the drogue) and are dragged by the
// water at their depth: the drift of the object plus the orbital motion of the waves, which decays as exp(k z)
// (k of the peak wave). The tether is a rope: it can slack, not stretch. The drogue is semi-rigid (hoops).
//
// Cost: 11 particles, a few microseconds per frame.

const TOP = -0.25, DROGUE_TOP = -11.95, BOTTOM = -17.6;
const JOINTS = [];
for (let i = 0; i <= 5; i++) JOINTS.push(TOP + (DROGUE_TOP - TOP) * i / 5);
for (let i = 1; i <= 4; i++) JOINTS.push(DROGUE_TOP + (BOTTOM - DROGUE_TOP) * i / 4);
const FIRST_DROGUE = 5; // Joint at the top of the drogue
const ITERATIONS = 8;
const MAX_STEP = 1 / 60;

export const DROGUE_TOP_Y = DROGUE_TOP + 0.05; // Model triangles below this belong to the drogue

class SVPDrogue {

  // drogueGeometry: the drogue's triangles in the model frame (y up, waterline 0); material: the model's
  constructor(scene, drogueGeometry, material) {
    this.scene = scene;
    this.group = new THREE.Group();
    this.group.name = 'SVPDrogue';
    scene.add(this.group);
    // Bones: flat (each placed in the world by the rope), rest at (0, y_i, 0) pointing down
    this.bones = JOINTS.slice(0, -1).map((y, i) => {
      const b = new THREE.Bone();
      b.name = 'drogue' + i;
      b.position.set(0, y, 0);
      this.group.add(b);
      return b;
    });
    this.group.updateMatrixWorld(true);
    this.skeleton = new THREE.Skeleton(this.bones);

    const tether = new THREE.CylinderGeometry(0.008, 0.008, TOP - DROGUE_TOP, 6, 40, true);
    tether.translate(0, (TOP + DROGUE_TOP) / 2, 0);
    const tetherMaterial = new THREE.MeshStandardMaterial({ color: 0x222222, roughness: 0.6 });
    this.meshes = [this.skin(tether, tetherMaterial), this.skin(drogueGeometry, material)];

    // Rope
    this.rest = JOINTS.map(y => new THREE.Vector3(0, y, 0));
    this.lengths = JOINTS.slice(1).map((y, i) => JOINTS[i] - y);
    this.pos = this.rest.map(p => p.clone());
    this.prev = this.rest.map(p => p.clone());
    // Net downward acceleration in water (m/s^2) and drag rate towards the water (1/s)
    this.sink = JOINTS.map((y, i) => i == JOINTS.length - 1 ? 1.5 : (i >= FIRST_DROGUE ? 0.3 : 0.15));
    this.drag = JOINTS.map((y, i) => i >= FIRST_DROGUE ? 3 : 1.2);
    this.placed = false;
  }

  // Skin weights along y: each vertex between joints i and i+1 on bone i, blended with the neighbour bone towards the
  // joints (half and half at the joint)
  skin(geometry, material) {
    const pos = geometry.attributes.position, n = pos.count;
    const index = new Uint16Array(n * 4), weight = new Float32Array(n * 4);
    const last = this.bones.length - 1;
    for (let v = 0; v < n; v++) {
      const y = pos.getY(v);
      let i = 0;
      while (i < last && y < JOINTS[i + 1]) i++;
      const t = THREE.MathUtils.clamp((JOINTS[i] - y) / (JOINTS[i] - JOINTS[i + 1]), 0, 1);
      let other = i, w = 1;
      if (t > 0.5 && i < last) { other = i + 1; w = 1.5 - t; }
      else if (t < 0.5 && i > 0) { other = i - 1; w = 0.5 + t; }
      index.set([i, other, 0, 0], v * 4);
      weight.set([w, 1 - w, 0, 0], v * 4);
    }
    geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(index, 4));
    geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(weight, 4));
    const mesh = new THREE.SkinnedMesh(geometry, material);
    mesh.frustumCulled = false;
    mesh.bind(this.skeleton, new THREE.Matrix4());
    mesh.layers.enable(OBJECT_LAYER); // Seen through the water
    underwater.patch(material); // Seen from under the water
    this.group.add(mesh);
    return mesh;
  }

  // Each frame. top: world position of the bottom of the float (where the tether starts); water: {drift: {x, z},
  // orbit: {x, y, z} (velocity of the surface water, m/s), k (rad/m, peak wavenumber)}
  update(dt, top, water) {
    const n = this.pos.length;
    if (!this.placed) {
      // Hanging straight down from the float
      this.pos.forEach((p, i) => { p.set(top.x, top.y + JOINTS[i] - TOP, top.z); this.prev[i].copy(p); });
      this.placed = true;
    }
    dt = Math.min(Math.max(dt, 0), 0.1);
    const steps = Math.max(1, Math.ceil(dt / MAX_STEP)), h = dt / steps;
    for (let s = 0; s < steps; s++) {
      this.pos[0].copy(top); this.prev[0].copy(top);
      for (let i = 1; i < n; i++) {
        const p = this.pos[i], q = this.prev[i];
        const decay = Math.exp(Math.min(p.y, 0) * water.k);
        const wx = water.drift.x + water.orbit.x * decay, wy = water.orbit.y * decay, wz = water.drift.z + water.orbit.z * decay;
        const keep = Math.exp(-this.drag[i] * h);
        const vx = wx + ((p.x - q.x) / h - wx) * keep;
        const vy = wy + ((p.y - q.y) / h - wy) * keep;
        const vz = wz + ((p.z - q.z) / h - wz) * keep;
        q.copy(p);
        p.x += vx * h; p.y += (vy - this.sink[i] * h) * h; p.z += vz * h;
      }
      this.solve();
    }
    this.pose();
  }

  solve() {
    const d = this._d || (this._d = new THREE.Vector3());
    for (let it = 0; it < ITERATIONS; it++) {
      for (let i = 0; i < this.lengths.length; i++) {
        const a = this.pos[i], b = this.pos[i + 1];
        d.subVectors(b, a);
        const len = d.length(), rest = this.lengths[i];
        const rigid = i >= FIRST_DROGUE;
        const target = len > rest ? rest : (rigid && len < 0.95 * rest ? 0.95 * rest : len);
        if (target == len || len < 1e-6) continue;
        const corr = (len - target) / len;
        if (i == 0) b.addScaledVector(d, -corr); // The top joint hangs from the float
        else { a.addScaledVector(d, 0.5 * corr); b.addScaledVector(d, -0.5 * corr); }
      }
      // The drogue does not fold: joints i and i+2 at least 90% of their rest distance
      for (let i = FIRST_DROGUE; i + 2 < this.pos.length; i++) {
        const a = this.pos[i], b = this.pos[i + 2], rest = 0.9 * (this.lengths[i] + this.lengths[i + 1]);
        d.subVectors(b, a);
        const len = d.length();
        if (len >= rest || len < 1e-6) continue;
        const corr = (len - rest) / len;
        a.addScaledVector(d, 0.5 * corr); b.addScaledVector(d, -0.5 * corr);
      }
    }
  }

  // Bones from the rope: at joint i, pointing to joint i+1
  pose() {
    const down = this._down || (this._down = new THREE.Vector3(0, -1, 0)), d = this._dir || (this._dir = new THREE.Vector3());
    this.bones.forEach((b, i) => {
      b.position.copy(this.pos[i]);
      d.subVectors(this.pos[i + 1], this.pos[i]);
      if (d.lengthSq() > 1e-8) b.quaternion.setFromUnitVectors(down, d.normalize());
    });
    this.group.updateMatrixWorld(true);
  }

  // Back under the float at the next update
  reset() {
    this.placed = false;
  }

  set visible(v) { this.group.visible = v; }

  dispose() {
    this.scene.remove(this.group);
    this.meshes[0].geometry.dispose();
    this.meshes[0].material.dispose();
  }
}

export { SVPDrogue };
