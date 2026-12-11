import * as THREE from 'three';
import { FloatingObjectEntity } from '/SeaStateVirtualLab/Assets/Objects/ObjectEntity.js';
import { SVPDrogue, DROGUE_TOP_Y } from '/SeaStateVirtualLab/Assets/Objects/BuoysAndDrifters/SVPDrogue.js';

// DRIFTERS AND FLOATS AT THE SURFACE (Environment > Objects). Small: they follow the surface closely (short natural
// periods), a breaking crest throws them forward, and they drift (Drift.js): Stokes drift at the depth of what holds
// them in the water, plus a small leeway.
//
// Sizes measured on the models (Blender, radial profile against height):
//   CODE (Davis)  1.19 m across its four floats (waterline at the floats, y 1.22): sails below the surface hold it
//                 upright (tiltFollow < 1) and damp it. Follows the top ~1 m of water; wind slip ~0.1% (Poulain et al.
//                 2009)
//   Stokes        0.49 m disc, 4 cm thick, floating flat: follows the slope of the surface and the surface Stokes drift
//   Argo          0.13 m hull, 2.4 m long, floating upright at the end of a profile with ~0.75 m out of the water
//                 (waterline 1.6): a spar, slow in heave, hardly tilts
//   SVP           0.39 m sphere (0.44 m with its rim), half submerged; tether and holey-sock drogue centred at 15 m
//                 (SVPDrogue.js): it drifts with the water at 15 m, wind slip < 0.1% (Niiler et al. 1995)
// The leeways of the Stokes disc and the Argo float are estimates (small, low profile).
//
// options: {type: one of DRIFTER_TYPES, heading (rad), drifting, lowOnly, onStatus}

export const DRIFTER_TYPES = {
  code: {
    label: 'CODE', size: 1.19, sizeLabel: 'span',
    model: 'BuoysAndDrifters/CODEDrifter/CODEDavis.glb', low: 'BuoysAndDrifters/CODEDrifter/CODEDavis_low.glb',
    waterline: 1.22,
    body: { heavePeriod: 0.8, heaveDamping: 0.45, pitchPeriod: 1.4, rollPeriod: 1.4, tiltDamping: 0.5, tiltFollow: 0.45,
      surgeTime: 1, maxSurge: 3, sink: 3, kick: 2 },
    drift: { depth: 0.5, leeway: 0.001 },
  },
  stokes: {
    label: 'Stokes', size: 0.49, sizeLabel: 'diameter',
    model: 'BuoysAndDrifters/StokesDrifter/StokesDrifter.glb', low: 'BuoysAndDrifters/StokesDrifter/StokesDrifter_low.glb',
    waterline: 0.0,
    body: { heavePeriod: 0.3, heaveDamping: 0.6, pitchPeriod: 0.35, rollPeriod: 0.35, tiltDamping: 0.6, tiltFollow: 1,
      surgeTime: 0.3, maxSurge: 4, sink: 6, kick: 4 },
    drift: { depth: 0.02, leeway: 0.003 },
  },
  argo: {
    label: 'Argo', size: 0.13, sizeLabel: 'hull diameter',
    model: 'BuoysAndDrifters/ArgoFloat/Argo.glb', low: 'BuoysAndDrifters/ArgoFloat/Argo_low.glb',
    waterline: 1.6, footprint: 0.5, // The pressure under a spar averages the short waves over ~its depth
    body: { heavePeriod: 2.2, heaveDamping: 0.3, pitchPeriod: 3.5, rollPeriod: 3.5, tiltDamping: 0.2, tiltFollow: 0.15,
      surgeTime: 0.8, maxSurge: 3, sink: 3, kick: 1 },
    drift: { depth: 0.8, leeway: 0.005 },
  },
  svp: {
    label: 'SVP', size: 0.39, sizeLabel: 'float diameter',
    model: 'BuoysAndDrifters/SVPDrifter/SVP.glb', low: 'BuoysAndDrifters/SVPDrifter/SVP_low.glb',
    waterline: 0.0, drogueBelow: -0.23, // Model y: below it, the tether and the drogue (SVPDrogue.js)
    body: { heavePeriod: 0.45, heaveDamping: 0.5, pitchPeriod: 1.0, rollPeriod: 1.0, tiltDamping: 0.5, tiltFollow: 0.55,
      surgeTime: 0.6, maxSurge: 3, sink: 4, kick: 2 },
    drift: { depth: 15, leeway: 0.0007 },
  },
};

