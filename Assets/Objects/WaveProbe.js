import * as THREE from 'three';
import { FOAM_STATE_GLSL, FOAM_DISPLACEMENT_GLSL } from '/SeaStateVirtualLab/Assets/Ocean/OceanShaderChunks.js';
import { FFTOcean } from '/SeaStateVirtualLab/Assets/Ocean/FFTOcean.js';

// SEA SURFACE AT A FEW POINTS, FOR THE FLOATING OBJECTS (Assets/Objects)
//
// The surface the objects float on is the one the ocean draws: the discrete Gerstner waves, chained as in the vertex
// shader (OceanProjectedGridShader.js), plus the FFT sea, damped where its crests have broken (OceanShaderChunks.js).
// The FFT sea only exists on the GPU, so the surface is evaluated there, in a tiny pass (one texel per probe and per
// output row) that reuses the uniforms of the ocean material. The result is read back asynchronously (pixel buffer +
// fence): the GPU never stalls, and the objects see the surface one or two frames late. The dynamics of the objects
// (FloatingBody.js, Ragdoll.js) are a handful of numbers per object and run on the CPU: moving them into a shader would
// need state textures and gain nothing.
// Without the FFT sea (quality 'low': only Gerstner waves) the same surface is evaluated on the CPU, with no latency
// and no GPU work.
//
// A probe is {x, z, footprint, world}:
//  - world false (Lagrangian): (x, z) is the rest position of a surface particle. The result is where that particle
//    is now: a floating body anchored to it follows the orbital motion of the waves and stays around its anchor.
//  - world true (Eulerian): (x, z) is a point in the scene; the result is the surface right above or below it (the rest
//    position is found by fixed-point iteration, rest = x - D(rest)).
//  - footprint (m): the surface is averaged over about this width, the size of the hull. Waves shorter than the hull
//    hardly move it: the FFT sea is read from the mip of that size, and each Gerstner wave is scaled by the mean of a
//    cosine over a disc of that diameter, 2 J1(kR) / (kR) ~ exp(-(kR)^2 / 8).
//
// Each result: position (x, y, z) of the surface point; normal of the surface over the footprint; breaking (0..1, a
// crest is breaking or collapsing here, Foam.js); breakerScale (0..1: breakers of scale 0..3, i.e. of wavelength
// lambda0 .. 8 lambda0).

export const MAX_PROBES = 64;

const vertexShader = /* glsl */`
  void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

const fragmentShader = /* glsl */`
  #define PI 3.141592653589793
  precision highp float;

  uniform vec4 u_probes[${MAX_PROBES}]; // (x, z, footprint, world)

  // Ocean material uniforms (shared objects: always in sync with what is drawn)
  uniform float u_time;
  uniform vec2 u_imgSize;
  uniform int u_numWaves;
  uniform sampler2D u_paramsTexture;
  uniform float u_maxEncodedWaveHeight;
  uniform float u_maxEncodedPeriod;
  uniform bool u_fftEnabled;
  uniform sampler2D u_fftDisplacement;
  uniform float u_fftSize;
  uniform float u_fftN;
  uniform bool u_foamEnabled;
  uniform sampler2D u_foam;
  uniform sampler2D u_foamCollapse;
  uniform float u_collapseStrength;
  uniform float u_trailDamping;
  uniform float u_foamRadiusLod;
  uniform float u_foamSurge;
  uniform vec2 u_seaDirection;

