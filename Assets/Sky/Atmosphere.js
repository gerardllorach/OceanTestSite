// Atmosphere: scattering of the sun and moon light by the air (Rayleigh), the aerosols (Mie) and the ozone absorption,
// with multiple scattering. Hillaire 2020, "A Scalable and Production Ready Sky and Atmosphere Rendering Technique"
// (EGSR, https://sebh.github.io/publications/egsr2020.pdf), Earth parameters of Bruneton 2017.
//
// Two lookup textures, computed once on the GPU (they depend only on the atmosphere):
//   - transmittance (256 x 64): from a height towards a direction, to the top of the atmosphere (Bruneton's mapping);
//   - multiple scattering (32 x 32): the light scattered two or more times, as an isotropic source, by height and
//     sun zenith angle (Hillaire's Psi_ms = L_2nd / (1 - f_ms)).
// The sky itself is ray-marched through them (SkyCube.js), into a cube map that the background and the water read.
//
// Lengths in km. Radiance relative to the sun irradiance SUN_E (see SkyState.js).

import * as THREE from 'three';

export const ATMOSPHERE = {
  bottomRadius: 6360,
  topRadius: 6460,
  rayleighScattering: [5.802e-3, 13.558e-3, 33.1e-3], // 1/km at sea level
  rayleighScaleHeight: 8.0,
  mieScattering: 3.996e-3,
  mieExtinction: 4.440e-3,
  mieScaleHeight: 1.2,
  mieG: 0.8,
  ozoneAbsorption: [0.650e-3, 1.881e-3, 0.085e-3],
  ozoneCenter: 25,      // km: tent profile of the ozone layer
  ozoneHalfWidth: 15,
  groundAlbedo: 0.1,    // Sea and coast, for the light the ground sends back up (multiple scattering)
};

// Sun irradiance at the top of the atmosphere, in the units of the scene: a day sky radiance of the order of 1.
// Calibrated so that the zenith with the sun 45° high has the luminance of the previous fixed sky (~1.4)
export const SUN_E = 160.0;
export const SUN_ANGULAR_RADIUS = 0.004675; // rad (0.2678°)
export const MOON_ANGULAR_RADIUS = 0.004518; // rad, mean (0.2589°)

export const TRANSMITTANCE_SIZE = [256, 64];
export const MULTISCATTERING_SIZE = 32;

const f = x => x.toFixed(9);
const v3 = a => `vec3(${a.map(f).join(', ')})`;
const A = ATMOSPHERE;

