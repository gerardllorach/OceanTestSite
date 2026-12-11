import * as THREE from 'three';
import { WaveProbe } from '/SeaStateVirtualLab/Assets/Objects/WaveProbe.js';
import { RulerEntity } from '/SeaStateVirtualLab/Assets/Objects/Ruler/RulerEntity.js';
import { BuoyEntity, BUOY_TYPES } from '/SeaStateVirtualLab/Assets/Objects/BuoysAndDrifters/BuoyEntity.js';
import { DrifterEntity, DRIFTER_TYPES } from '/SeaStateVirtualLab/Assets/Objects/BuoysAndDrifters/DrifterEntity.js';
import { FishingVesselEntity, VESSEL_TYPE } from '/SeaStateVirtualLab/Assets/Objects/FishingVessel/FishingVesselEntity.js';
import { DummyEntity, DUMMY_HEIGHT } from '/SeaStateVirtualLab/Assets/Objects/Dummy/DummyEntity.js';
import { stokesDriftOf, windOf } from '/SeaStateVirtualLab/Assets/Objects/Drift.js';

// OBJECT IN THE SEA (Environment > Objects): one at a time, placed at the centre of the scene (0, 0). Moored buoys stay
// there; drifters, the vessel and the dummy drift away (Drift.js) unless drifting is turned off.
//
// Each frame: the object reads the surface sampled for it (WaveProbe.js), moves (FloatingBody.js / Ragdoll.js), then
// asks for the surface it will need next. The ruler is static.
//
// Later (foam around the objects): getState() has what a foam source would need (breaking on the object, its heave
// and tilt); the probes give the surface around it.

const fmt = (x, digits = 2) => (Math.round(x * 10 ** digits) / 10 ** digits).toString();

// Camera framing of each object (SceneManager.frameObject): distance (m) and height of the point looked at (m)
const VIEWS = {
  none: { distance: 7.5, height: 0.5 }, ruler: { distance: 16, height: 1 },
  'buoy:msm': { distance: 11, height: 1.6 }, 'buoy:emsToroidal': { distance: 8, height: 0.8 },
  'buoy:somorrostro': { distance: 6.5, height: 0.8 }, 'buoy:poemSola': { distance: 8, height: 1 },
  'drifter:code': { distance: 4, height: 0.1 }, 'drifter:stokes': { distance: 2.5, height: 0 },
  'drifter:argo': { distance: 3.5, height: 0.4 }, 'drifter:svp': { distance: 3, height: 0 },
  vessel: { distance: 38, height: 2 }, dummy: { distance: 4.5, height: 0 },
};

// Catalog shown in the panel: {id, group, label, detail, view, drifts (by default)}
export const OBJECT_CATALOG = [
  { id: 'none', group: 'Reference', label: 'None', detail: 'An empty sea' },
  { id: 'ruler', group: 'Reference', label: 'Ruler', detail: '10 m pole, static at (0, 0)' },
  ...Object.entries(BUOY_TYPES).map(([key, t]) => ({ id: 'buoy:' + key, group: 'Buoys', label: t.label,
    detail: 'hull diameter ' + fmt(t.hullDiameter) + ' m, moored' })),
  ...Object.entries(DRIFTER_TYPES).map(([key, t]) => ({ id: 'drifter:' + key, group: 'Drifters', label: t.label,
    detail: t.sizeLabel + ' ' + fmt(t.size) + ' m', drifts: true })),
  { id: 'vessel', group: 'Vessels', label: VESSEL_TYPE.label, detail: 'length ' + VESSEL_TYPE.length + ' m', drifts: true },
  { id: 'dummy', group: 'People', label: 'Rescue dummy', detail: fmt(DUMMY_HEIGHT) + ' m, with life jacket', drifts: true },
].map(o => ({ ...o, view: VIEWS[o.id] }));

export const DEFAULT_OBJECT_SETTINGS = {
  id: 'ruler',
  heading: 0,          // deg, clockwise from north: where the bow (vessel) or the head (dummy) points
  dummyState: 'alive', // 'alive': face up with a life jacket; 'deceased': face down
  lifeJacket: true,
  drifting: true,      // Drifters, vessel and dummy drift (moored buoys never do)
};

