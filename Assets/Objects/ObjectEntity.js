import * as THREE from 'three';
import { GLTFLoader } from '/SeaStateVirtualLab/lib/three.js/examples/jsm/loaders/GLTFLoader.js';
import { FloatingBody } from '/SeaStateVirtualLab/Assets/Objects/FloatingBody.js';
import { underwater } from '/SeaStateVirtualLab/Assets/Ocean/Underwater.js';
import { OBJECT_LAYER } from '/SeaStateVirtualLab/Assets/Ocean/Transmission.js';
import { driftVelocity } from '/SeaStateVirtualLab/Assets/Objects/Drift.js';

// OBJECTS IN THE SEA (Environment > Objects, ObjectsManager.js): shared loading and floating behaviour.
//
// Models load low-poly first (made by makeLowPoly.py), then the full model replaces it, unless the quality is 'low'.
// Loaded models are cached: switching back to an object does not download it again. They have their own loading
// manager, so that they do not bring back the loading screen of the scene (THREE.DefaultLoadingManager).

const loadingManager = new THREE.LoadingManager();
const loader = new GLTFLoader(loadingManager);
const cache = new Map(); // url -> Promise<gltf>

export const OBJECTS_PATH = '/SeaStateVirtualLab/Assets/Objects/';

export function loadGLTF(url) {
  if (!cache.has(url)) {
    const promise = loader.loadAsync(url).then(gltf => { prepareMaterials(gltf.scene); return gltf; });
    promise.catch(() => cache.delete(url)); // Try again next time
    cache.set(url, promise);
  }
  return cache.get(url);
}

// Materials of the scene's standard lighting: no environment map in this scene, so metallic surfaces would render
// black. Double-sided thin parts (sails, flags) stay as the model says
function prepareMaterials(root) {
  root.traverse(o => {
    if (!o.isMesh) return;
    const materials = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of materials) {
      if ('metalness' in m) m.metalness = Math.min(m.metalness, 0.1);
      if (m.metalnessMap) m.metalnessMap = null;
      m.needsUpdate = true;
    }
  });
}


class ObjectEntity {

  lod = 'none';        // 'loading', 'low', 'high', 'error'
  visual = null;       // The model shown (inside root)
  disposed = false;

  // options: {lowOnly (quality 'low': keep the low-poly model), heading (rad), drifting, onStatus(status)}
  constructor(scene, options = {}) {
    this.scene = scene;
    this.options = options;
    this.root = new THREE.Group();
    this.root.name = this.constructor.name;
    this.root.visible = false; // Until it is placed on the water
    scene.add(this.root);
  }

  // Load the low-poly model, then the full one. prepare(gltf, level) -> Object3D to show
  loadModels(lowUrl, highUrl, prepare) {
    this.lowUrl = lowUrl; this.highUrl = highUrl; this.prepare = prepare;
    this.setLod('loading');
    loadGLTF(lowUrl || highUrl).then(gltf => {
      this.show(gltf, lowUrl ? 'low' : 'high');
      if (lowUrl && highUrl && !this.options.lowOnly) this.loadHigh();
    }).catch(e => { console.error('Could not load ' + (lowUrl || highUrl), e); this.setLod('error'); });
  }

  loadHigh() {
    if (!this.highUrl || this.lod == 'high' || this.loadingHigh) return;
    this.loadingHigh = true;
    loadGLTF(this.highUrl).then(gltf => {
      this.loadingHigh = false;
      if (!this.options.lowOnly) this.show(gltf, 'high');
    }).catch(e => { this.loadingHigh = false; console.error('Could not load ' + this.highUrl, e); });
  }

  // Quality changed: 'low' keeps the low-poly model
  setLowOnly(lowOnly) {
    this.options.lowOnly = lowOnly;
    if (!lowOnly) this.loadHigh();
    else if (this.lod == 'high' && this.lowUrl) loadGLTF(this.lowUrl).then(gltf => this.options.lowOnly && this.show(gltf, 'low'));
  }

