// Sky of the scene: a physically based atmosphere (Atmosphere.js, SkyCube.js) lit by the sun and the moon where they
// really are, seen from a place at a time (SkyState.js), with the stars, the planets and the moon's phase.
//
// - Clock: live (now), or a fixed date, advancing at `speed` times real time (time-lapse).
// - Mode 'real': the sun follows the clock. Mode 'manual': the sun is set by hand (Environment panel arc), the moon
//   and the stars still follow the clock.
// - Background: drawn per pixel behind everything (sky cube + the sun and moon discs, sharp at any resolution); the
//   stars and the planets are points. Tone mapping as the ocean's: 1 - exp(-L * exposure).
// - The sky cube is also the water's reflection and ambient light (onSkyCube).

import * as THREE from 'three';
import { UNDERWATER_GLSL } from '/SeaStateVirtualLab/Assets/Ocean/Underwater.js';
import * as SkyState from './SkyState.js';
import { Atmosphere, ATMOSPHERE_GLSL, MULTISCATTERING_GLSL, SUN_E, SUN_ANGULAR_RADIUS, MOON_ANGULAR_RADIUS } from './Atmosphere.js';
import { SkyCube, SKY_RADIANCE_GLSL } from './SkyCube.js';
import { Clouds } from './Clouds.js';
import { LensFlare } from './LensFlare.js';

export const DEFAULT_SKY_SETTINGS = {
  mode: 'real',            // 'real' | 'manual'
  lat: SkyState.DEFAULT_LOCATION.lat,
  lon: SkyState.DEFAULT_LOCATION.lon,
  locationName: SkyState.DEFAULT_LOCATION.name,
  live: true,              // Follow the clock (now)
  speed: 1,                // Time-lapse factor
};

// Recompute the astronomy at most this often (ms of sky time) when the clock runs at real speed
const RECOMPUTE_MS = 1000;
// Re-render the sky cube when the sun or the moon moved more than this (rad)
const CUBE_ANGLE_STEP = 2e-4;

const hdrGLSL = /* glsl */`vec3 hdr(vec3 c) { return 1.0 - exp(-c); }`;

// BACKGROUND
const backgroundVertex = /* glsl */`
  varying vec3 vDir;
  void main() {
    vDir = position;
    // Direction only (at infinity), on the far plane
    vec4 p = projectionMatrix * vec4(mat3(viewMatrix) * position, 1.0);
    gl_Position = p.xyww;
  }
`;

