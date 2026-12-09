import * as THREE from 'three';
import { FloatingObjectEntity } from '/OceanTestSite/Assets/Objects/ObjectEntity.js';

// DRIFTERS AND FLOATS AT THE SURFACE (Environment > Objects). Small: they follow the surface closely (short natural
// periods), and a breaking crest throws them forward. They stay around their anchor point (no drift yet).
//
// Sizes measured on the models (Blender, radial profile against height):
//   CODE (Davis)  1.19 m across its four floats (waterline at the floats, y 1.22): sails below the surface hold it
//                 upright (tiltFollow < 1) and damp it
//   Stokes        0.49 m disc, 4 cm thick, floating flat: follows the slope of the surface
//   Argo          0.13 m hull, 2.4 m long, floating upright at the end of a profile with ~0.75 m out of the water
//                 (waterline 1.6): a spar, slow in heave, hardly tilts
//   SVP           0.39 m sphere (0.44 m with its rim), half submerged; the 15 m tether and holey-sock drogue hang
//                 below it, fixed (not animated): only the float moves
//
// options: {type: one of DRIFTER_TYPES, heading (rad), lowOnly, onStatus}

export const DRIFTER_TYPES = {
  code: {
    label: 'CODE', size: 1.19, sizeLabel: 'span',
    model: 'BuoysAndDrifters/CODEDrifter/CODEDavis.glb', low: 'BuoysAndDrifters/CODEDrifter/CODEDavis_low.glb',
    waterline: 1.22,
    body: { heavePeriod: 0.8, heaveDamping: 0.45, pitchPeriod: 1.4, rollPeriod: 1.4, tiltDamping: 0.5, tiltFollow: 0.45,
      surgeTime: 1, maxSurge: 3, sink: 3, kick: 2 },
  },
  stokes: {
    label: 'Stokes', size: 0.49, sizeLabel: 'diameter',
    model: 'BuoysAndDrifters/StokesDrifter/StokesDrifter.glb', low: 'BuoysAndDrifters/StokesDrifter/StokesDrifter_low.glb',
    waterline: 0.0,
    body: { heavePeriod: 0.3, heaveDamping: 0.6, pitchPeriod: 0.35, rollPeriod: 0.35, tiltDamping: 0.6, tiltFollow: 1,
      surgeTime: 0.3, maxSurge: 4, sink: 6, kick: 4 },
  },
  argo: {
    label: 'Argo', size: 0.13, sizeLabel: 'hull diameter',
    model: 'BuoysAndDrifters/ArgoFloat/Argo.glb', low: 'BuoysAndDrifters/ArgoFloat/Argo_low.glb',
    waterline: 1.6, footprint: 0.5, // The pressure under a spar averages the short waves over ~its depth
    body: { heavePeriod: 2.2, heaveDamping: 0.3, pitchPeriod: 3.5, rollPeriod: 3.5, tiltDamping: 0.2, tiltFollow: 0.15,
      surgeTime: 0.8, maxSurge: 3, sink: 3, kick: 1 },
  },
  svp: {
    label: 'SVP', size: 0.39, sizeLabel: 'float diameter',
    model: 'BuoysAndDrifters/SVPDrifter/SVP.glb', low: 'BuoysAndDrifters/SVPDrifter/SVP_low.glb',
    waterline: 0.0, drogueBelow: -0.23, // Model y: the tether and the drogue
    body: { heavePeriod: 0.45, heaveDamping: 0.5, pitchPeriod: 1.0, rollPeriod: 1.0, tiltDamping: 0.5, tiltFollow: 0.55,
      surgeTime: 0.6, maxSurge: 3, sink: 4, kick: 2 },
  },
};

class DrifterEntity extends FloatingObjectEntity {

  constructor(scene, options = {}) {
    const type = DRIFTER_TYPES[options.type] || DRIFTER_TYPES.svp;
    super(scene, { ...type, footprint: type.footprint || type.size }, options);
  }

  // SVP: the float moves, the tether and the drogue below it do not (they are 15 m down, where the waves hardly reach)
  prepareModel(gltf, level) {
    const frame = super.prepareModel(gltf, level);
    if (this.type.drogueBelow === undefined) return frame;
    const split = gltf.userData.drogueSplit || (gltf.userData.drogueSplit = splitBelow(gltf.scene, this.type.drogueBelow));
    if (this.drogue) this.scene.remove(this.drogue);
    this.drogue = new THREE.Group(); // The split meshes keep the model's placement (waterline offset included)
    split.forEach(m => this.drogue.add(m));
    this.drogue.visible = this.root.visible;
    this.scene.add(this.drogue);
    return frame;
  }

  update(dt, ctx) {
    super.update(dt, ctx);
    if (this.drogue) {
      // Hangs under the float's mean position: follows it slowly sideways, not up and down
      const k = Math.min(1, dt / 4);
      this.drogue.position.x += (this.root.position.x - this.drogue.position.x) * k;
      this.drogue.position.z += (this.root.position.z - this.drogue.position.z) * k;
      this.drogue.visible = this.root.visible;
    }
  }

  dispose() {
    super.dispose();
    if (this.drogue) this.scene.remove(this.drogue);
  }
}

// Moves the triangles of the meshes of `root` that are entirely below model height y into new meshes (sharing the
// vertex attributes and the material), which it returns
function splitBelow(root, y) {
  root.updateMatrixWorld(true);
  const parts = [];
  root.traverse(o => {
    if (!o.isMesh || !o.geometry.index) return;
    const g = o.geometry, pos = g.attributes.position, index = g.index.array;
    const v = new THREE.Vector3();
    const worldY = i => v.fromBufferAttribute(pos, i).applyMatrix4(o.matrixWorld).y;
    const keep = [], below = [];
    for (let t = 0; t < index.length; t += 3) {
      const a = index[t], b = index[t + 1], c = index[t + 2];
      (Math.max(worldY(a), worldY(b), worldY(c)) < y ? below : keep).push(a, b, c);
    }
    if (!below.length) return;
    const lower = g.clone();
    lower.setIndex(below);
    g.setIndex(keep);
    g.computeBoundingSphere();
    lower.computeBoundingSphere();
    const mesh = new THREE.Mesh(lower, o.material);
    o.matrixWorld.decompose(mesh.position, mesh.quaternion, mesh.scale);
    parts.push(mesh);
  });
  return parts;
}

export { DrifterEntity };