  show(gltf, level) {
    if (this.disposed) return;
    if (this.visual) this.root.remove(this.visual);
    this.visual = this.prepare(gltf, level);
    this.root.add(this.visual);
    // Also in the objects' layer: seen through the water (Assets/Ocean/Transmission.js)
    this.visual.traverse(o => {
      o.layers.enable(OBJECT_LAYER); // Seen through the water (Transmission.js)
      if (o.material) [].concat(o.material).forEach(m => underwater.patch(m)); // Seen from under the water
    });
    this.setLod(level);
  }

  setLod(lod) {
    this.lod = lod;
    if (this.options.onStatus) this.options.onStatus({ lod });
  }

  setHeading(heading) {
    this.options.heading = heading;
  }

  // Objects that can drift (type.drift): drift or stay around their anchor
  canDrift() { return false; }
  setDrifting(drifting) {}
  // Back to the centre of the scene
  resetPosition() {}
  // Where a camera following the object looks (world, without the orbital motion of the waves), or null
  followPoint(out) { return null; }

  // Each frame: ask WaveProbe for the surface it needs
  requestProbes(probe) {}
  // Each frame. ctx: {probe, fresh (the probe results are this object's), time, seaDirection, lambda0}
  update(dt, ctx) {}
  getState() { return {}; }

  dispose() {
    this.disposed = true;
    if (this.visual) this.root.remove(this.visual); // The cached model can be shown again later
    this.scene.remove(this.root);
  }
}


// A RIGID FLOATING OBJECT (buoys, drifters, vessel): a model with its waterline, and a FloatingBody
// type: {model (path from Assets/Objects), low, waterline (model y), scale, footprint, body: {...},
//   drift: {depth (m, where it feels the Stokes drift), leeway (fraction of the 10 m wind)} for those that drift}
class FloatingObjectEntity extends ObjectEntity {

  constructor(scene, type, options = {}) {
    super(scene, options);
    this.type = type;
    this.body = new FloatingBody({ footprint: type.footprint, ...type.body });
    this.body.heading = options.heading || 0;
    this.body.drifting = this.canDrift() && options.drifting !== false;
    this.drift = { x: 0, z: 0 };
    this.loadModels(type.low ? OBJECTS_PATH + type.low : null, OBJECTS_PATH + type.model, (gltf, level) => this.prepareModel(gltf, level));
  }

  // The model in a frame with its waterline at y = 0
  prepareModel(gltf) {
    const t = this.type;
    const frame = new THREE.Group();
    const model = gltf.scene;
    model.position.set(0, -t.waterline, 0);
    frame.scale.setScalar(t.scale || 1);
    frame.add(model);
    return frame;
  }

  setHeading(heading) {
    super.setHeading(heading);
    this.body.heading = heading;
  }

  canDrift() { return !!this.type.drift; }
  setDrifting(drifting) {
    this.body.drifting = this.canDrift() && drifting;
  }
  resetPosition() {
    this.body.resetPosition(0, 0);
  }
  followPoint(out) {
    if (!this.body.initialised) return null;
    const c = this.body.centre(this._c || (this._c = new THREE.Vector2()));
    return out.set(c.x, 0, c.y);
  }

  requestProbes(probe) {
    this.body.requestProbes(probe);
  }

  update(dt, ctx) {
    if (this.body.drifting && ctx.stokes) {
      driftVelocity(ctx.stokes, ctx.wind, this.type.drift, this.drift);
      this.body.driftVelocity.set(this.drift.x, this.drift.z);
    }
    if (ctx.fresh) this.body.receive(ctx.probe, ctx.lambda0);
    if (this.body.step(dt, ctx.time, ctx.seaDirection)) {
      this.root.position.copy(this.body.position);
      this.root.quaternion.copy(this.body.quaternion);
      this.root.visible = true;
    }
  }

  getState() {
    if (!this.body.initialised) return {};
    const st = this.body.getState();
    if (this.body.drifting) Object.assign(st, { drift: Math.hypot(this.drift.x, this.drift.z), stokes: this.drift.stokes,
      leeway: this.drift.leeway, driftDir: Math.atan2(this.drift.x, -this.drift.z) * 180 / Math.PI });
    return st;
  }
}

export { ObjectEntity, FloatingObjectEntity };