const backgroundFragment = /* glsl */`
  precision highp float;
  uniform samplerCube u_skyCube;   // Pre-exposed radiance (SkyCube.js)
  uniform bool u_skyReady;
  uniform float u_skyExposure;     // Current exposure / exposure of the cube
  uniform vec3 u_skyZenith;        // Gradient until the cube is ready (radiance)
  uniform vec3 u_skyHorizon;
  uniform float u_exposure;
  uniform vec3 u_sunDirection;
  uniform vec3 u_sunDiscRadiance;  // Centre of the disc, after the atmosphere
  uniform vec3 u_moonDirection;
  uniform vec3 u_moonLight;        // Sun irradiance on the moon, dimmed by our atmosphere towards the moon
  uniform sampler2D u_moonTexture;
  uniform bool u_moonTextureReady;
  uniform vec3 u_celestialNorth;
  uniform vec2 u_moonLibration;    // rad (elon, elat)
  uniform float u_earthshine;
  varying vec3 vDir;
  ${hdrGLSL}
  ${UNDERWATER_GLSL}
  const float PI = 3.14159265359;
  const float SUN_R = ${SUN_ANGULAR_RADIUS.toFixed(7)};
  const float MOON_R = ${MOON_ANGULAR_RADIUS.toFixed(7)};
  // Moon reflectance (Lommel-Seeliger): the mean radiance of the full moon is ~0.0375 of the sun's irradiance
  // (magnitude -12.7 over the solid angle of the disc), with the texture's mean albedo ~0.25 (linear)
  const float MOON_K = 0.3;

  // Angle between two unit vectors, precise for small angles
  float angleBetween(vec3 a, vec3 b) { return 2.0 * asin(clamp(0.5 * length(a - b), 0.0, 1.0)); }

  void main() {
    vec3 d = normalize(vDir);
    // Under the water (Assets/Ocean/Underwater.js): water all around, the sea's underside covers it upwards
    if (u_uwOn) {
      vec3 amb = u_skyReady ? textureLod(u_skyCube, vec3(0.0, 1.0, 0.0), 8.0).rgb * u_skyExposure
        : mix(u_skyHorizon, u_skyZenith, 0.5) * u_exposure;
      float sunVisible = u_skyReady ? textureLod(u_skyCube, normalize(u_sunDirection), 1.5).a : 1.0;
      float s = d.y > 0.0 ? u_uwCameraDepth / d.y : 1e4; // Up to the surface, or to the depths
      gl_FragColor = vec4(hdr(uwPath(d, s, u_uwCameraDepth, amb, sunVisible)), 1.0);
      return;
    }
    vec4 sky = u_skyReady ? textureLod(u_skyCube, d, 0.4) // Slightly blurred: softens the sampling noise of the clouds
      : vec4(mix(u_skyHorizon, u_skyZenith, sqrt(clamp(d.y, 0.0, 1.0))) * u_exposure, 1.0);
    vec3 skyL = sky.rgb * (u_skyReady ? u_skyExposure : 1.0); // Exposed
    vec3 L = vec3(0.0); // Sun and moon radiance (exposed below)
    float cloudT = sky.a;
    // Below the horizon, beyond the end of the sea mesh (seen from a height): a distant sea, the sky mirrored with
    // the Fresnel of grazing water over dark water
    if (d.y < 0.0) {
      vec3 m = vec3(d.x, -d.y, d.z);
      vec3 mirrored = u_skyReady ? textureLod(u_skyCube, m, 3.0).rgb * u_skyExposure
        : mix(u_skyHorizon, u_skyZenith, sqrt(m.y)) * u_exposure;
      float fresnel = 0.02 + 0.98 * pow(1.0 - m.y, 5.0);
      vec3 water = 0.04 * (u_skyReady ? textureLod(u_skyCube, vec3(0.0, 1.0, 0.0), 8.0).rgb * u_skyExposure : u_skyZenith * u_exposure);
      gl_FragColor = vec4(hdr(fresnel * mirrored + (1.0 - fresnel) * water), 1.0);
      return;
    }
    float px = max(fwidth(d.x) + fwidth(d.y) + fwidth(d.z), 1e-5); // Angle of a pixel (rad, about)

    // Sun disc, limb darkened (I = 1 - 0.6 (1 - mu))
    float angS = angleBetween(d, u_sunDirection);
    if (angS < SUN_R + 2.0 * px) {
      float x = clamp(angS / SUN_R, 0.0, 1.0);
      float limb = 1.0 - 0.6 * (1.0 - sqrt(1.0 - x * x));
      float edge = 1.0 - smoothstep(SUN_R - px, SUN_R + px, angS);
      L += u_sunDiscRadiance * limb * edge * cloudT;
    }

    // Moon: a sphere lit by the sun (the phase follows), textured, with earthshine on the dark side
    float angM = angleBetween(d, u_moonDirection);
    if (angM < MOON_R + 2.0 * px && u_moonDirection.y > -0.05) {
      vec3 m = u_moonDirection;
      vec3 o = d / dot(d, m) - m;        // Offset on the plane tangent to the sky at the moon
      float rho = min(length(o) / tan(MOON_R), 1.0);
      vec3 n = o / tan(MOON_R) - m * sqrt(max(0.0, 1.0 - rho * rho)); // Normal of the moon's surface seen there
      n = normalize(n);
      vec3 north = normalize(u_celestialNorth - m * dot(u_celestialNorth, m));
      vec3 right = normalize(cross(m, north)); // Selenographic east, on the right with north up
      float lat = asin(clamp(dot(n, north), -1.0, 1.0)) + u_moonLibration.y;
      float lon = atan(dot(n, right), dot(n, -m)) + u_moonLibration.x;
      vec3 albedo = u_moonTextureReady ? texture2D(u_moonTexture, vec2(0.5 + lon / (2.0 * PI), 0.5 + lat / PI)).rgb : vec3(0.25);
      float mu0 = max(dot(n, u_sunDirection), 0.0), mu = max(dot(n, -m), 1e-3);
      float light = mu0 / (mu0 + mu) + u_earthshine;
      float edge = 1.0 - smoothstep(MOON_R - px, MOON_R + px, angM);
      // Local adaptation: the eye sees the seas of the moon at night, where a single exposure would burn the disc
      // white. The moon is exposed at most so that its mean lit radiance shows at ~2.5 (as by day: unchanged then)
      float moonMean = MOON_K * 0.25 * 0.5 * max(u_moonLight.g, 1e-12);
      float moonExposure = min(u_exposure, 2.5 / moonMean);
      // In front of the sky behind it (the moon hides that part of the night glow, negligible)
      skyL += u_moonLight * albedo * (MOON_K * light) * edge * cloudT * moonExposure;
    }

    gl_FragColor = vec4(hdr(skyL + L * u_exposure), 1.0);
  }
`;

