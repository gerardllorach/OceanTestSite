import { FloatingObjectEntity } from '/OceanTestSite/Assets/Objects/ObjectEntity.js';

// FISHING VESSEL (Environment > Objects): a 20 m trawler, drifting with its engine stopped (no forward speed), at the
// heading set in the panel.
//
// Model: "Salt-Beaten Fishing Trawler (Game-Ready)" by Moon Moon, CC-BY-4.0 (see
// ../salt-beaten_fishing_trawler_game-ready/license.txt). It is modelled 0.741 units long (bow towards +z); scaled to
// 20 m it has a 4.8 m beam and a 1.7 m draft (waterline at model y 0.02, where the red antifouling paint ends).
//
// The surface is sampled at the bow, the stern, both sides and the middle, each averaged over the beam: the hull
// pitches with the plane through them. A long hull rolls slowly and with little damping (~7 s), pitches and heaves
// faster (~3.5 s).

export const VESSEL_LENGTH = 20; // m
const MODEL_LENGTH = 0.741;      // model units
const SCALE = VESSEL_LENGTH / MODEL_LENGTH;
const BEAM = 0.177 * SCALE;

export const VESSEL_TYPE = {
  label: 'Fishing vessel', length: VESSEL_LENGTH, beam: BEAM,
  model: 'salt-beaten_fishing_trawler_game-ready/scene.gltf', low: 'salt-beaten_fishing_trawler_game-ready/trawler_low.glb',
  waterline: 0.02, scale: SCALE, footprint: BEAM,
  body: {
    probes: [[0, 0], [0, 0.4 * VESSEL_LENGTH], [0, -0.4 * VESSEL_LENGTH], [0.4 * BEAM, 0], [-0.4 * BEAM, 0]],
    heavePeriod: 3.2, heaveDamping: 0.35, pitchPeriod: 3.5, rollPeriod: 7, tiltDamping: 0.12, tiltFollow: 1,
    surgeTime: 8, maxSurge: 2, sink: 0.6, kick: 0.15,
  },
};

class FishingVesselEntity extends FloatingObjectEntity {
  constructor(scene, options = {}) {
    super(scene, VESSEL_TYPE, options);
  }
}

export { FishingVesselEntity };