${FOAM_STATE_GLSL}
${FOAM_DISPLACEMENT_GLSL}

  // One discrete wave (GerstnerWave() in OceanProjectedGridShader.js), averaged over a disc of radius R
  vec3 gerstner(vec4 p, vec3 pos, float R) {
    float T = max(p.x, 0.1);
    float k = 4.0 * PI * PI / (T * T * 9.8);
    float kR = k * R;
    float amplitude = 0.5 * p.y * exp(-0.125 * kR * kR);
    vec2 dir = vec2(sin(-p.z), cos(-p.z));
    float f = k * (dot(dir, pos.xz) - sqrt(9.8 / k) * u_time) + p.w;
    return vec3(dir.x * amplitude * cos(f), amplitude * sin(f), dir.y * amplitude * cos(f));
  }

  // Position of the surface particle of rest position xz, averaged over a footprint
  vec3 surfacePoint(vec2 xz, float footprint) {
    vec3 p = vec3(xz.x, 0.0, xz.y);
    int numTexels = int(u_imgSize.x * u_imgSize.y);
    for (int n = 0; n < 1024; n++) {
      if (n >= u_numWaves || n >= numTexels) break;
      int i = n % int(u_imgSize.x);
      int j = n / int(u_imgSize.x);
      vec4 params = texture2D(u_paramsTexture, vec2((float(i) + 0.5) / u_imgSize.x, (float(j) + 0.5) / u_imgSize.y));
      params.x *= u_maxEncodedPeriod;
      params.y *= u_maxEncodedWaveHeight;
      params.z *= 2.0 * PI;
      params.w *= 2.0 * PI;
      p += gerstner(params, p, 0.5 * footprint);
    }
    if (u_fftEnabled) {
      vec2 uv = xz / u_fftSize + 0.5 / u_fftN;
      float lod = clamp(log2(max(footprint, 1e-3) * u_fftN / u_fftSize), 0.0, log2(u_fftN));
      vec3 d = textureLod(u_fftDisplacement, uv, lod).xyz;
      if (u_foamEnabled) d = dampedSeaDisplacement(d, uv, lod);
      p += d;
    }
    return p;
  }

  void main() {
    int index = int(gl_FragCoord.x);
    vec4 probe = u_probes[index];
    float footprint = max(probe.z, 0.05);
    vec2 rest = probe.xy;
    if (probe.w > 0.5) {
      // Rest position of the particle that is now above (x, z)
      for (int it = 0; it < 4; it++) rest += probe.xy - surfacePoint(rest, footprint).xz;
    }
    vec3 P = surfacePoint(rest, footprint);
    // Breaking crests (Foam.js state: foam, breaking, bubbles, foam x scale; collapse of each scale)
    float breaking = 0.0, scale = 0.0;
    if (u_foamEnabled) {
      vec2 uv = rest / u_fftSize + 0.5 / u_fftN;
      float lod = clamp(log2(max(footprint, 1e-3) * u_fftN / u_fftSize), 0.0, log2(u_fftN));
      vec4 state = textureLod(u_foam, uv, lod);
      breaking = clamp(max(state.g, foamCollapse(uv, lod)), 0.0, 1.0);
      scale = foamScaleOf(state);
    }
    if (gl_FragCoord.y < 1.0) {
      gl_FragColor = vec4(P, breaking);
    } else {
      // Normal of the surface over the footprint (finite differences at half the footprint)
      float e = max(0.5 * footprint, 0.05);
      vec3 Px = surfacePoint(rest + vec2(e, 0.0), footprint);
      vec3 Pz = surfacePoint(rest + vec2(0.0, e), footprint);
      gl_FragColor = vec4(normalize(cross(Pz - P, Px - P)), scale);
    }
  }