class DrifterEntity extends FloatingObjectEntity {

  constructor(scene, options = {}) {
    const type = DRIFTER_TYPES[options.type] || DRIFTER_TYPES.svp;
    super(scene, { ...type, footprint: type.footprint || type.size }, options);
  }

  // SVP: the float is the rigid body; the tether and the drogue below it hang from it (SVPDrogue.js)
  prepareModel(gltf, level) {
    const frame = super.prepareModel(gltf, level);
    if (this.type.drogueBelow === undefined) return frame;
    const split = gltf.userData.drogueSplit || (gltf.userData.drogueSplit = splitDrogue(gltf.scene, this.type.drogueBelow));
    if (this.drogue) this.drogue.dispose();
    this.drogue = new SVPDrogue(this.scene, split.geometry.clone(), split.material);
    this.drogue.visible = false;
    return frame;
  }

  update(dt, ctx) {
    super.update(dt, ctx);
    if (!this.drogue) return;
    this.drogue.visible = this.root.visible;
    if (!this.root.visible) return;
    // Top of the tether: under the float, in its frame
    const top = (this._top || (this._top = new THREE.Vector3())).set(0, this.type.drogueBelow - this.type.waterline, 0);
    this.root.updateMatrixWorld();
    this.root.localToWorld(top);
    const w = this._w || (this._w = { drift: { x: 0, z: 0 }, orbit: { x: 0, y: 0, z: 0 }, k: 0.06 });
    if (this.body.drifting) { w.drift.x = this.drift.x; w.drift.z = this.drift.z; } else { w.drift.x = w.drift.z = 0; }
    w.orbit.x = this.body.waterVelocity.x; w.orbit.z = this.body.waterVelocity.y; w.orbit.y = this.body.vz;
    w.k = ctx.peakK || 0.06;
    this.drogue.update(dt, top, w);
  }

  resetPosition() {
    super.resetPosition();
    if (this.drogue) this.drogue.reset();
  }

  dispose() {
    super.dispose();
    if (this.drogue) this.drogue.dispose();
  }
}

// Takes the triangles of the meshes of `root` that are entirely below model height y out of them. Returns the
// drogue's triangles (below DROGUE_TOP_Y) as a geometry in the model frame, and their material; the tether's
// triangles (between the two) are dropped: SVPDrogue draws its own tether
function splitDrogue(root, y) {
  root.updateMatrixWorld(true);
  const positions = [], normals = [], uvs = [];
  let material = null;
  root.traverse(o => {
    if (!o.isMesh || !o.geometry.index) return;
    const g = o.geometry, pos = g.attributes.position, nor = g.attributes.normal, uv = g.attributes.uv, index = g.index.array;
    const m = o.matrixWorld, nm = new THREE.Matrix3().getNormalMatrix(m);
    const v = new THREE.Vector3();
    const wy = i => v.fromBufferAttribute(pos, i).applyMatrix4(m).y;
    const keep = [];
    for (let t = 0; t < index.length; t += 3) {
      const tri = [index[t], index[t + 1], index[t + 2]];
      const top = Math.max(wy(tri[0]), wy(tri[1]), wy(tri[2]));
      if (top >= y) { keep.push(...tri); continue; }
      if (top > DROGUE_TOP_Y) continue; // Tether
      material = material || o.material;
      for (const i of tri) {
        v.fromBufferAttribute(pos, i).applyMatrix4(m); positions.push(v.x, v.y, v.z);
        if (nor) { v.fromBufferAttribute(nor, i).applyMatrix3(nm).normalize(); normals.push(v.x, v.y, v.z); }
        if (uv) uvs.push(uv.getX(i), uv.getY(i));
      }
    }
    g.setIndex(keep);
    g.computeBoundingSphere();
  });
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  if (normals.length) geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  if (uvs.length) geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  return { geometry, material };
}

export { DrifterEntity };
