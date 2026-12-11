import * as THREE from 'three';
import { WATER_CLARITY } from '/SeaStateVirtualLab/Assets/Ocean/Transmission.js';

// UNDER THE WATER: when the camera is below the sea surface, everything it sees is seen through water.
//
// Whether the camera is under the water: the sea surface right above or below it (WaveProbe, ObjectsManager), not
// the mean sea level, and the same for every pixel (a crest higher than a camera in the air is still seen from above).
//
// THE LIGHT OF THE WATER (single scattering, inherent optical properties of the clarity, Transmission.js):
// the sun and the sky light that enter the surface go down, dimmed by Kd, and the water scatters part of them towards
// the eye all along the view: pure water (molecules: blue, nearly isotropic, Morel's phase function) and particles
// (grey, strongly forward: Henyey-Greenstein g = 0.9, bright towards the sun). Along a view direction d (unit, from the
// camera), over a path of s metres from a camera at depth z0:
//   L_path = S(d) exp(-Kd z0) (1 - exp(-k s)) / k,   k = c - Kd d.y   (the light grows towards the surface)
//   S(d) = E_sun (bw p_w(sun) + bp p_HG(sun)) + E_diffuse (bw p_w(down) + bp p_HG'(down))
// E_sun: the sun irradiance through the surface (Fresnel transmittance, refracted beam), times what the clouds let
// through towards the sun (the sky cube's alpha). E_diffuse: the light that comes down broadly, the sky (ambient
// radiance of the sky cube, clouds included, times pi) and the part of the sun's beam already scattered by the water
// (b / c of it: in the sea most of the light is scattered many times, which single scattering alone misses by a
// factor 3-8 against measured radiance distributions), as a scalar irradiance, with a softer forward lobe. A point seen at distance s (an object, the
// underside of the sea) at depth z, lit as at the surface: L exp(-Kd z - c s) + L_path. The colour of the water then
// follows the clarity (blue clear ocean, green-grey coastal, brown-green turbid), the sun (height, colour, the glow
// towards it) and the clouds, and darkens with depth and looking down.
// The mixing is done on the radiance before the tone mapping, hdr(x) = 1 - exp(-x), so that it matches the sea.
//
// Cost (only while the camera is under the water): ~30 operations per pixel of the objects, the underside of the sea
// and the background, plus two reads of the sky cube at a tiny mip (the objects read them; the sea and the sky
// background already have them).

// Shared by the background, the sea and the objects. Hosts pass the sky ambient radiance and the transmittance of
// the clouds towards the sun (they read their own sky cube uniforms)
export const UNDERWATER_GLSL = /* glsl */`
  uniform bool u_uwOn;              // The camera is under the water
  uniform vec3 u_uwSunDirection;    // Towards the sun (in the air)
  uniform vec3 u_uwSunE;            // Sun irradiance (exposed), normal to its beam, above the surface, without clouds
  uniform vec3 u_uwC;               // Beam attenuation c = a + bw + bp (1/m, rgb)
  uniform vec3 u_uwKd;              // Diffuse attenuation Kd (1/m, rgb)
  uniform vec3 u_uwBw;              // Scattering by pure water (1/m, rgb)
  uniform vec3 u_uwBp;              // Scattering by particles (1/m, rgb)
  uniform float u_uwCameraDepth;    // m below the surface

  float uwHG(float mu, float g) { float k = 1.0 + g * g - 2.0 * g * mu; return (1.0 - g * g) / (12.566 * k * sqrt(k)); }
  float uwMolecular(float mu) { return 0.06225 * (1.0 + 0.835 * mu * mu); }

  // Light scattered towards the camera per metre of water just below the surface, looking along d
  vec3 uwSource(vec3 d, vec3 skyAmbient, float sunVisible) {
    vec3 L = normalize(u_uwSunDirection);
    vec3 S = vec3(0.0), Edir = vec3(0.0);
    float cosW = 1.0;
    if (L.y > 0.0) { // The sun's beam in the water (going down): single scattering, the glow towards it
      vec3 P = refract(-L, vec3(0.0, 1.0, 0.0), 1.0 / 1.33);
      cosW = max(-P.y, 0.05);
      float t = 1.0 - (0.02 + 0.98 * pow(1.0 - L.y, 5.0)); // Fresnel transmittance
      Edir = u_uwSunE * sunVisible * t * L.y / cosW;
      float muS = dot(P, -d);
      S += Edir * (u_uwBw * uwMolecular(muS) + u_uwBp * uwHG(muS, 0.9));
    }
    // Diffuse light going down: the sky light through the surface and the part of the sun's beam the water has
    // already scattered (multiple scattering: the single scattering albedo b / c of it), as a scalar irradiance (plane
    // irradiance / mean cosine ~0.75), scattered with a broad forward lobe (scattering angle to -d: d.y)
    vec3 Ediff = (3.1416 * 0.93 * skyAmbient + (u_uwBw + u_uwBp) / u_uwC * Edir * cosW) / 0.75;
    S += Ediff * (u_uwBw * uwMolecular(d.y) + u_uwBp * uwHG(d.y, 0.5));
    return S;
  }
  // Light of the water along d, over s metres from a point at depth z0 (radiance before hdr)
  vec3 uwPath(vec3 d, float s, float z0, vec3 skyAmbient, float sunVisible) {
    vec3 k = max(u_uwC - u_uwKd * d.y, vec3(0.02));
    return uwSource(d, skyAmbient, sunVisible) * exp(-u_uwKd * max(z0, 0.0)) * (1.0 - exp(-k * s)) / k;
  }
  // Something of radiance L (lit as at the surface) at depth z, seen from the camera at distance s along d
  vec3 uwView(vec3 L, vec3 d, float s, float z, vec3 skyAmbient, float sunVisible) {
    return L * exp(-u_uwKd * max(z, 0.0) - u_uwC * s) + uwPath(d, s, u_uwCameraDepth, skyAmbient, sunVisible);
  }
`;