// STARS AND PLANETS: points at infinity, one per star
const starsVertex = /* glsl */`
  precision highp float;
  attribute float aMag;
  attribute float aBV;
  attribute float aSeed;
  uniform mat3 u_starRotation;
  uniform float u_exposure;
  uniform float u_pixelSolidAngle; // sr per device pixel at the centre of the view
  uniform float u_time;
  uniform sampler2D u_transmittanceLUT;
  uniform samplerCube u_skyCube;
  uniform bool u_skyReady;
  varying vec3 v_peak;
  varying float v_sigma;
  varying float v_size;
  ${ATMOSPHERE_GLSL}
  const float SUN_E_ = ${SUN_E.toFixed(3)};

  // Colour of a star from its B-V index: temperature (Ballesteros 2012), then a fit of the blackbody colour
  vec3 starColor(float bv) {
    float T = 4600.0 * (1.0 / (0.92 * bv + 1.7) + 1.0 / (0.92 * bv + 0.62));
    float t = clamp((T - 3000.0) / 9000.0, 0.0, 1.0);
    vec3 cool = vec3(1.0, 0.62, 0.38), mid = vec3(1.0, 0.96, 0.9), hot = vec3(0.66, 0.76, 1.0);
    vec3 c = t < 0.33 ? mix(cool, mid, t / 0.33) : mix(mid, hot, (t - 0.33) / 0.67);
    return c / dot(c, vec3(0.2126, 0.7152, 0.0722));
  }

  void hide() { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 0.0; v_peak = vec3(0.0); }

  void main() {
    vec3 dir = normalize(u_starRotation * position);
    if (dir.y < -0.01) { hide(); return; }
    vec4 p = projectionMatrix * vec4(mat3(viewMatrix) * dir, 1.0);
    gl_Position = p.xyww;
    float E = SUN_E_ * pow(10.0, -0.4 * (aMag + 26.74));
    vec3 T = transmittanceToTop(BOTTOM_RADIUS + 0.005, max(dir.y, 0.0));
    // Scintillation: stronger near the horizon (longer, more turbulent path)
    float amp = mix(0.12, 0.5, pow(1.0 - max(dir.y, 0.0), 4.0));
    float twinkle = 1.0 + amp * sin(u_time * (6.0 + 9.0 * aSeed) + 40.0 * aSeed) * sin(u_time * (2.3 + 3.0 * fract(aSeed * 7.3)));
    vec3 x = E * T * starColor(aBV) * twinkle / u_pixelSolidAngle * u_exposure;
    if (u_skyReady) x *= textureLod(u_skyCube, dir, 0.0).a; // Hidden by the clouds
    float lum = dot(x, vec3(0.2126, 0.7152, 0.0722));
    if (lum < 2e-3) { hide(); return; }
    // Footprint: a Gaussian of ~0.6 px, wider for the brightest (glare)
    v_sigma = clamp(0.6 * pow(max(lum, 1.0), 0.15), 0.6, 2.5);
    v_size = ceil(v_sigma * 6.0);
    gl_PointSize = v_size;
    v_peak = x / (2.0 * 3.14159265 * v_sigma * v_sigma);
  }
`;

