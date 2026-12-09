import { WaveProbe } from '/OceanTestSite/Assets/Objects/WaveProbe.js';
import { RulerEntity } from '/OceanTestSite/Assets/Objects/Ruler/RulerEntity.js';
import { BuoyEntity, BUOY_TYPES } from '/OceanTestSite/Assets/Objects/BuoysAndDrifters/BuoyEntity.js';
import { DrifterEntity, DRIFTER_TYPES } from '/OceanTestSite/Assets/Objects/BuoysAndDrifters/DrifterEntity.js';
import { FishingVesselEntity, VESSEL_TYPE } from '/OceanTestSite/Assets/Objects/FishingVessel/FishingVesselEntity.js';
import { DummyEntity, DUMMY_HEIGHT } from '/OceanTestSite/Assets/Objects/Dummy/DummyEntity.js';

// OBJECT IN THE SEA (Environment > Objects): one at a time, at the centre of the scene (0, 0).
//
// Each frame: the object reads the surface sampled for it (WaveProbe.js), moves (FloatingBody.js / Ragdoll.js), then
// asks for the surface it will need next. The ruler is static.
//
// Later (foam around the objects): getState() has what a foam source would need (breaking on the object, its heave
// and tilt); the probes give the surface around it.

const fmt = (x, digits = 2) => (Math.round(x * 10 ** digits) / 10 ** digits).toString();

// Catalog shown in the panel: {id, group, label, detail}
export const OBJECT_CATALOG = [
  { id: 'none', group: 'Reference', label: 'None', detail: 'An empty sea' },
  { id: 'ruler', group: 'Reference', label: 'Ruler', detail: '10 m pole, static at (0, 0)' },
  ...Object.entries(BUOY_TYPES).map(([key, t]) => ({ id: 'buoy:' + key, group: 'Buoys', label: t.label,
    detail: 'hull diameter ' + fmt(t.hullDiameter) + ' m' })),
  ...Object.entries(DRIFTER_TYPES).map(([key, t]) => ({ id: 'drifter:' + key, group: 'Drifters', label: t.label,
    detail: t.sizeLabel + ' ' + fmt(t.size) + ' m' })),
  { id: 'vessel', group: 'Vessels', label: VESSEL_TYPE.label, detail: 'length ' + VESSEL_TYPE.length + ' m' },
  { id: 'dummy', group: 'People', label: 'Rescue dummy', detail: fmt(DUMMY_HEIGHT) + ' m, with life jacket' },
];

export const DEFAULT_OBJECT_SETTINGS = {
  id: 'ruler',
  heading: 0,          // deg, clockwise from north: where the bow (vessel) or the head (dummy) points
  dummyState: 'alive', // 'alive': face up with a life jacket; 'deceased': face down
  lifeJacket: true,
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
    }
    this.emit(true);
  }

  create() {
    if (this.entity) this.entity.dispose();
    this.entity = null;
    this.generation++;
    this.status = { lod: 'none' };
    const s = this.settings, [kind, type] = s.id.split(':');
    const options = { type, lowOnly: this.lowOnly, heading: s.heading * Math.PI / 180, state: s.dummyState,
      lifeJacket: s.lifeJacket, onStatus: status => { this.status = status; this.emit(true); } };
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

  // Each frame, after the ocean update. dt: s
  update(dt) {
    const e = this.entity;
    if (!e || !this.ocean.isLoaded) return;
    const u = this.ocean.oceanTile.material.uniforms;
    const ctx = this.ctx || (this.ctx = {});
    ctx.probe = this.probe;
    ctx.fresh = this.probe.resultTag === this.generation;
    ctx.time = this.ocean.time;
    ctx.seaDirection = u.u_seaDirection.value;
    ctx.lambda0 = u.u_foamLambda0.value;
    e.update(dt, ctx);
    if (!this.visible) e.root.visible = false;
    // Surface for the next frame
    this.probe.begin();
    e.requestProbes(this.probe);
    this.probe.run(this.generation);
    this.emit(false);
  }

  getState() {
    return { settings: this.getSettings(), status: { ...this.status }, state: this.entity ? this.entity.getState() : {},
      gpu: this.probe.usesGPU() };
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