// For the objects' materials: their own access to the sky cube
const OBJECT_SKY_GLSL = /* glsl */`
  uniform samplerCube u_uwSkyCube;
  uniform bool u_uwSkyReady;
  uniform float u_uwSkyExposure;
  uniform float u_uwSkyMaxLod;
  uniform vec3 u_uwSkyAmbient;      // Until the cube is ready
`;

class Underwater {

  uniforms = {
    u_uwOn: { value: false },
    u_uwSunDirection: { value: new THREE.Vector3(0, 1, 0) },
    u_uwSunE: { value: new THREE.Vector3() },
    u_uwC: { value: new THREE.Vector3() },
    u_uwKd: { value: new THREE.Vector3() },
    u_uwBw: { value: new THREE.Vector3() },
    u_uwBp: { value: new THREE.Vector3() },
    u_uwCameraDepth: { value: 0 },
  };
  objectUniforms = {
    u_uwSkyCube: { value: null },
    u_uwSkyReady: { value: false },
    u_uwSkyExposure: { value: 1 },
    u_uwSkyMaxLod: { value: 8 },
    u_uwSkyAmbient: { value: new THREE.Vector3(1, 1.5, 2.5) },
  };

  constructor() {
    this.setClarity('coastal');
  }

  get on() { return this.uniforms.u_uwOn.value; }

  setClarity(name) {
    const c = WATER_CLARITY[name];
    if (!c) return;
    const u = this.uniforms;
    u.u_uwC.value.fromArray(c.absorption);
    u.u_uwKd.value.fromArray(c.diffuse);
    u.u_uwBw.value.fromArray(c.bw);
    u.u_uwBp.value.fromArray(c.bp);
  }

  // From the sky (SceneManager.applySkyLight): light = SkyEntity.getLight()
  setLight(light) {
    this.uniforms.u_uwSunDirection.value.fromArray(light.sunDirection);
    this.uniforms.u_uwSunE.value.fromArray(light.sunColor);
    const o = this.objectUniforms;
    o.u_uwSkyAmbient.value.set(...light.skyZenith.map((z, i) => 0.5 * z + 0.5 * light.skyHorizon[i]));
    if (light.skyExposure != null) o.u_uwSkyExposure.value = light.skyExposure;
  }
  // The sky cube (SkyEntity: pre-exposed radiance, alpha: cloud transmittance)
  setSkyCube(texture, size) {
    const o = this.objectUniforms;
    o.u_uwSkyCube.value = texture;
    o.u_uwSkyReady.value = !!texture;
    if (size) o.u_uwSkyMaxLod.value = Math.log2(size);
  }

  // Each frame, before rendering. surfaceY: height of the sea right above or below the camera (null: unknown, the
  // mean sea level)
  update(camera, surfaceY) {
    const depth = (surfaceY == null ? 0 : surfaceY) - camera.position.y;
    this.uniforms.u_uwOn.value = depth > 0;
    this.uniforms.u_uwCameraDepth.value = Math.max(depth, 0);
  }

  // Shares the uniforms with a ShaderMaterial that includes UNDERWATER_GLSL
  share(material) {
    Object.assign(material.uniforms, this.uniforms);
  }

  // Standard three.js materials (the objects): the fog step (after the colour space conversion: the displayed colour)
  // becomes the view through the water
  patch(material) {
    if (!material || material.userData.underwaterPatched) return;
    material.userData.underwaterPatched = true;
    const uniforms = { ...this.uniforms, ...this.objectUniforms };
    material.onBeforeCompile = (shader) => {
      // Materials with the usual steps only (position in `transformed`, fog step at the end)
      if (!['#include <begin_vertex>', '#include <fog_vertex>'].every(c => shader.vertexShader.includes(c))
        || !shader.fragmentShader.includes('#include <fog_fragment>')) return;
      Object.assign(shader.uniforms, uniforms);
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 v_uwWorld;')
        .replace('#include <fog_vertex>', '#include <fog_vertex>\n  v_uwWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec3 v_uwWorld;\n' + UNDERWATER_GLSL + OBJECT_SKY_GLSL)
        .replace('#include <fog_fragment>', `#include <fog_fragment>
  if (u_uwOn) {
    vec3 toPoint = v_uwWorld - cameraPosition;
    float dist = length(toPoint);
    vec3 skyAmbient = u_uwSkyReady ? textureLod(u_uwSkyCube, vec3(0.0, 1.0, 0.0), u_uwSkyMaxLod).rgb * u_uwSkyExposure : u_uwSkyAmbient;
    float sunVisible = u_uwSkyReady ? textureLod(u_uwSkyCube, normalize(u_uwSunDirection), 1.5).a : 1.0;
    vec3 L = -log(1.0 - clamp(gl_FragColor.rgb, 0.0, 0.98)); // Displayed colour back to the radiance before hdr()
    gl_FragColor.rgb = 1.0 - exp(-uwView(L, toPoint / max(dist, 1e-4), dist, -v_uwWorld.y, skyAmbient, sunVisible));
  }`);
    };
    material.customProgramCacheKey = () => 'underwater';
    material.needsUpdate = true;
  }
}

export { Underwater };
export const underwater = new Underwater(); // The scene's (one sea)
