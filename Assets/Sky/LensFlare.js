// Lens flare of the sun: the sprites and the layout of the Virtual Globe of the Barcelona World Race (2015,
// github.com/gerardllorach/VirtualGlobeBarcelonaWorldRace, scripts/sun.js drawFlares), drawn after the scene.
//
// The flare is a set of textured quads added on top of the image (blending SRC_ALPHA, ONE, as the original), each
// one on the line from the sun through the centre of the screen: element centre = sun (NDC) * displacement
// (1: on the sun, 0: at the centre, -1: mirrored). Sizes are in pixels for a view 1000 px high and scale with it.
//
// It only shows when the ray from the centre of the sun reaches the camera: all of it or nothing, no fades.
// - Clouds: the alpha of the sky cube is the transmittance of the clouds (SkyCube.js), read towards the sun in the
//   vertex shader. Direct sun: above CLOUD_DIRECT.
// - The sea, the objects: an occlusion test on the GPU (the technique of three.js's Lensflare) at the pixel of the
//   centre of the sun: it is saved, a black quad then a white depth-tested quad at the far plane are drawn there,
//   the result is copied to a 1x1 texture, and the pixel is restored. The vertex shader reads it: white, the sun is
//   seen. Nothing is read back to the CPU.
// - Centre of the sun below the horizon, behind the camera, off screen, under the water and with the orthographic
//   cameras: nothing to draw (checked on the CPU: no cost at all).
//
// High quality preset only (SkyEntity.setQuality): the sprites are loaded the first time the flare is needed.
//
// One draw call: the sprites are packed in an atlas, the elements are instances, each one trimmed to the part of its
// sprite that is not black (the 1500 px horizontal streak covers ~1500x200 px instead of 1500x1500).

import * as THREE from 'three';

const SPRITES = {
  // name: [file, atlas cell x, y, cell size] (atlas 1024x512, black gutters between the sprites)
  rays: ['sunRays.jpg', 512, 0, 256],
  fl0: ['sunFlare0.jpg', 768, 0, 128],
  fl1: ['sunFlare1.jpg', 768, 128, 128],
  fl2: ['sunFlare2.jpg', 896, 128, 128],
  fl3: ['sunFlare3.jpg', 896, 0, 128],
  fl4: ['sunFlare4.jpg', 512, 256, 128],
  fl5: ['sunFlare5.jpg', 0, 0, 512],
};
const ATLAS_W = 1024, ATLAS_H = 512;

// [sprite, size (px), displacement, colour (rgb, alpha)], as drawFlares. Alpha null: the streak, stronger at sunset
export const FLARE_ELEMENTS = [
  ['rays', 300, 1, [1, 1, 1, 0.05]],
  ['fl4', 100, 1, [1, 1, 1, 0.8]],
  ['fl3', 100, 1, [1, 1, 1, 0.1]],
  ['fl2', 30, 1.08, [0.8, 0.8, 1, 0.09]],
  ['fl1', 400, 1.1, [1, 0.8, 0, 0.02]],
  ['fl1', 600, 1.2, [1, 0.8, 0, 0.04]],
  ['fl5', 1500, 1, [1, 1, 1, null]],
  ['fl1', 5, -0.1, [1, 0.8, 0, 0.07]],
  ['fl1', 20, 0.3, [1, 0.8, 0, 0.05]],
  ['fl1', 50, 0.4, [1, 0.8, 0, 0.04]],
  ['fl1', 10, -0.3, [0.6, 0.6, 1, 0.05]],
  ['fl1', 25, -0.32, [0.6, 0.6, 1, 0.05]],
  ['fl1', 17, -0.22, [0.5, 0.5, 1, 0.07]],
  ['fl2', 80, -0.5, [1, 0.8, 0, 0.05]],
  ['fl1', 30, -0.55, [1, 1, 0, 0.02]],
  ['fl1', 120, -0.8, [1, 0.8, 0, 0.03]],
  ['fl0', 200, -1, [1, 1, 1, 0.05]],
  ['fl4', 50, -1.2, [1, 1, 1, 0.05]],
  ['fl3', 300, -1.4, [1, 1, 1, 0.1]],
];

const REFERENCE_HEIGHT = 1000; // px: the sizes above are for a view this high
const TEST_SIZE = 1;           // px: occlusion test at the centre of the sun
const CLOUD_DIRECT = 0.5;      // Cloud transmittance towards the sun above which the sun counts as direct
const TRIM = 2;                // Texels darker than this (of 255) are cut from the quads (invisible: alpha <= 0.8)
const FAR_DEPTH = 0.999999;    // NDC depth of the occlusion test: behind the sea at the far plane (~0.999995)

