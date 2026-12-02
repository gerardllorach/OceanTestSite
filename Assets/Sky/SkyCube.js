// Sky cube: the radiance of the sky (atmosphere, night sky glow, and the clouds of Clouds.js when present) rendered
// into an HDR cube map. The background (SkyEntity.js) and the water (sky reflections, ambient light) read it.
//
// The sky changes slowly (the sun moves 0.25° a minute, the clouds drift), so the cube is not rendered every frame:
// a refresh is requested when something moved enough, and then rendered a few faces per frame (time slicing) into a
// back buffer. When the six faces are done, the buffers swap and the mipmaps (blurred sky for rough water) are built.
// All the faces of a refresh use the same snapshot of the uniforms, so the cube is never a mix of two states.
//
// Pre-exposure: the radiance is stored times the exposure of the moment of the render (u_preExposure), so that the
// half floats keep their precision from day (radiance ~1) to night (~1e-7). The readers multiply by
// exposure / preExposure (~1).
//
// Alpha: transmittance of the clouds towards that direction (1 without clouds), so that the sun, the moon and the
// stars drawn on top are hidden behind the clouds.

import * as THREE from 'three';
import { ATMOSPHERE_GLSL, MULTISCATTERING_GLSL } from './Atmosphere.js';

const vertex = /* glsl */`
  varying vec3 vDir;
  void main() {
    vDir = position; // Unit box around the cube camera, at the origin
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

// Radiance of the clear sky seen from the observer in direction d: ray march through the atmosphere (Hillaire 2020),
// lit by the sun and the moon (single scattering through the transmittance, multiple scattering from its lookup)
export const SKY_RADIANCE_GLSL = /* glsl */`
  uniform vec3 u_sunDirection;
  uniform vec3 u_sunE;          // Irradiance at the top of the atmosphere
  uniform vec3 u_moonDirection;
  uniform vec3 u_moonE;
  uniform float u_observerHeight; // km
  uniform vec3 u_nightRadiance;   // Airglow and unresolved stars
  uniform float u_preExposure;

  vec3 lightScattering(vec3 d, vec3 s, vec3 E, float r, vec3 up, Medium m) {
    float muS = dot(up, s);
    float nu = dot(d, s);
    vec3 Ts = transmittanceToTop(r, muS) * planetShadow(r, muS);
    return E * (Ts * (m.scatR * rayleighPhase(nu) + m.scatM * miePhase(nu))
      + multiScattering(r, muS) * (m.scatR + vec3(m.scatM)));
  }

  // Radiance along d up to distance tLimit (km; < 0: to the end of the atmosphere or the ground). T: transmittance
  // of the path (aerial perspective of what is behind)
  vec3 atmosphereRadiance(vec3 d, float tLimit, out vec3 T) {
    vec3 ro = vec3(0.0, BOTTOM_RADIUS + u_observerHeight, 0.0);
    float tG = raySphere(ro, d, BOTTOM_RADIUS);
    float tT = raySphere(ro, d, TOP_RADIUS);
    float tMax = tG > 0.0 ? tG : tT;
    if (tLimit > 0.0) tMax = min(tMax, tLimit);
    bool moonUp = u_moonDirection.y > -0.3 && max(u_moonE.r, max(u_moonE.g, u_moonE.b)) > 0.0;
    const int STEPS = 40;
    vec3 L = vec3(0.0);
    T = vec3(1.0);
    float tPrev = 0.0;
    for (int i = 0; i < STEPS; i++) {
      // Quadratic distribution: short steps near the observer, where the air is dense
      float x1 = (float(i) + 1.0) / float(STEPS);
      float t1 = tMax * x1 * x1;
      float dt = t1 - tPrev;
      float ts = tPrev + 0.5 * dt;
      tPrev = t1;
      vec3 p = ro + d * ts;
      float r = length(p);
      vec3 up = p / r;
      Medium m = mediumAt(r - BOTTOM_RADIUS);
      vec3 S = lightScattering(d, u_sunDirection, u_sunE, r, up, m);
      #ifdef CLOUDS
      S *= cloudShadow(p); // Crepuscular rays: the air in the shadow of the clouds is not lit by the sun
      #endif
      if (moonUp) S += lightScattering(d, u_moonDirection, u_moonE, r, up, m);
      vec3 ext = max(m.extinction, vec3(1e-9));
      vec3 Ti = exp(-m.extinction * dt);
      L += T * (S - S * Ti) / ext;
      T *= Ti;
    }
    return L;
  }

  vec3 clearSkyRadiance(vec3 d) {
    vec3 T;
    vec3 L = atmosphereRadiance(d, -1.0, T);
    // Night sky glow: brighter towards the horizon (longer path through the glowing layer, van Rhijn), dimmed by the
    // air in front of it
    float h = clamp(d.y, 0.0, 1.0);
    L += u_nightRadiance * mix(2.0, 1.0, sqrt(h)) * (d.y > 0.0 ? mix(T, vec3(1.0), 0.5) : vec3(0.3));
    return L;
  }