const starsFragment = /* glsl */`
  precision highp float;
  varying vec3 v_peak;
  varying float v_sigma;
  varying float v_size;
  ${hdrGLSL}
  void main() {
    vec2 c = (gl_PointCoord - 0.5) * v_size;
    float w = exp(-dot(c, c) / (2.0 * v_sigma * v_sigma));
    gl_FragColor = vec4(hdr(v_peak * w), 1.0);
  }
`;

// B-V of the planets (their colour), for the star shader
const PLANET_BV = { Venus: 0.8, Mars: 1.4, Jupiter: 0.85, Saturn: 1.05, Mercury: 0.9 };


class SkyEntity {
  // options: {quality ('low' | 'medium' | 'high'), cubeSize, onSkyCube(texture, texelAngle, size), onLight(light)
  // (getLight), onStateChanged(state) (SkyState.compute), onCloudStatus(status), onCloudShadow(texture, windowKm)}
  constructor(scene, renderer, options = {}) {
    this.scene = scene;
    this.renderer = renderer;
    this.onSkyCube = options.onSkyCube || null;
    this.onLight = options.onLight || null;
    this.onStateChanged = options.onStateChanged || null;
    this.settings = { ...DEFAULT_SKY_SETTINGS };
    this.skyTime = Date.now();
    this.frozen = false; // Recording: the sky does not move
    this.manualSun = [0, 1, 0];
    this.state = null;
    this.lastCompute = -Infinity;
    this.cubeSun = new THREE.Vector3(0, -1, 0);
    this.cubeMoon = new THREE.Vector3(0, -1, 0);

    this.atmosphere = new Atmosphere(renderer);
    this.cube = new SkyCube(renderer, this.atmosphere, { size: options.cubeSize || 256 });
    // Clouds from data, rendered into the cube
    this.clouds = new Clouds(renderer, this.cube, { ATMOSPHERE_GLSL, MULTISCATTERING_GLSL, SKY_RADIANCE_GLSL });
    this.clouds.onStatus = options.onCloudStatus || null;
    this.clouds.onShadow = options.onCloudShadow || null;
    // Lens flare of the sun, drawn after the scene (renderFlare)
    this.flare = new LensFlare(renderer);
    this.setQuality(options.quality || 'high', options.cubeSize);
    this.cube.onReady = (texture) => {
      this.flare.setSkyCube(texture);
      this.backgroundMaterial.uniforms.u_skyCube.value = texture;
      this.backgroundMaterial.uniforms.u_skyReady.value = !!texture;
      this.starsMaterial.uniforms.u_skyCube.value = texture;
      this.starsMaterial.uniforms.u_skyReady.value = !!texture;
      if (this.onSkyCube) this.onSkyCube(texture, this.cube.texelAngle, this.cube.size);
      this.publishLight();
    };

    // Background
    this.backgroundMaterial = new THREE.ShaderMaterial({
      vertexShader: backgroundVertex, fragmentShader: backgroundFragment, side: THREE.BackSide,
      depthTest: false, depthWrite: false, fog: false,
      uniforms: {
        u_skyCube: { value: null }, u_skyReady: { value: false }, u_skyExposure: { value: 1 },
        u_skyZenith: { value: new THREE.Vector3(1, 1.4, 3) }, u_skyHorizon: { value: new THREE.Vector3(3, 5, 9) },
        u_exposure: { value: 1 },
        u_sunDirection: { value: new THREE.Vector3(0, 1, 0) }, u_sunDiscRadiance: { value: new THREE.Vector3() },
        u_moonDirection: { value: new THREE.Vector3(0, -1, 0) }, u_moonLight: { value: new THREE.Vector3() },
        u_moonTexture: { value: null }, u_moonTextureReady: { value: false },
        u_celestialNorth: { value: new THREE.Vector3(0, 0.66, -0.75) }, u_moonLibration: { value: new THREE.Vector2() },
        u_earthshine: { value: 0 },
      },
    });
    this.background = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16), this.backgroundMaterial);
    this.background.frustumCulled = false;
    this.background.renderOrder = -1000;
    this.background.name = 'SkyBackground';
    scene.add(this.background);
    new THREE.TextureLoader().load(new URL('./moon.jpg', import.meta.url).href, (texture) => {
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.wrapS = THREE.RepeatWrapping;
      texture.anisotropy = 4;
      this.backgroundMaterial.uniforms.u_moonTexture.value = texture;
      this.backgroundMaterial.uniforms.u_moonTextureReady.value = true;
    });

    // Stars and planets
    this.starsMaterial = new THREE.ShaderMaterial({
      vertexShader: starsVertex, fragmentShader: starsFragment, depthTest: false, depthWrite: false, fog: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        u_starRotation: { value: new THREE.Matrix3() }, u_exposure: { value: 1 }, u_pixelSolidAngle: { value: 1e-6 },
        u_time: { value: 0 }, u_transmittanceLUT: { value: this.atmosphere.transmittanceLUT },
        u_skyCube: { value: null }, u_skyReady: { value: false },
      },
    });
    this.stars = null;
    SkyState.loadStars().then(data => this.buildStars(data)).catch(e => console.warn('Sky: no stars', e));

    this.compute(true);
  }

  buildStars(data) {
    const nStars = data.length / 5, nPlanets = Object.keys(PLANET_BV).length, n = nStars + nPlanets;
    const position = new Float32Array(n * 3), mag = new Float32Array(n), bv = new Float32Array(n), seed = new Float32Array(n);
    for (let i = 0; i < nStars; i++) {
      position.set(data.subarray(i * 5, i * 5 + 3), i * 3);
      mag[i] = data[i * 5 + 3];
      bv[i] = data[i * 5 + 4];
    }
    for (let i = 0; i < n; i++) seed[i] = (Math.sin(i * 12.9898) * 43758.5453) % 1 * 0.5 + 0.5;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
    geometry.setAttribute('aMag', new THREE.BufferAttribute(mag, 1));
    geometry.setAttribute('aBV', new THREE.BufferAttribute(bv, 1));
    geometry.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
    this.nStars = nStars;
    this.stars = new THREE.Points(geometry, this.starsMaterial);
    this.stars.frustumCulled = false;
    this.stars.renderOrder = -999;
    this.stars.name = 'Stars';
    this.scene.add(this.stars);
    this.updatePlanets();
  }

  updatePlanets() {
    if (!this.stars || !this.state) return;
    const g = this.stars.geometry, pos = g.attributes.position, mag = g.attributes.aMag, bv = g.attributes.aBV;
    this.state.planets.forEach((p, k) => {
      const i = this.nStars + k;
      pos.setXYZ(i, p.eqj[0], p.eqj[1], p.eqj[2]);
      mag.setX(i, p.magnitude);
      bv.setX(i, PLANET_BV[p.name] ?? 0.8);
    });
    pos.needsUpdate = mag.needsUpdate = bv.needsUpdate = true;
  }


  // SETTINGS
  // partial: {mode, lat, lon, locationName, live, speed, date (Date or ms: fixed date, live = false)}
  setSettings(partial) {
    const s = this.settings;
    if (partial.date != null) {
      this.skyTime = partial.date instanceof Date ? partial.date.getTime() : Number(partial.date);
      s.live = false;
    }
    for (const key of ['mode', 'lat', 'lon', 'locationName', 'speed']) if (partial[key] != null) s[key] = partial[key];
    if (partial.live != null) {
      s.live = !!partial.live;
      if (s.live) this.skyTime = Date.now();
    }
    // A time-lapse leaves the clock
    if (s.speed != 1 && s.live) s.live = false;
    this.compute(true);
  }
  getSettings() {
    return { ...this.settings, date: new Date(this.skyTime) };
  }

  // Manual mode: direction towards the sun (scene frame)
  setManualSun(direction) {
    this.manualSun = [direction.x, direction.y, direction.z];
    if (this.settings.mode == 'manual') this.compute(true);
  }

  getState() { return this.state; }


  // ASTRONOMY AND LIGHT
  compute(force = false) {
    if (!force && Math.abs(this.skyTime - this.lastCompute) < (this.settings.speed == 1 ? RECOMPUTE_MS : 0)) return false;
    this.lastCompute = this.skyTime;
    const s = this.settings;
    const state = SkyState.compute(s.lat, s.lon, new Date(this.skyTime),
      s.mode == 'manual' ? { sunDirection: this.manualSun } : {});
    this.state = state;

    // Background
    const b = this.backgroundMaterial.uniforms;
    b.u_sunDirection.value.fromArray(state.sun.direction);
    const sunL = state.sun.radiance;
    b.u_sunDiscRadiance.value.fromArray(state.sun.transmittance.map(t => t * sunL));
    this.flare.setSun(state.sun.direction, state.sun.transmittance);
    b.u_moonDirection.value.fromArray(state.moon.direction);
    b.u_moonLight.value.fromArray(state.moon.transmittance.map(t => t * SUN_E));
    b.u_celestialNorth.value.fromArray(state.celestialNorth);
    b.u_moonLibration.value.set(state.moon.libration.elon * Math.PI / 180, state.moon.libration.elat * Math.PI / 180);
    b.u_earthshine.value = 3e-4 * Math.pow(1 - state.moon.fraction, 2);
    b.u_skyZenith.value.fromArray(state.skyZenith);
    b.u_skyHorizon.value.fromArray(state.skyHorizon);
    this.starsMaterial.uniforms.u_starRotation.value.fromArray(state.starRotation);
    this.updatePlanets();
    this.setExposure(state.exposure);

    // Sky cube: re-rendered when the sun or the moon moved enough
    const sun = new THREE.Vector3().fromArray(state.sun.direction), moon = new THREE.Vector3().fromArray(state.moon.direction);
    if (force || sun.angleTo(this.cubeSun) > CUBE_ANGLE_STEP || moon.angleTo(this.cubeMoon) > CUBE_ANGLE_STEP * 5) {
      this.cubeSun.copy(sun);
      this.cubeMoon.copy(moon);
      const E = state.moon.irradianceTop;
      this.cube.setState({
        sunDirection: sun, sunE: [SUN_E, SUN_E, SUN_E],
        moonDirection: moon, moonE: state.moon.direction[1] > -0.3 ? [E, E, E] : [0, 0, 0],
        nightRadiance: [SkyState.NIGHT_SKY_RADIANCE * 0.6, SkyState.NIGHT_SKY_RADIANCE * 0.75, SkyState.NIGHT_SKY_RADIANCE],
        preExposure: state.exposure,
      });
    }
    this.publishLight();
    if (this.onStateChanged) this.onStateChanged(state);
    return true;
  }

  setExposure(exposure) {
    this.exposure = exposure;
    this.backgroundMaterial.uniforms.u_exposure.value = exposure;
    this.starsMaterial.uniforms.u_exposure.value = exposure;
  }

  // Light of the sky for the rest of the scene, pre-exposed (the ocean tone maps with hdr(color, 1)):
  // {exposure, skyExposure (exposure / exposure of the cube), sunDirection, sunColor (irradiance at the surface),
  //  moonDirection, moonColor, skyZenith, skyHorizon}
  getLight() {
    const st = this.state, e = this.exposure;
    if (!st) return null;
    return {
      exposure: e,
      skyExposure: e / (this.cube.preExposure || e),
      sunDirection: st.sun.direction,
      sunColor: st.sun.irradiance.map(x => x * e),
      moonDirection: st.moon.direction,
      moonColor: st.moon.irradiance.map(x => x * e),
      skyZenith: st.skyZenith.map(x => x * e),
      skyHorizon: st.skyHorizon.map(x => x * e),
    };
  }
  publishLight() {
    const light = this.getLight();
    if (!light) return;
    this.backgroundMaterial.uniforms.u_skyExposure.value = light.skyExposure;
    if (this.onLight) this.onLight(light);
  }

  // Quality: cube resolution, faces rendered per frame while refreshing, cloud rendering (flat or volumetric), lens
  // flare (high only)
  setQuality(name, cubeSize) {
    if (cubeSize) this.cube.setSize(cubeSize);
    this.cube.facesPerFrame = name == 'high' ? 1 : name == 'medium' ? 2 : 3;
    this.clouds.setQuality(name);
    this.flare.qualityOn = name == 'high'; // Lens flare: high quality only
  }

  // CLOUDS: {source: 'satellite' | 'model' | 'manual' | 'off', manual: {cover, top, eps}}
  setCloudSettings(partial) { this.clouds.setSettings(partial); }
  getCloudSettings() { return this.clouds.getSettings(); }
  getCloudStatus() { return this.clouds.status; }


  // UPDATE (every frame). dt: s of real time. camera: the camera that renders the view
  update(dt, camera) {
    if (!this.frozen) {
      if (this.settings.live) this.skyTime = Date.now();
      else this.skyTime += dt * 1000 * this.settings.speed;
      this.compute();
    }
    if (this.state) {
      const st = this.state;
      const ambient = st.skyZenith.map((z, c) => 0.6 * z + 0.4 * st.skyHorizon[c]);
      this.clouds.update(this.settings.lat, this.settings.lon, this.skyTime, this.settings.live, ambient);
    }
    // First frame: the whole cube at once (nothing to show before)
    this.cube.update(!this.cube.texture);
    // Stars: solid angle of a device pixel
    const u = this.starsMaterial.uniforms;
    u.u_time.value += dt;
    if (camera && camera.isPerspectiveCamera) {
      const h = this.renderer.getDrawingBufferSize(this._size || (this._size = new THREE.Vector2())).y;
      const a = 2 * Math.tan(camera.fov * Math.PI / 360) / (camera.zoom || 1) / h;
      u.u_pixelSolidAngle.value = a * a;
    }
  }

  // Lens flare of the sun, after the scene (it reads its depth buffer). allowed: false under the water
  renderFlare(camera, allowed = true) { this.flare.render(camera, allowed); }
  setFlareEnabled(on) { this.flare.enabled = !!on; }

  // Render the whole cube now (recording, export)
  flush() {
    this.compute(true);
    // Finishes a refresh in progress, then renders the latest state
    for (let i = 0; i < 2 && (this.cube.dirty || this.cube.nextFace >= 0); i++) this.cube.update(true);
  }

  dispose() {
    this.scene.remove(this.background);
    if (this.stars) this.scene.remove(this.stars);
    this.cube.dispose();
    this.atmosphere.dispose();
    this.flare.dispose();
  }
}

export { SkyEntity };