const flareVertex = /* glsl */`
  precision highp float;
  attribute vec4 aFlare;   // size (px), displacement, streak (1), -
  attribute vec4 aColor;
  attribute vec4 aQuad;    // Trimmed quad in sprite units (-0.5..0.5): min xy, max xy
  attribute vec4 aUv;      // Its atlas coordinates: min uv, max uv
  uniform vec2 u_sun;      // NDC
  uniform vec2 u_pixel;    // NDC per reference pixel
  uniform sampler2D u_occlusion;
  uniform samplerCube u_skyCube;
  uniform bool u_skyReady;
  uniform vec3 u_sunDirection;
  uniform vec3 u_tint;
  uniform float u_intensity;   // 1: the sun is in the view, 0: not
  uniform float u_streakAlpha;
  varying vec2 vUv;
  varying vec4 vColor;

  void main() {
    // The ray from the centre of the sun reaches the camera: nothing in front of it (white where the test quad passed
    // the depth test), and no cloud on it
    bool seen = texture2D(u_occlusion, vec2(0.5)).r > 0.5;
    bool clear = !u_skyReady || textureLod(u_skyCube, u_sunDirection, 0.0).a > ${CLOUD_DIRECT.toFixed(2)};
    float k = seen && clear ? u_intensity : 0.0;
    float alpha = (aFlare.z > 0.5 ? u_streakAlpha : aColor.a) * k;
    if (alpha < 1e-4) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); vColor = vec4(0.0); vUv = vec2(0.0); return; }
    vec2 corner = position.xy; // 0..1
    vec2 local = mix(aQuad.xy, aQuad.zw, corner) * aFlare.x;
    gl_Position = vec4(u_sun * aFlare.y + local * u_pixel, 0.0, 1.0);
    vUv = mix(aUv.xy, aUv.zw, corner);
    vColor = vec4(aColor.rgb * u_tint, alpha);
  }
`;

const flareFragment = /* glsl */`
  precision mediump float;
  uniform sampler2D u_atlas;
  varying vec2 vUv;
  varying vec4 vColor;
  void main() {
    gl_FragColor = vec4(texture2D(u_atlas, vUv).rgb * vColor.rgb, vColor.a);
  }
`;

// Occlusion test quads, in NDC
const testVertex = /* glsl */`
  uniform vec2 u_center;
  uniform vec2 u_half;
  uniform float u_depth;
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(u_center + position.xy * u_half, u_depth, 1.0);
  }
`;
const colorFragment = /* glsl */`
  uniform vec3 u_color;
  void main() { gl_FragColor = vec4(u_color, 1.0); }
`;
const restoreFragment = /* glsl */`
  uniform sampler2D u_map;
  varying vec2 vUv;
  void main() { gl_FragColor = texture2D(u_map, vUv); }
`;