`;

const fragment = /* glsl */`
  precision highp float;
  uniform sampler2D u_transmittanceLUT;
  uniform sampler2D u_multiScatteringLUT;
  ${ATMOSPHERE_GLSL}
  ${MULTISCATTERING_GLSL}
  ${SKY_RADIANCE_GLSL}
  varying vec3 vDir;
  void main() {
    vec3 d = normalize(vDir);
    gl_FragColor = vec4(clearSkyRadiance(d) * u_preExposure, 1.0);
  }
`;

const UNIFORM_NAMES = ['u_sunDirection', 'u_sunE', 'u_moonDirection', 'u_moonE', 'u_observerHeight', 'u_nightRadiance',
  'u_preExposure'];

export class SkyCube {
  // size: texels per face side. facesPerFrame: faces rendered each frame while refreshing (6: all at once)
  constructor(renderer, atmosphere, { size = 256, facesPerFrame = 2 } = {}) {
    this.renderer = renderer;
    this.size = size;
    this.facesPerFrame = facesPerFrame;
    this.createTargets(size);

    // State to render (set by setState) and the snapshot the current refresh uses
    this.state = {
      u_sunDirection: new THREE.Vector3(0, 1, 0), u_sunE: new THREE.Vector3(), u_moonDirection: new THREE.Vector3(0, -1, 0),
      u_moonE: new THREE.Vector3(), u_observerHeight: 0.005, u_nightRadiance: new THREE.Vector3(), u_preExposure: 1,
    };
    this.preExposure = 1; // Of the finished cube
    this.material = new THREE.ShaderMaterial({
      vertexShader: vertex, fragmentShader: fragment, side: THREE.BackSide, depthTest: false, depthWrite: false,
      uniforms: {
        u_transmittanceLUT: { value: atmosphere.transmittanceLUT },
        u_multiScatteringLUT: { value: atmosphere.multiScatteringLUT },
        u_sunDirection: { value: new THREE.Vector3(0, 1, 0) }, u_sunE: { value: new THREE.Vector3() },
        u_moonDirection: { value: new THREE.Vector3(0, -1, 0) }, u_moonE: { value: new THREE.Vector3() },
        u_observerHeight: { value: 0.005 }, u_nightRadiance: { value: new THREE.Vector3() },
        u_preExposure: { value: 1 },
      },
    });
    this.scene = new THREE.Scene();
    const box = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), this.material);
    box.frustumCulled = false;
    this.scene.add(box);
    this.cubeCamera = new THREE.CubeCamera(0.1, 10, null);
    this.cubeCamera.coordinateSystem = renderer.coordinateSystem;
    this.cubeCamera.updateCoordinateSystem();
    this.cubeCamera.updateMatrixWorld(true);

    this.dirty = true;
    this.nextFace = -1; // -1: not refreshing
    this.onReady = null; // callback(texture) after each swap
  }

  createTargets(size) {
    if (this.targets) for (const t of this.targets) t.dispose();
    this.size = size;
    const makeTarget = () => new THREE.WebGLCubeRenderTarget(size, {
      type: THREE.HalfFloatType, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter,
      magFilter: THREE.LinearFilter, depthBuffer: false });
    this.targets = [makeTarget(), makeTarget()];
    this.front = 0; // targets[front] is the finished cube
    this.texture = null;
    this.nextFace = -1;
    this.dirty = true;
  }

  // New resolution: the next refresh renders at once (until then, no cube)
  setSize(size) {
    if (size == this.size) return;
    this.createTargets(size);
    if (this.onReady) this.onReady(null);
  }

  // Sky to render: {sunDirection, sunE, moonDirection, moonE (arrays or Vector3), observerHeight (km), nightRadiance,
  // preExposure}
  setState(s) {
    const st = this.state;
    const v = (dst, src) => Array.isArray(src) ? dst.fromArray(src) : dst.copy(src);
    if (s.sunDirection) v(st.u_sunDirection, s.sunDirection);
    if (s.sunE) v(st.u_sunE, s.sunE);
    if (s.moonDirection) v(st.u_moonDirection, s.moonDirection);
    if (s.moonE) v(st.u_moonE, s.moonE);
    if (s.nightRadiance) v(st.u_nightRadiance, s.nightRadiance);
    if (s.observerHeight != null) st.u_observerHeight = s.observerHeight;
    if (s.preExposure != null) st.u_preExposure = s.preExposure;
    this.dirty = true;
  }

  // Extra uniforms and shader of the clouds (Clouds.js): replaces the fragment shader
  setMaterial(fragmentShader, uniforms) {
    this.material.fragmentShader = fragmentShader;
    Object.assign(this.material.uniforms, uniforms);
    this.material.needsUpdate = true;
    this.dirty = true;
  }

  requestUpdate() { this.dirty = true; }

  // Renders the next faces. immediate: the whole cube now (first frame, recording)
  update(immediate = false) {
    if (this.nextFace < 0) {
      if (!this.dirty) return false;
      this.dirty = false;
      this.nextFace = 0;
      const u = this.material.uniforms;
      for (const name of UNIFORM_NAMES) {
        const value = this.state[name];
        if (value && value.isVector3) u[name].value.copy(value); else u[name].value = value;
      }
      if (this.onBeforeRefresh) this.onBeforeRefresh(u);
    }
    const back = this.targets[1 - this.front];
    const renderer = this.renderer;
    const cameras = this.cubeCamera.children;
    const previousTarget = renderer.getRenderTarget();
    const previousFace = renderer.getActiveCubeFace(), previousMip = renderer.getActiveMipmapLevel();
    const xr = renderer.xr.enabled;
    renderer.xr.enabled = false;
    const end = immediate ? 6 : Math.min(6, this.nextFace + this.facesPerFrame);
    for (let face = this.nextFace; face < end; face++) {
      // The mipmaps are built after the last face only
      back.texture.mipmapsAutoUpdate = face == 5;
      renderer.setRenderTarget(back, face);
      renderer.render(this.scene, cameras[face]);
    }
    back.texture.mipmapsAutoUpdate = true;
    renderer.setRenderTarget(previousTarget, previousFace, previousMip);
    renderer.xr.enabled = xr;
    this.nextFace = end;
    if (end < 6) return false;
    // Swap
    this.nextFace = -1;
    this.front = 1 - this.front;
    this.texture = this.targets[this.front].texture;
    this.preExposure = this.material.uniforms.u_preExposure.value;
    if (this.onReady) this.onReady(this.texture);
    return true;
  }

  // Angle of a texel of the base level (rad): the ocean picks the mip level of rough reflections from it
  get texelAngle() { return Math.PI / 2 / this.size; }

  dispose() {
    for (const t of this.targets) t.dispose();
    this.material.dispose();
  }
}