// GLSL shared by the lookup passes, the sky, the clouds and the stars. Needs `uniform sampler2D u_transmittanceLUT` (and
// u_multiScatteringLUT for multiScattering()) declared before
export const ATMOSPHERE_GLSL = /* glsl */`
  const float PI_A = 3.14159265359;
  const float BOTTOM_RADIUS = ${f(A.bottomRadius)};
  const float TOP_RADIUS = ${f(A.topRadius)};
  const vec3 RAYLEIGH_SCATTERING = ${v3(A.rayleighScattering)};
  const float RAYLEIGH_SCALE_HEIGHT = ${f(A.rayleighScaleHeight)};
  const float MIE_SCATTERING = ${f(A.mieScattering)};
  const float MIE_EXTINCTION = ${f(A.mieExtinction)};
  const float MIE_SCALE_HEIGHT = ${f(A.mieScaleHeight)};
  const float MIE_G = ${f(A.mieG)};
  const vec3 OZONE_ABSORPTION = ${v3(A.ozoneAbsorption)};
  const float OZONE_CENTER = ${f(A.ozoneCenter)};
  const float OZONE_HALF_WIDTH = ${f(A.ozoneHalfWidth)};
  const float GROUND_ALBEDO = ${f(A.groundAlbedo)};
  const vec2 TRANSMITTANCE_SIZE = vec2(${TRANSMITTANCE_SIZE[0]}.0, ${TRANSMITTANCE_SIZE[1]}.0);
  const float MULTISCATTERING_SIZE = ${MULTISCATTERING_SIZE}.0;

  // Nearest intersection t >= 0 of the ray ro + t rd (rd unit) with the sphere of radius 'radius' at the origin, or -1
  float raySphere(vec3 ro, vec3 rd, float radius) {
    float b = dot(ro, rd);
    float c = dot(ro, ro) - radius * radius;
    float disc = b * b - c;
    if (disc < 0.0) return -1.0;
    float s = sqrt(disc);
    float t0 = -b - s, t1 = -b + s;
    if (t0 >= 0.0) return t0;
    if (t1 >= 0.0) return t1;
    return -1.0;
  }

  struct Medium { vec3 scatR; float scatM; vec3 extinction; };
  Medium mediumAt(float h) {
    Medium m;
    float dR = exp(-h / RAYLEIGH_SCALE_HEIGHT);
    float dM = exp(-h / MIE_SCALE_HEIGHT);
    float dO = max(0.0, 1.0 - abs(h - OZONE_CENTER) / OZONE_HALF_WIDTH);
    m.scatR = RAYLEIGH_SCATTERING * dR;
    m.scatM = MIE_SCATTERING * dM;
    m.extinction = m.scatR + MIE_EXTINCTION * dM + OZONE_ABSORPTION * dO;
    return m;
  }

  float rayleighPhase(float nu) { return 3.0 / (16.0 * PI_A) * (1.0 + nu * nu); }
  // Cornette-Shanks
  float miePhase(float nu) {
    float g = MIE_G, g2 = g * g;
    float k = 3.0 / (8.0 * PI_A) * (1.0 - g2) / (2.0 + g2);
    return k * (1.0 + nu * nu) / pow(max(1.0 + g2 - 2.0 * g * nu, 1e-4), 1.5);
  }

  // Texture coordinate of a unit-range value x on a texture of n texels (texel centres at the ends)
  float unitToUV(float x, float n) { return 0.5 / n + x * (1.0 - 1.0 / n); }
  float uvToUnit(float u, float n) { return (u - 0.5 / n) / (1.0 - 1.0 / n); }

  // Bruneton's mapping of the transmittance texture: (r, mu) <-> (x_mu, x_r)
  vec2 transmittanceUV(float r, float mu) {
    float H = sqrt(TOP_RADIUS * TOP_RADIUS - BOTTOM_RADIUS * BOTTOM_RADIUS);
    float rho = sqrt(max(0.0, (r - BOTTOM_RADIUS) * (r + BOTTOM_RADIUS)));
    float disc = r * r * (mu * mu - 1.0) + TOP_RADIUS * TOP_RADIUS;
    float d = max(0.0, -r * mu + sqrt(max(disc, 0.0)));
    float dMin = TOP_RADIUS - r, dMax = rho + H;
    float xMu = (d - dMin) / max(dMax - dMin, 1e-6);
    float xR = rho / H;
    return vec2(unitToUV(xMu, TRANSMITTANCE_SIZE.x), unitToUV(xR, TRANSMITTANCE_SIZE.y));
  }

  // Transmittance from radius r towards a direction of cosine mu with the vertical, to the top of the atmosphere.
  // Does not test the ground: see sunVisibility
  vec3 transmittanceToTop(float r, float mu) {
    return texture2D(u_transmittanceLUT, transmittanceUV(r, mu)).rgb;
  }

  // 0 when the planet hides the source from radius r (direction of cosine mu), with a soft edge of the size of the sun
  float planetShadow(float r, float mu) {
    float muHorizon = -sqrt(max(0.0, 1.0 - (BOTTOM_RADIUS / r) * (BOTTOM_RADIUS / r)));
    return smoothstep(muHorizon - 0.005, muHorizon + 0.005, mu);
  }
`;