class ObjectsManager {

  entity = null;
  generation = 0;     // +1 per object created: probe results of a previous object are not used
  visible = true;
  status = { lod: 'none' };

  constructor(scene, renderer, ocean, { lowOnly = false } = {}) {
    this.scene = scene;
    this.ocean = ocean;
    this.lowOnly = lowOnly;
    this.probe = new WaveProbe(renderer, ocean);
    this.settings = { ...DEFAULT_OBJECT_SETTINGS };
    this.create();
  }

  getCatalog() {
    return OBJECT_CATALOG;
  }

  getSettings() {
    return { ...this.settings };
  }

  // partial: any of DEFAULT_OBJECT_SETTINGS
  setSettings(partial) {
    const before = { ...this.settings };
    Object.assign(this.settings, partial);
    const s = this.settings;
    if (partial.dummyState && partial.dummyState != before.dummyState && partial.lifeJacket === undefined)
      s.lifeJacket = s.dummyState == 'alive'; // A jacket turns a body face up: off for the deceased by default
    if (s.id != before.id || (s.id == 'dummy' && s.dummyState != before.dummyState)) {
      this.create();
    } else if (this.entity) {
      if (s.heading != before.heading) this.entity.setHeading(s.heading * Math.PI / 180);
      if (s.lifeJacket != before.lifeJacket && this.entity.setLifeJacket) this.entity.setLifeJacket(s.lifeJacket);
      if (s.drifting != before.drifting) this.entity.setDrifting(s.drifting);
    }
    this.emit(true);
  }

  // The object back to the centre of the scene
  resetPosition() {
    if (this.entity) this.entity.resetPosition();
  }

  // Catalog entry of the object shown
  selected() {
    return OBJECT_CATALOG.find(o => o.id == this.settings.id) || OBJECT_CATALOG[0];
  }

  // Whether the object drifts now
  drifts() {
    return !!(this.entity && this.entity.canDrift() && this.settings.drifting);
  }

  // An object is drawn (the ruler too): it can be seen through the water
  hasVisibleObject() {
    return !!(this.visible && this.entity && this.entity.root.visible && this.entity.visual);
  }

  // World box of the object drawn (out: Box3), or null: for the screen box of what is seen through the water
  // (Transmission.js). Meshes by their bounding boxes; skinned meshes (dummy, SVP drogue) by their bones, plus a margin
  // for the thickness of the limbs (their bounding boxes are those of the rest pose)
  visibleBounds(out) {
    if (!this.hasVisibleObject()) return null;
    out.makeEmpty();
    const b = this._b || (this._b = new THREE.Box3()), v = this._v || (this._v = new THREE.Vector3());
    const add = o => {
      if (!o.visible) return false;
      if (o.isSkinnedMesh) {
        for (const bone of o.skeleton.bones) out.expandByPoint(v.setFromMatrixPosition(bone.matrixWorld));
        out.expandByScalar(0.3);
      } else if (o.isMesh) {
        if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
        out.union(b.copy(o.geometry.boundingBox).applyMatrix4(o.matrixWorld));
      }
      return true;
    };
    const walk = o => { if (add(o)) for (const c of o.children) walk(c); };
    this.entity.root.updateMatrixWorld();
    walk(this.entity.visual);
    if (this.entity.drogue) walk(this.entity.drogue.group);
    return out.isEmpty() ? null : out;
  }

  // World point a camera following the object looks at (out: Vector3), or null
  followPoint(out) {
    return this.entity ? this.entity.followPoint(out) : null;
  }

  create() {
    if (this.entity) this.entity.dispose();
    this.entity = null;
    this.generation++;
    this.status = { lod: 'none' };
    const s = this.settings, [kind, type] = s.id.split(':');
    const options = { type, lowOnly: this.lowOnly, heading: s.heading * Math.PI / 180, state: s.dummyState,
      lifeJacket: s.lifeJacket, drifting: s.drifting, onStatus: status => { this.status = status; this.emit(true); } };
    const classes = { ruler: RulerEntity, buoy: BuoyEntity, drifter: DrifterEntity, vessel: FishingVesselEntity, dummy: DummyEntity };
    if (classes[kind]) this.entity = new classes[kind](this.scene, options);
    if (this.entity && !this.visible) this.entity.root.visible = false;
  }