`;

const SHARED_UNIFORMS = ['u_time', 'u_imgSize', 'u_numWaves', 'u_paramsTexture', 'u_maxEncodedWaveHeight',
  'u_maxEncodedPeriod', 'u_fftEnabled', 'u_fftDisplacement', 'u_fftSize', 'u_fftN', 'u_foamEnabled', 'u_foam',
  'u_foamCollapse', 'u_collapseStrength', 'u_trailDamping', 'u_foamRadiusLod', 'u_foamSurge', 'u_seaDirection'];

const G = 9.8;
const DEG2RAD = Math.PI / 180;


class WaveProbe {

  // Probes asked for in this frame, and the results of the last readback
  count = 0;
  probes = new Float32Array(MAX_PROBES * 4);
  results = new Float32Array(MAX_PROBES * 8);
  resultInputs = new Float32Array(MAX_PROBES * 4); // The probes that gave `results` (x, z, footprint, world)
  resultCount = 0;
  resultTime = -1;      // Ocean time of the surface in `results`
  resultVersion = 0;    // +1 at each new result
  resultTag = null;     // Tag of the run that produced `results` (the object that asked for them)
  pending = false;      // A readback is in flight
  // true while recording frames: the loop does not yield to the browser, so the readback must be synchronous
  synchronous = false;

  constructor(renderer, ocean) {
    this.renderer = renderer;
    this.ocean = ocean;
    this.gpuSupported = FFTOcean.isSupported(renderer, false); // Float render targets (readable as float)

    const oceanUniforms = ocean.oceanTile.material.uniforms;
    const uniforms = { u_probes: { value: Array.from({ length: MAX_PROBES }, () => new THREE.Vector4()) } };
    SHARED_UNIFORMS.forEach(name => uniforms[name] = oceanUniforms[name]);
    this.material = new THREE.ShaderMaterial({ uniforms, vertexShader, fragmentShader, depthTest: false, depthWrite: false });
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material);
    this.quad.frustumCulled = false;
    this.scene = new THREE.Scene();
    this.scene.add(this.quad);
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    if (this.gpuSupported) {
      this.target = new THREE.WebGLRenderTarget(MAX_PROBES, 2, { type: THREE.FloatType, format: THREE.RGBAFormat,
        minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false, stencilBuffer: false,
        generateMipmaps: false });
      this.readBuffer = new Float32Array(MAX_PROBES * 2 * 4);
    }
  }

  // PROBES OF THIS FRAME
  begin() {
    this.count = 0;
  }
  // Returns the index of the probe (its result is at the same index), or -1 when there is no room
  add(x, z, footprint, world = false) {
    if (this.count >= MAX_PROBES) return -1;
    const i = this.count++;
    this.probes.set([x, z, footprint, world ? 1 : 0], i * 4);
    return i;
  }

  // The FFT sea is drawn: only the GPU knows the surface
  usesGPU() {
    const u = this.ocean.oceanTile.material.uniforms;
    return this.gpuSupported && u.u_fftEnabled.value;
  }

  // Evaluate the probes of this frame (after the ocean update). On the GPU the results arrive a frame or two later;
  // until then `results` keeps the previous ones. tag: identifies who asked (results of another tag are not theirs)
  run(tag = null) {
    if (this.count == 0) return;
    if (!this.usesGPU()) return this.runCPU(tag);
    if (this.pending && !this.synchronous) return;
    const u = this.material.uniforms.u_probes.value;
    for (let i = 0; i < this.count; i++) u[i].fromArray(this.probes, i * 4);
    const count = this.count, time = this.ocean.time, renderer = this.renderer;
    const inputs = this.probes.slice(0, count * 4);
    const previous = renderer.getRenderTarget();
    renderer.setRenderTarget(this.target);
    renderer.render(this.scene, this.camera);
    renderer.setRenderTarget(previous);
    if (this.synchronous) {
      renderer.readRenderTargetPixels(this.target, 0, 0, MAX_PROBES, 2, this.readBuffer);
      this.store(this.readBuffer, count, time, tag, inputs);
      return;
    }
    this.pending = true;
    renderer.readRenderTargetPixelsAsync(this.target, 0, 0, MAX_PROBES, 2, this.readBuffer)
      .then(buffer => this.store(buffer, count, time, tag, inputs))
      .catch(e => { console.warn('WaveProbe: readback failed, using the CPU (Gerstner waves only)', e); this.gpuSupported = false; })
      .finally(() => { this.pending = false; });
  }

  // Readback rows (row 0: position and breaking; row 1: normal and breaker scale) into results: 8 floats per probe
  store(buffer, count, time, tag, inputs) {
    this.resultInputs.set(inputs);
    for (let i = 0; i < count; i++) {
      for (let c = 0; c < 4; c++) {
        this.results[i * 8 + c] = buffer[i * 4 + c];
        this.results[i * 8 + 4 + c] = buffer[(MAX_PROBES + i) * 4 + c];
      }
    }
    this.resultCount = count;
    this.resultTime = time;
    this.resultTag = tag;
    this.resultVersion++;
  }

  // CPU: the Gerstner waves of the ocean (the same chain as the shader, see Assets/Scripts/OceanAnalysis/gerstner.js)
  runCPU(tag) {
    this.resultInputs.set(this.probes.subarray(0, this.count * 4));
    const params = this.ocean.oceanParams, time = this.ocean.time;
    const n = Math.min(params.numWaves, 1024);
    if (!this.waves || this.waves.length != n) this.waves = Array.from({ length: n }, () => ({}));
    for (let i = 0; i < n; i++) {
      const T = Math.max(params.wavePeriods[i], 0.1), k = 4 * Math.PI * Math.PI / (T * T * G);
      const dir = (((params.waveDirections[i] % 360) + 360) % 360) * DEG2RAD;
      Object.assign(this.waves[i], { k, a: Math.abs(params.waveHeights[i]) / 2, c: Math.sqrt(G / k),
        dx: Math.sin(-dir), dz: Math.cos(-dir), phase: ((((params.wavePhases[i] || 0) % 360) + 360) % 360) * DEG2RAD });
    }
    const P = [0, 0, 0], Px = [0, 0, 0], Pz = [0, 0, 0];
    for (let i = 0; i < this.count; i++) {
      const x = this.probes[i * 4], z = this.probes[i * 4 + 1], footprint = Math.max(this.probes[i * 4 + 2], 0.05);
      let rx = x, rz = z;
      if (this.probes[i * 4 + 3] > 0.5) {
        for (let it = 0; it < 4; it++) {
          this.surfacePointCPU(P, rx, rz, footprint, time);
          rx += x - P[0]; rz += z - P[2];
        }
      }
      this.surfacePointCPU(P, rx, rz, footprint, time);
      const e = Math.max(0.5 * footprint, 0.05);
      this.surfacePointCPU(Px, rx + e, rz, footprint, time);
      this.surfacePointCPU(Pz, rx, rz + e, footprint, time);
      // normal = (Pz - P) x (Px - P)
      const ax = Pz[0] - P[0], ay = Pz[1] - P[1], az = Pz[2] - P[2];
      const bx = Px[0] - P[0], by = Px[1] - P[1], bz = Px[2] - P[2];
      let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
      const len = Math.hypot(nx, ny, nz) || 1;
      this.results.set([P[0], P[1], P[2], 0, nx / len, ny / len, nz / len, 0], i * 8);
    }
    this.resultCount = this.count;
    this.resultTime = time;
    this.resultTag = tag;
    this.resultVersion++;
  }

  surfacePointCPU(out, x, z, footprint, time) {
    out[0] = x; out[1] = 0; out[2] = z;
    const R = 0.5 * footprint;
    for (const w of this.waves) {
      const kR = w.k * R;
      const a = w.a * Math.exp(-0.125 * kR * kR);
      const f = w.k * (w.dx * out[0] + w.dz * out[2] - w.c * time) + w.phase;
      const cf = Math.cos(f);
      out[0] += w.dx * a * cf;
      out[1] += a * Math.sin(f);
      out[2] += w.dz * a * cf;
    }
    return out;
  }

  // Result i: {x, y, z, breaking, nx, ny, nz, scale, restX, restZ (the probe's own x, z)}, or null if there is none yet
  get(i, out = {}) {
    if (i < 0 || i >= this.resultCount) return null;
    const r = this.results, o = i * 8;
    out.x = r[o]; out.y = r[o + 1]; out.z = r[o + 2]; out.breaking = r[o + 3];
    out.nx = r[o + 4]; out.ny = r[o + 5]; out.nz = r[o + 6]; out.scale = r[o + 7];
    out.restX = this.resultInputs[i * 4]; out.restZ = this.resultInputs[i * 4 + 1];
    return out;
  }

  dispose() {
    this.target && this.target.dispose();
    this.material.dispose();
    this.quad.geometry.dispose();
  }
}

export { WaveProbe };