export const MULTISCATTERING_GLSL = /* glsl */`
  // Light scattered two or more times (isotropic), per unit scattering coefficient, at radius r for a source of
  // cosine muS with the vertical, for a unit irradiance
  vec3 multiScattering(float r, float muS) {
    vec2 uv = vec2(unitToUV(muS * 0.5 + 0.5, MULTISCATTERING_SIZE),
      unitToUV(clamp((r - BOTTOM_RADIUS) / (TOP_RADIUS - BOTTOM_RADIUS), 0.0, 1.0), MULTISCATTERING_SIZE));
    return texture2D(u_multiScatteringLUT, uv).rgb;
  }
`;


// PASSES
const quadVertex = /* glsl */`
  varying vec2 vUv;
  void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

const transmittanceFragment = /* glsl */`
  precision highp float;
  uniform sampler2D u_transmittanceLUT; // Unused here (ATMOSPHERE_GLSL declares the lookup)
  ${ATMOSPHERE_GLSL}
  varying vec2 vUv;
  void main() {
    float xMu = uvToUnit(vUv.x, TRANSMITTANCE_SIZE.x), xR = uvToUnit(vUv.y, TRANSMITTANCE_SIZE.y);
    float H = sqrt(TOP_RADIUS * TOP_RADIUS - BOTTOM_RADIUS * BOTTOM_RADIUS);
    float rho = H * xR;
    float r = sqrt(rho * rho + BOTTOM_RADIUS * BOTTOM_RADIUS);
    float dMin = TOP_RADIUS - r, dMax = rho + H;
    float d = dMin + xMu * (dMax - dMin);
    float mu = d == 0.0 ? 1.0 : (H * H - rho * rho - d * d) / (2.0 * r * d);
    mu = clamp(mu, -1.0, 1.0);
    // Optical depth along the ray to the top
    vec3 ro = vec3(0.0, r, 0.0), rd = vec3(sqrt(1.0 - mu * mu), mu, 0.0);
    float tMax = raySphere(ro, rd, TOP_RADIUS);
    const int STEPS = 64;
    float dt = tMax / float(STEPS);
    vec3 od = vec3(0.0);
    for (int i = 0; i < STEPS; i++) {
      vec3 p = ro + rd * ((float(i) + 0.5) * dt);
      od += mediumAt(length(p) - BOTTOM_RADIUS).extinction * dt;
    }
    gl_FragColor = vec4(exp(-od), 1.0);
  }
