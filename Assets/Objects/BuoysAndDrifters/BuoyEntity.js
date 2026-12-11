import { FloatingObjectEntity } from '/SeaStateVirtualLab/Assets/Objects/ObjectEntity.js';

// MOORED BUOYS (Environment > Objects). Same physics for all (FloatingBody.js); what changes is the size of the hull,
// which sets the waves they feel (the surface is averaged over the hull) and how fast they respond.
//
// Hull diameters and waterlines measured on the 3D models (Blender, radial profile of the vertices against height;
// the waterline is where the hull paint changes or, without paint, about half of the float):
//   MSM                2.42 m  (cylindrical float y -0.26..1.02, waterline 0.35)
//   EMS 1, toroidal    2.04 m  (float y -0.55..0.18, waterline -0.2)
//   EMS 2, Somorrostro 1.19 m  (float y 0.0..0.84, waterline 0.45, as in boiasomorrostro)
//   POEM / SOLA        2.00 m  (antifouling up to y 0: waterline 0)
// Natural periods: heave T = 2 pi sqrt(m / (rho g A)) with the ballast and the added mass, a couple of seconds for
// these hulls; pitch and roll a bit longer (ballast below). The mooring is not simulated: the buoy stays around its
// anchor point.
//
// options: {type: one of BUOY_TYPES, heading (rad), lowOnly, onStatus}

export const BUOY_TYPES = {
  msm: {
    label: 'MSM', hullDiameter: 2.42,
    model: 'BuoysAndDrifters/MSMBuoy/MSMBuoy.glb', low: 'BuoysAndDrifters/MSMBuoy/MSMBuoy_low.glb',
    waterline: 0.35,
    body: { heavePeriod: 2.4, heaveDamping: 0.25, pitchPeriod: 3.0, rollPeriod: 3.0, tiltDamping: 0.2, tiltFollow: 0.7,
      surgeTime: 2.5, maxSurge: 2, sink: 1.2, kick: 0.6 },
  },
  emsToroidal: {
    label: 'EMS 1 (toroidal)', hullDiameter: 2.04,
    model: 'BuoysAndDrifters/EMSToroidalBuoy/EMSToroidalBuoy.glb', low: 'BuoysAndDrifters/EMSToroidalBuoy/EMSToroidalBuoy_low.glb',
    waterline: -0.2,
    body: { heavePeriod: 1.6, heaveDamping: 0.3, pitchPeriod: 2.2, rollPeriod: 2.2, tiltDamping: 0.25, tiltFollow: 0.85,
      surgeTime: 2, maxSurge: 2, sink: 1.5, kick: 0.8 },
  },
  somorrostro: {
    label: 'EMS 2 (Somorrostro)', hullDiameter: 1.19,
    model: 'BuoysAndDrifters/SomorrostroBuoy/SomorrostroBuoy.glb', low: 'BuoysAndDrifters/SomorrostroBuoy/SomorrostroBuoy_low.glb',
    waterline: 0.45,
    body: { heavePeriod: 1.4, heaveDamping: 0.3, pitchPeriod: 1.9, rollPeriod: 1.9, tiltDamping: 0.25, tiltFollow: 0.75,
      surgeTime: 1.5, maxSurge: 2.5, sink: 2, kick: 1.2 },
  },
  poemSola: {
    label: 'POEM / SOLA', hullDiameter: 2.0,
    model: 'BuoysAndDrifters/POEMSOLABuoy/POEMSOLABuoy.glb', low: 'BuoysAndDrifters/POEMSOLABuoy/POEMSOLABuoy_low.glb',
    waterline: 0.0,
    body: { heavePeriod: 2.0, heaveDamping: 0.25, pitchPeriod: 2.8, rollPeriod: 2.8, tiltDamping: 0.2, tiltFollow: 0.6,
      surgeTime: 2.5, maxSurge: 2, sink: 1.2, kick: 0.6 },
  },
};

class BuoyEntity extends FloatingObjectEntity {
  constructor(scene, options = {}) {
    const type = BUOY_TYPES[options.type] || BUOY_TYPES.somorrostro;
    super(scene, { ...type, footprint: type.hullDiameter }, options);
  }
}

export { BuoyEntity };