  // Quality 'low' keeps the low-poly models
  setQuality(name) {
    this.lowOnly = name == 'low';
    if (this.entity) this.entity.setLowOnly(this.lowOnly);
  }

  // Hidden while rendering the wave heights (Export > Render heights)
  setVisible(visible) {
    this.visible = visible;
    if (this.entity) {
      this.entity.root.visible = visible && this.entity.lod != 'loading';
      if (this.entity.drogue) this.entity.drogue.visible = visible;
    }
  }

  // While frames are recorded the loop does not yield to the browser: read the surface synchronously
  setRecording(recording) {
    this.probe.synchronous = recording;
  }

  // Height of the sea right above or below the camera (Assets/Ocean/Underwater.js: is the camera under the water?),
  // from the probe (probe 0 of every run, a frame or two late); null until known
  cameraSurfaceY = null;

  // Each frame, after the ocean update. dt: s; camera: the camera that renders the view
  update(dt, camera) {
    const e = this.entity;
    if (!this.ocean.isLoaded) return;
    // The camera's probe: only near the surface (higher than any wave: certainly in the air) or with an object
    const near = camera && Math.abs(camera.position.y) < 30;
    if (this.cameraProbed && this.probe.resultCount > 0) {
      const r = this._camR || (this._camR = {});
      this.probe.get(0, r);
      this.cameraSurfaceY = r.y;
    }
    if (!near) this.cameraSurfaceY = null;
    if (!e) {
      this.cameraProbed = near;
      if (near) { this.probe.begin(); this.probe.add(camera.position.x, camera.position.z, 0.05, true); this.probe.run('camera'); }
      return;
    }
    const u = this.ocean.oceanTile.material.uniforms;
    const ctx = this.ctx || (this.ctx = {});
    ctx.probe = this.probe;
    ctx.fresh = this.probe.resultTag === this.generation;
    ctx.time = this.ocean.time;
    ctx.seaDirection = u.u_seaDirection.value;
    ctx.lambda0 = u.u_foamLambda0.value;
    // Stokes drift profile and wind (Drift.js), once a second (the sea rarely changes)
    if (!this.metoceanTime || performance.now() - this.metoceanTime > 1000) {
      this.metoceanTime = performance.now();
      try {
        ctx.stokes = stokesDriftOf(this.ocean);
        ctx.wind = windOf(this.ocean);
        const sea = this.ocean.getFFTSea() || this.ocean.getSea();
        const Tp = sea && sea.settings && sea.settings.Tp > 0 ? sea.settings.Tp : 8;
        ctx.peakK = (2 * Math.PI / Tp) ** 2 / 9.8;
      } catch (e) {
        console.warn('Objects: no drift', e);
        ctx.stokes = null; ctx.wind = { speed: 0, x: 0, z: 0 }; ctx.peakK = 0.06;
      }
    }
    e.update(dt, ctx);
    if (!this.visible) e.root.visible = false;
    // Surface for the next frame
    this.probe.begin();
    this.cameraProbed = !!camera;
    if (camera) this.probe.add(camera.position.x, camera.position.z, 0.05, true); // Probe 0: the camera
    e.requestProbes(this.probe);
    this.probe.run(this.generation);
    this.emit(false);
  }

  getState() {
    return { settings: this.getSettings(), status: { ...this.status }, state: this.entity ? this.entity.getState() : {},
      gpu: this.probe.usesGPU(), canDrift: !!(this.entity && this.entity.canDrift()) };
  }

  // Listeners: ObjectsPanel. At most ~4 times a second unless forced
  emit(force) {
    const now = performance.now();
    if (!force && this.lastEmit && now - this.lastEmit < 250) return;
    this.lastEmit = now;
    if (window.eventBus) window.eventBus.emit('ObjectsManager_changed', this.getState());
  }

  dispose() {
    if (this.entity) this.entity.dispose();
    this.probe.dispose();
  }
}

export { ObjectsManager };