`;

const multiScatteringFragment = /* glsl */`
  precision highp float;
  uniform sampler2D u_transmittanceLUT;
  ${ATMOSPHERE_GLSL}
  varying vec2 vUv;
  void main() {
    float muS = uvToUnit(vUv.x, MULTISCATTERING_SIZE) * 2.0 - 1.0;
    float r = BOTTOM_RADIUS + clamp(uvToUnit(vUv.y, MULTISCATTERING_SIZE), 0.0, 1.0) * (TOP_RADIUS - BOTTOM_RADIUS);
    r = clamp(r, BOTTOM_RADIUS + 0.01, TOP_RADIUS - 0.01);
    vec3 ro = vec3(0.0, r, 0.0);
    vec3 sunDir = vec3(sqrt(max(0.0, 1.0 - muS * muS)), muS, 0.0);
    const float ISO_PHASE = 1.0 / (4.0 * 3.14159265359);
    // Second-order light L2 and the transfer factor f_ms, averaged over the sphere of directions (8 x 8)
    vec3 L2 = vec3(0.0), fms = vec3(0.0);
    const int SQRT_DIRS = 8;
    const int STEPS = 20;
    for (int i = 0; i < SQRT_DIRS; i++) {
      for (int j = 0; j < SQRT_DIRS; j++) {
        float cosTheta = 1.0 - 2.0 * (float(i) + 0.5) / float(SQRT_DIRS); // Uniform on the sphere
        float phi = 2.0 * 3.14159265359 * (float(j) + 0.5) / float(SQRT_DIRS);
        float sinTheta = sqrt(max(0.0, 1.0 - cosTheta * cosTheta));
        vec3 rd = vec3(sinTheta * cos(phi), cosTheta, sinTheta * sin(phi));
        float tGround = raySphere(ro, rd, BOTTOM_RADIUS);
        float tTop = raySphere(ro, rd, TOP_RADIUS);
        float tMax = tGround > 0.0 ? tGround : tTop;
        float dt = tMax / float(STEPS);
        vec3 T = vec3(1.0), L = vec3(0.0), f = vec3(0.0);
        for (int k = 0; k < STEPS; k++) {
          vec3 p = ro + rd * ((float(k) + 0.5) * dt);
          float rp = length(p);
          Medium m = mediumAt(rp - BOTTOM_RADIUS);
          vec3 scat = m.scatR + vec3(m.scatM);
          float muSp = dot(p, sunDir) / rp;
          vec3 Ts = transmittanceToTop(rp, muSp) * planetShadow(rp, muSp);
          vec3 S = Ts * scat * ISO_PHASE;
          vec3 Ti = exp(-m.extinction * dt);
          vec3 ext = max(m.extinction, vec3(1e-9));
          L += T * (S - S * Ti) / ext;
          f += T * (scat - scat * Ti) / ext;
          T *= Ti;
        }
        // Light the ground sends back up (Lambertian)
        if (tGround > 0.0) {
          vec3 p = ro + rd * tGround;
          float muSg = dot(normalize(p), sunDir);
          L += T * transmittanceToTop(BOTTOM_RADIUS, muSg) * max(muSg, 0.0) * GROUND_ALBEDO / 3.14159265359;
        }
        L2 += L;
        fms += f * ISO_PHASE;
      }
    }
    float n = float(SQRT_DIRS * SQRT_DIRS);
    // Average over the sphere times 4 pi, times the isotropic phase 1 / 4 pi: the plain average
    L2 /= n;
    fms = fms * 4.0 * 3.14159265359 / n;
    gl_FragColor = vec4(L2 / max(vec3(1.0) - fms, vec3(1e-3)), 1.0);
  }
`;


export class Atmosphere {
  constructor(renderer) {
    const options = { type: THREE.HalfFloatType, format: THREE.RGBAFormat, minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter, wrapS: THREE.ClampToEdgeWrapping, wrapT: THREE.ClampToEdgeWrapping,
      depthBuffer: false, generateMipmaps: false };
    this.transmittanceTarget = new THREE.WebGLRenderTarget(TRANSMITTANCE_SIZE[0], TRANSMITTANCE_SIZE[1], options);
    this.multiScatteringTarget = new THREE.WebGLRenderTarget(MULTISCATTERING_SIZE, MULTISCATTERING_SIZE, options);
    this.transmittanceLUT = this.transmittanceTarget.texture;
    this.multiScatteringLUT = this.multiScatteringTarget.texture;

    const scene = new THREE.Scene(), camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
    quad.frustumCulled = false;
    scene.add(quad);
    const run = (fragmentShader, target, uniforms) => {
      quad.material = new THREE.ShaderMaterial({ vertexShader: quadVertex, fragmentShader, uniforms,
        depthTest: false, depthWrite: false });
      const previous = renderer.getRenderTarget();
      renderer.setRenderTarget(target);
      renderer.render(scene, camera);
      renderer.setRenderTarget(previous);
      quad.material.dispose();
    };
    run(transmittanceFragment, this.transmittanceTarget, { u_transmittanceLUT: { value: null } });
    run(multiScatteringFragment, this.multiScatteringTarget, { u_transmittanceLUT: { value: this.transmittanceLUT } });
    quad.geometry.dispose();
  }

  dispose() {
    this.transmittanceTarget.dispose();
    this.multiScatteringTarget.dispose();
  }
}