class LensFlare {
  constructor(renderer) {
    this.renderer = renderer;
    this.enabled = true;   // Switch (setFlareEnabled)
    this.qualityOn = true; // Quality preset (high only)
    this.ready = false;
    this.sunDirection = new THREE.Vector3(0, -1, 0);
    this.tint = new THREE.Vector3(1, 1, 1);
    this.drawn = false; // Last frame (for the tests)

    this.scene = new THREE.Scene();
    this.scene.matrixWorldAutoUpdate = false;
    this.tempMap = new THREE.FramebufferTexture(TEST_SIZE, TEST_SIZE);
    this.occlusionMap = new THREE.FramebufferTexture(TEST_SIZE, TEST_SIZE);

    // Occlusion test: black (no depth test), white (depth test at the far plane), restore
    const testUniforms = () => ({
      u_center: { value: new THREE.Vector2() }, u_half: { value: new THREE.Vector2() }, u_depth: { value: FAR_DEPTH },
    });
    this.testGeometry = new THREE.PlaneGeometry(2, 2);
    this.blackMaterial = new THREE.ShaderMaterial({ vertexShader: testVertex, fragmentShader: colorFragment,
      uniforms: { ...testUniforms(), u_color: { value: new THREE.Vector3(0, 0, 0) } }, depthTest: false, depthWrite: false });
    this.whiteMaterial = new THREE.ShaderMaterial({ vertexShader: testVertex, fragmentShader: colorFragment,
      uniforms: { ...testUniforms(), u_color: { value: new THREE.Vector3(1, 1, 1) } }, depthTest: true, depthWrite: false });
    this.restoreMaterial = new THREE.ShaderMaterial({ vertexShader: testVertex, fragmentShader: restoreFragment,
      uniforms: { ...testUniforms(), u_map: { value: this.tempMap } }, depthTest: false, depthWrite: false });
    // In the scene (three.js uploads its geometry there): the test runs before it is drawn, and drawing it (its own
    // material) restores the pixels. Opaque, so before the flare
    this.testMesh = new THREE.Mesh(this.testGeometry, this.restoreMaterial);
    this.testMesh.frustumCulled = false;
    this.testMesh.matrixAutoUpdate = false;
    this.testMesh.onBeforeRender = (renderer, scene, camera) => this.occlusionTest(renderer, camera);

    // Flare: instanced quads (corners 0..1)
    const quad = new THREE.InstancedBufferGeometry();
    quad.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], 3));
    quad.setIndex([0, 1, 2, 0, 2, 3]);
    this.geometry = quad;
    this.material = new THREE.ShaderMaterial({
      vertexShader: flareVertex, fragmentShader: flareFragment,
      uniforms: {
        u_sun: { value: new THREE.Vector2() }, u_pixel: { value: new THREE.Vector2() },
        u_occlusion: { value: this.occlusionMap }, u_atlas: { value: null },
        u_skyCube: { value: null }, u_skyReady: { value: false },
        u_sunDirection: { value: this.sunDirection }, u_tint: { value: this.tint },
        u_intensity: { value: 0 }, u_streakAlpha: { value: 0.08 },
      },
      blending: THREE.AdditiveBlending, // SRC_ALPHA, ONE
      transparent: true, depthTest: false, depthWrite: false,
    });
    this.mesh = new THREE.Mesh(quad, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.scene.add(this.testMesh, this.mesh);

    this._viewport = new THREE.Vector4();
    this._v = new THREE.Vector4();
    this._block = new THREE.Vector2();
    this.loading = null;
  }

  async loadAtlas() {
    const names = Object.keys(SPRITES);
    const images = await Promise.all(names.map(n => new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = new URL('./flare/' + SPRITES[n][0], import.meta.url).href;
    })));
    const canvas = document.createElement('canvas');
    canvas.width = ATLAS_W; canvas.height = ATLAS_H;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, ATLAS_W, ATLAS_H);
    const rects = {};
    names.forEach((n, i) => {
      const [, cx, cy, cell] = SPRITES[n], img = images[i];
      const s = Math.min(img.width, cell), ox = cx + (cell - s) / 2, oy = cy + (cell - s) / 2;
      ctx.drawImage(img, ox, oy, s, s);
      // Trim: bounding box of the texels brighter than TRIM, with a texel of margin
      const data = ctx.getImageData(ox, oy, s, s).data;
      let x0 = s, y0 = s, x1 = -1, y1 = -1;
      for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) {
        const p = (y * s + x) * 4;
        if (Math.max(data[p], data[p + 1], data[p + 2]) > TRIM) {
          if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        }
      }
      if (x1 < 0) { x0 = y0 = 0; x1 = y1 = s - 1; }
      x0 = Math.max(0, x0 - 1); y0 = Math.max(0, y0 - 1); x1 = Math.min(s, x1 + 2); y1 = Math.min(s, y1 + 2);
      rects[n] = {
        quad: [x0 / s - 0.5, 0.5 - y1 / s, x1 / s - 0.5, 0.5 - y0 / s],
        uv: [(ox + x0) / ATLAS_W, 1 - (oy + y1) / ATLAS_H, (ox + x1) / ATLAS_W, 1 - (oy + y0) / ATLAS_H],
      };
    });
    this.rects = rects;

    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.NoColorSpace; // Added in display values, as the original
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    this.material.uniforms.u_atlas.value = texture;

    const n = FLARE_ELEMENTS.length;
    const flare = new Float32Array(n * 4), color = new Float32Array(n * 4), quad = new Float32Array(n * 4), uv = new Float32Array(n * 4);
    FLARE_ELEMENTS.forEach(([name, size, displacement, c], i) => {
      flare.set([size, displacement, c[3] == null ? 1 : 0, 0], i * 4);
      color.set([c[0], c[1], c[2], c[3] ?? 0], i * 4);
      quad.set(rects[name].quad, i * 4);
      uv.set(rects[name].uv, i * 4);
    });
    const g = this.geometry;
    g.setAttribute('aFlare', new THREE.InstancedBufferAttribute(flare, 4));
    g.setAttribute('aColor', new THREE.InstancedBufferAttribute(color, 4));
    g.setAttribute('aQuad', new THREE.InstancedBufferAttribute(quad, 4));
    g.setAttribute('aUv', new THREE.InstancedBufferAttribute(uv, 4));
    g.instanceCount = n;
    this.ready = true;
  }

  // Area of the quads at the reference size (px^2): the fill of the flare when all of it is on screen
  fillArea() {
    if (!this.rects) return 0;
    return FLARE_ELEMENTS.reduce((sum, [name, size]) => {
      const q = this.rects[name].quad;
      return sum + (q[2] - q[0]) * (q[3] - q[1]) * size * size;
    }, 0);
  }

  setSkyCube(texture) {
    this.material.uniforms.u_skyCube.value = texture;
    this.material.uniforms.u_skyReady.value = !!texture;
  }

  // direction: towards the sun (scene frame); transmittance: of the atmosphere towards it (rgb)
  setSun(direction, transmittance) {
    this.sunDirection.fromArray(direction);
    const m = Math.max(...transmittance, 1e-9);
    // Colour of the sun after the atmosphere, softened (the sun itself is saturated white in the image)
    this.tint.set(...transmittance.map(t => Math.sqrt(Math.max(t, 0) / m)));
    // Streak: stronger near the horizon, as the original near the limb of the globe (there with the angle between
    // the camera and the sun seen from the centre of the Earth; here 1 - 2 sin(elevation))
    const f = Math.pow(Math.max(0, 1.06 - 2 * direction[1]), 10);
    this.material.uniforms.u_streakAlpha.value = 0.2 * f + 0.08;
  }

  // After the scene, with its depth buffer. allowed: false under the water
  render(camera, allowed = true) {
    this.drawn = false;
    if (!this.enabled || !this.qualityOn || !allowed || !camera.isPerspectiveCamera) return;
    if (!this.ready) { // First use: load the sprites
      if (!this.loading) this.loading = this.loadAtlas().catch(e => console.warn('Lens flare: no sprites', e));
      return;
    }
    const d = this.sunDirection;
    if (d.y < 0) return; // Centre of the sun below the horizon
    // Sun in clip space (a direction: w = 0 in view space)
    const v = this._v.set(d.x, d.y, d.z, 0).applyMatrix4(camera.matrixWorldInverse);
    if (v.z >= 0) return; // Behind
    v.w = 1; v.applyMatrix4(camera.projectionMatrix);
    // (w = 1 above adds the translation of the projection, none for a perspective matrix: x, y and w are right)
    const x = v.x / v.w, y = v.y / v.w;
    if (Math.abs(x) > 1 || Math.abs(y) > 1) return; // Out of the view
    const u = this.material.uniforms;
    u.u_sun.value.set(x, y);
    u.u_intensity.value = 1;
    this._sunNDC = [x, y];

    const r = this.renderer, autoClear = r.autoClear;
    r.autoClear = false;
    r.render(this.scene, camera);
    r.autoClear = autoClear;
  }

  // Inside render(), before the test mesh is drawn: the viewport and the depth buffer of the scene are bound
  occlusionTest(renderer, camera) {
    const vp = renderer.getCurrentViewport(this._viewport);
    const [x, y] = this._sunNDC;
    const u = this.material.uniforms;
    u.u_pixel.value.set(2 / vp.z, 2 / vp.w).multiplyScalar(vp.w / REFERENCE_HEIGHT);
    // Pixel of the centre of the sun (the block of TEST_SIZE px around it), inside the view
    const h = Math.floor(TEST_SIZE / 2);
    const bx = Math.floor(vp.x + (x * 0.5 + 0.5) * vp.z) - h, by = Math.floor(vp.y + (y * 0.5 + 0.5) * vp.w) - h;
    if (bx < vp.x || by < vp.y || bx > vp.x + vp.z - TEST_SIZE || by > vp.y + vp.w - TEST_SIZE) {
      u.u_intensity.value = 0;
      this.restoreMaterial.uniforms.u_half.value.set(0, 0); // Nothing to restore
      return;
    }
    const block = this._block.set(bx, by);
    const center = [((bx - vp.x + TEST_SIZE / 2) / vp.z) * 2 - 1, ((by - vp.y + TEST_SIZE / 2) / vp.w) * 2 - 1];
    const half = [TEST_SIZE / vp.z, TEST_SIZE / vp.w];
    for (const m of [this.blackMaterial, this.whiteMaterial, this.restoreMaterial]) {
      m.uniforms.u_center.value.fromArray(center);
      m.uniforms.u_half.value.fromArray(half);
    }
    renderer.copyFramebufferToTexture(this.tempMap, block);
    renderer.renderBufferDirect(camera, null, this.testGeometry, this.blackMaterial, this.testMesh, null);
    renderer.renderBufferDirect(camera, null, this.testGeometry, this.whiteMaterial, this.testMesh, null);
    renderer.copyFramebufferToTexture(this.occlusionMap, block);
    // Then three.js draws the test mesh with the restore material
    this.drawn = true;
  }

  dispose() {
    this.geometry.dispose();
    this.testGeometry.dispose();
    for (const m of [this.material, this.blackMaterial, this.whiteMaterial, this.restoreMaterial]) m.dispose();
    this.tempMap.dispose();
    this.occlusionMap.dispose();
    if (this.material.uniforms.u_atlas.value) this.material.uniforms.u_atlas.value.dispose();
  }
}

export { LensFlare };
