import * as THREE from 'three';

// THE OBJECTS SEEN THROUGH THE WATER (Environment > Objects, Assets/Objects): the parts of a floating object under the
// surface show through it, fading with depth.
//
// The objects are drawn alone (layer OBJECT_LAYER, with the lights) into a half-resolution colour + depth target
// before the sea, lit as under the water: light comes from above only (the light from below, the hemisphere light's
// ground colour, is the upwelling light of the water, a few percent). The colour target has mipmaps: the ocean shader
// (OceanProjectedGridShader.js) reads it at a coarser level the deeper the point, which is the blur of the image by
// the ripples of the surface and by the water, for one texture read.
//
// Per sea pixel, inside the screen box of the object only (u_objectRect): one depth read (the point of the object
// behind the surface: how deep it is) and, if it is under the water, one colour read where the ray bent by the surface
// (Snell's law, with the ripples) reaches that depth. What is left of its light (Beer-Lambert, per colour channel):
//   T = exp(-c * path in the water along the bent ray - Kd * depth)
// c the beam attenuation of the water (absorption + scattering: the image is lost along the view), Kd the diffuse
// attenuation of the light coming down to it. It replaces part of the light of the water body, under the Fresnel
// reflection, the sun glitter and the foam, which stay on top: at grazing angles and towards the sun it is hidden.
//
// Cost: the object drawn a second time into a half-resolution target, its mipmaps, and at most two texture reads per
// sea pixel in its screen box. Nothing when there is no object, when the camera is under the water or orthographic,
// and in quality 'low'.

export const OBJECT_LAYER = 1;

// THE WATER: its inherent optical properties per colour channel (red ~620 nm, green ~550 nm, blue ~470 nm), 1/m:
// absorption a (pure water, Pope & Fry 1997, plus algae and dissolved organic matter, which absorb the blue: coastal
// waters turn green, turbid ones brown), scattering by pure water bw (Morel 1974: blue) and by particles bp (grey).
// Derived: beam attenuation c = a + bw + bp (what is left of an image), diffuse attenuation of the light coming down
// Kd ~ (a + bb) / 0.8 (bb: backscattering, half of bw and ~1.8 % of bp, Petzold). Visibility ~4 / c: clear oceanic
// water ~40 m (Jerlov I-II: Kd ~0.03 in the blue), coastal ~7 m, turbid ~2 m
const A_WATER = [0.30, 0.06, 0.015];
const B_WATER = [0.0009, 0.0019, 0.0045];
function water(label, aMore, bp) {
  const a = A_WATER.map((v, i) => v + aMore[i]);
  const bb = B_WATER.map((v, i) => 0.5 * v + 0.018 * bp[i]);
  return { label, a, bw: B_WATER, bp,
    absorption: a.map((v, i) => v + B_WATER[i] + bp[i]), // c (named as before: the attenuation of the image)
    diffuse: a.map((v, i) => (v + bb[i]) / 0.8) };       // Kd
}
export const WATER_CLARITY = {
  clear: water('Clear ocean', [0.005, 0.005, 0.015], [0.05, 0.06, 0.07]),
  coastal: water('Coastal', [0.03, 0.05, 0.15], [0.35, 0.4, 0.45]),
  turbid: water('Turbid', [0.15, 0.25, 0.6], [1.3, 1.5, 1.7]),
};

const UPWELLING = 0.05; // Light from below under the water, relative to the hemisphere light's ground colour
const RECT_MARGIN = 0.02; // Screen fraction

class Transmission {

  enabled = true;
  clarity = 'coastal';

  constructor(renderer, ocean) {
    this.renderer = renderer;
    this.uniforms = ocean.oceanTile.material.uniforms;
    this.setClarity(this.clarity);
    this._size = new THREE.Vector2();
    this._color = new THREE.Color();
    this._ground = new THREE.Color();
    this._p = new THREE.Vector3();
  }

  setQuality(name) {
    this.qualityOff = name == 'low';
  }

  // {enabled, clarity: one of WATER_CLARITY}
  setOptions({ enabled, clarity } = {}) {
    if (enabled !== undefined) this.enabled = !!enabled;
    if (clarity) this.setClarity(clarity);
  }
  getOptions() {
    return { enabled: this.enabled, clarity: this.clarity };
  }

  setClarity(name) {
    if (!WATER_CLARITY[name]) return;
    this.clarity = name;
    this.uniforms.u_waterAbsorption.value.fromArray(WATER_CLARITY[name].absorption);
    this.uniforms.u_waterDiffuse.value.fromArray(WATER_CLARITY[name].diffuse);
  }

  // Each frame, before the scene is drawn: the objects alone into the target. bounds: world Box3 of the object (or
  // null: no object); hemiLight: the scene's hemisphere light (its ground colour is lowered during the pass);
  // cameraInWater: nothing then (Underwater.js)
  render(scene, camera, bounds, hemiLight, cameraInWater = false) {
    const u = this.uniforms, r = this.renderer;
    const on = !!bounds && this.enabled && !this.qualityOff && camera.isPerspectiveCamera && !cameraInWater;
    u.u_transmissionEnabled.value = on;
    if (!on) return;
    const size = r.getDrawingBufferSize(this._size);
    const w = Math.max(1, Math.round(size.x / 2)), h = Math.max(1, Math.round(size.y / 2));
    if (!this.target || this.target.width != w || this.target.height != h) {
      if (this.target) this.target.dispose();
      this.target = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: true,
        generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, depthTexture: new THREE.DepthTexture(w, h) });
    }
    camera.updateMatrixWorld();
    u.u_invViewProj.value.multiplyMatrices(camera.matrixWorld, camera.projectionMatrixInverse);
    u.u_viewProj.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    u.u_resolution.value.copy(size);
    u.u_focalPx.value = 0.5 * h * camera.projectionMatrix.elements[5]; // Target pixels per unit of tan(angle)
    u.u_sceneColor.value = this.target.texture;
    u.u_sceneDepth.value = this.target.depthTexture;
    this.screenRect(bounds, camera, u.u_objectRect.value);

    const prev = r.getRenderTarget(), color = r.getClearColor(this._color), alpha = r.getClearAlpha();
    const mask = camera.layers.mask;
    if (hemiLight) { this._ground.copy(hemiLight.groundColor); hemiLight.groundColor.multiplyScalar(UPWELLING); }
    camera.layers.set(OBJECT_LAYER);
    r.setClearColor(0x000000, 0);
    r.setRenderTarget(this.target);
    r.clear();
    r.render(scene, camera); // three.js builds the mipmaps after it
    r.setRenderTarget(prev);
    r.setClearColor(color, alpha);
    camera.layers.mask = mask;
    if (hemiLight) hemiLight.groundColor.copy(this._ground);
  }

  // Screen box (uv, 0..1: min x, min y, max x, max y) of a world box, plus the refraction margin. A corner behind the
  // camera: the whole screen
  screenRect(box, camera, out) {
    const p = this._p;
    let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
    for (let i = 0; i < 8; i++) {
      p.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z);
      p.applyMatrix4(camera.matrixWorldInverse);
      if (p.z > -camera.near) { out.set(0, 0, 1, 1); return out; }
      p.applyMatrix4(camera.projectionMatrix);
      const x = 0.5 * p.x + 0.5, y = 0.5 * p.y + 0.5;
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    }
    return out.set(x0 - RECT_MARGIN, y0 - RECT_MARGIN, x1 + RECT_MARGIN, y1 + RECT_MARGIN);
  }

  dispose() {
    if (this.target) this.target.dispose();
  }
}

export { Transmission };
