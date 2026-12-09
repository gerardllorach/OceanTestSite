import * as THREE from 'three';
import { GLTFLoader } from '/OceanTestSite/lib/three.js/examples/jsm/loaders/GLTFLoader.js';
import { FloatingBody } from '/OceanTestSite/Assets/Objects/FloatingBody.js';

// OBJECTS IN THE SEA (Environment > Objects, ObjectsManager.js): shared loading and floating behaviour.
//
// Models load low-poly first (made by makeLowPoly.py), then the full model replaces it, unless the quality is 'low'.
// Loaded models are cached: switching back to an object does not download it again. They have their own loading
// manager, so that they do not bring back the loading screen of the scene (THREE.DefaultLoadingManager).

const loadingManager = new THREE.LoadingManager();
const loader = new GLTFLoader(loadingManager);
const cache = new Map(); // url -> Promise<gltf>

export const OBJECTS_PATH = '/OceanTestSite/Assets/Objects/';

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

  // options: {lowOnly (quality 'low': keep the low-poly model), heading (rad), onStatus(status)}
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
    this.setLod(level);
  }

  setLod(lod) {
    this.lod = lod;
    if (this.options.onStatus) this.options.onStatus({ lod });
  }

  setHeading(heading) {
    this.options.heading = heading;
  }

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
// type: {model (path from Assets/Objects without .glb), low, waterline (model y), scale, footprint, body: {...}}
class FloatingObjectEntity extends ObjectEntity {

  constructor(scene, type, options = {}) {
    super(scene, options);
    this.type = type;
    this.body = new FloatingBody({ footprint: type.footprint, ...type.body });
    this.body.heading = options.heading || 0;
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

  requestProbes(probe) {
    this.body.requestProbes(probe);
  }

  update(dt, ctx) {
    if (ctx.fresh) this.body.receive(ctx.probe, ctx.lambda0);
    if (this.body.step(dt, ctx.time, ctx.seaDirection)) {
      this.root.position.copy(this.body.position);
      this.root.quaternion.copy(this.body.quaternion);
      this.root.visible = true;
    }
  }

  getState() {
    return this.body.initialised ? this.body.getState() : {};
  }
}

export { ObjectEntity, FloatingObjectEntity };
