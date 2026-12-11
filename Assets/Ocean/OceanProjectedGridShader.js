import { FOAM_STATE_GLSL, FOAM_DISPLACEMENT_GLSL, SMALL_BREAKERS_GLSL } from '/SeaStateVirtualLab/Assets/Ocean/OceanShaderChunks.js';
import { UNDERWATER_GLSL } from '/SeaStateVirtualLab/Assets/Ocean/Underwater.js';

// https://threejs.org/docs/index.html#api/en/materials/ShaderMaterial
// https://threejs.org/docs/#api/en/renderers/webgl/WebGLProgram -- cameraPosition matrices etc...
// https://webglfundamentals.org/webgl/lessons/webgl-shaders-and-glsl.html
// https://www.khronos.org/files/opengles_shading_language.pdf
// https://registry.khronos.org/OpenGL/specs/es/2.0/GLSL_ES_Specification_1.00.pdf // For WebGL

// Data texture
// https://codepen.io/prisoner849/pen/WNQNdpv?editors=0010

// Ben Cloward has some interesting tutorials with Unreal Engine on how to make water effects, but they are not explained
// UE Ocean using texture https://www.youtube.com/watch?v=r68DnTMeFFQ&list=PL78XDi0TS4lGXKflD2Z5aY2sLuIln6-sD&ab_channel=BenCloward
// Adding a Gestner wave to that https://www.youtube.com/watch?v=BJSMVvZMQ1w&ab_channel=BenCloward

// Gestner waves tutorial
// https://catlikecoding.com/unity/tutorials/flow/waves/

// 2D water effect
// https://brandenstrochinsky.blogspot.com/2016/06/water-effect.html
// Screen space reflections (SSR)
// https://www.youtube.com/watch?v=K2rs7K4y_sY&ab_channel=NullPointer
// /SeaStateVirtualLab/lib/three.js/examples/?q=post#webgl_postprocessing_ssr
// Mirror reflection
// http://www.shiplab.hials.org/app/simulator/Elias/

// Blending normals
// https://blog.selfshadow.com/publications/blending-in-detail/

// Foam
// RenderToTarget the displacement. Use it to create a foam texture and particles
// https://www.youtube.com/watch?v=UWGwq-_w08c&ab_channel=GhislainGirardot

// Read more about normal mapping
// https://www.youtube.com/watch?v=6_-NNKc4lrk&ab_channel=Makin%27StuffLookGood
// https://www.youtube.com/watch?v=JNj1A1bl7gg&ab_channel=VictorGordan

// GLSL OPTIMIZATIONS
// https://www.khronos.org/opengl/wiki/GLSL_Optimizations

// Surface ripples and ocean lighting (fragment shader)
// Bruneton, Neyret & Holzschuch 2010, "Real-time realistic ocean lighting using seamless transitions from geometry to BRDF"
// https://inria.hal.science/inria-00443630 -- ripples finer than a pixel become roughness (slope variance), so Fresnel,
// sky reflection and sun glitter stay consistent at every distance. The sea and the ripples are two FFT cascades
// (Assets/Ocean/FFTOcean.js, spectra in SeaSpectrum.js and RippleSpectrum.js); the discrete waves are Gerstner waves.


// SIMPLE_SHADING (define set by OceanEntity for the 'low' quality, Assets/Ocean/Quality.js): the cheap pipeline
// of the first version, for phones. Gerstner waves only (no FFT cascades, no strain, no mesh footprint), and a
// Phong-like shading: Schlick Fresnel against a sky gradient, a sun highlight. Options (Scene > Quality), each a define:
//   SKY_CUBEMAP     reflect the sky cube map (Assets/Sky) instead of the gradient; blurred by the roughness if any
//   ROUGH_FRESNEL   Fresnel averaged over the slopes finer than the mesh (Bruneton et al. 2010): the ripple slope
//                   budget, u_rippleTailSigma2, as roughness. Less mirror-like at grazing angles

// Use VS plugin "Comment tagged templates" and add /* glsl */
export const OceanProjectedGridVertShader = /* glsl */ `

  #define PI 3.141592653589793
  // highp: world coordinates reach ~1e5 m on the projected grid (lowp / mediump break on mobile GPUs)
  precision highp float;

  uniform float u_time;
  uniform vec2 u_imgSize;
  uniform int u_numWaves;
  uniform sampler2D u_paramsTexture;
  uniform float u_maxEncodedWaveHeight;
  uniform float u_maxEncodedPeriod;
  // uniform float u_steepnessFactor;

  // Grid reprojection
  uniform mat4 u_cameraModelMatrix;
  uniform vec3 u_cameraGridPosition;
  uniform vec3 u_cameraUserPosition; // Camera the grid was built for
  uniform float u_horizonDistance;    // Where the rays that miss the sea end (m, ~ the camera's far plane)
  uniform vec2 u_cameraViewportScale;
  uniform vec2 u_gridStep; // Spacing of the grid vertices (mesh units, before the viewport scale)

  // FFT cascades (Assets/Ocean/FFTOcean.js): displacement (Dx, h, Dz) of a tile of Size metres and N texels, repeated.
  // Sea (u_fft*) and surface ripples (u_ripple*)
  uniform bool u_fftEnabled;
  uniform sampler2D u_fftDisplacement;
  uniform float u_fftSize;
  uniform float u_fftN;
  uniform bool u_rippleEnabled;
  uniform sampler2D u_rippleDisplacement;
  uniform float u_rippleSize;
  uniform float u_rippleN;
  // Whitecaps (Assets/Ocean/Foam.js): foam state on the grid of the FFT sea, (foam, breaking, bubbles, foam x scale),
  // and the collapse of the breakers of each scale (RGBA: scales 0..3)
  uniform bool u_foamEnabled;
  uniform sampler2D u_foam;
  uniform sampler2D u_foamCollapse;
  uniform float u_collapseStrength; // How much a crest that has broken loses height (0: off)
  uniform float u_trailDamping;     // How much the foam trail damps the waves through it (0: off)
  uniform float u_foamRadiusLod;    // Mip of the collapse and trail radius around a breaker of scale 0 (+1 per scale)
  uniform float u_foamSurge;        // Forward surge of a collapsing crest, times its height (0: off)
  uniform vec2 u_seaDirection;      // Mean travel direction of the FFT sea (xz, unit)

  varying vec3 v_WorldPosition; // Rest position of the surface point (projected grid on the plane y = 0)
  varying vec3 v_Normal;        // Normal of the Gerstner surface (without the FFT cascades: the fragment shader adds them)
  varying vec3 v_wavePosition;  // Position displaced by the Gerstner waves and the FFT cascades (filtered to the mesh)
  varying vec3 v_gerstnerStrain; // Strain of the Gerstner waves (dDx/dx, dDz/dz, dDx/dz): how they stretch the surface



  // Gerstner Wave
  // https://catlikecoding.com/unity/tutorials/flow/waves/
  vec3 GerstnerWave(
      vec4 waveParams, vec3 position, 
      inout vec3 tangent, inout vec3 binormal, inout vec3 strain){

    float amplitude = waveParams.y / 2.0;
    float T = max(waveParams.x, 0.1);
    // Deep-water dispersion relation: the wavenumber depends on the period only (k = w^2 / g).
    //
    // Removed clamp: this used to be
    //   amplitude = max(height, 0.01) / 2;  steepness = max(k * amplitude, 0.01);  wavelength = amplitude * 2PI / steepness;
    // Most likely there to avoid render artifacts / degenerate waves (zero height -> infinite wavelength).
    // But it was a lower bound and the wavelength came from the clamped steepness, so every wave with
    // k * amplitude < 0.01 (e.g. 10 s waves under 0.5 m, 5 s waves under 0.12 m) was rendered with a shorter
    // period than requested (0.2 m / 10 s was rendered at 6.4 s). Now k comes from T and a zero height is fine.
    // Note: a lower bound never prevented loops. Gerstner crests loop when the waves are too steep
    // (sum of k * amplitude over the waves > 1). If that shows up, limit the steepness without changing k
    // (e.g. scale down the horizontal displacement), so that the periods stay correct.
    // Keep in sync with Assets/Scripts/OceanAnalysis/gerstner.js.
    float k = 4.0 * PI * PI / (T * T * 9.8);
    float steepness = k * amplitude;
    // Direction from angle
    vec2 direction = vec2(sin(-waveParams.z), cos(-waveParams.z)); // Direction (negative for clockwise rotation)
    float phase = waveParams.w;

    // Velocity (related to gravity and wavelength)
    float velocity = sqrt(9.8 / k);
    
    // Normalize direction
    direction = normalize(direction);
    // Trochoidal wave movement
    //float f = k * (dot(direction, position.xz) - velocity * u_time); // + randomPhase
    float f = k * (dot(direction, position.xz) - velocity * u_time ) + phase;
    
    // Tangent
    tangent += vec3(
      -direction.x * direction.x * (steepness * sin(f)),
      direction.x * (steepness * cos(f)),
      -direction.x * direction.y * (steepness * sin(f))
    );

    // Binormal
    binormal += vec3(
      -direction.x * direction.y * (steepness * sin(f)),
      direction.y * (steepness * cos(f)),
      -direction.y * direction.y * (steepness * sin(f))
    );

    // Strain: derivatives of the horizontal displacement (the same terms as in the tangent and binormal, which are
    // normalised and lose them). 1 - steepness at the crest (squeezed), 1 + steepness in the trough (stretched)
    #ifndef SIMPLE_SHADING
    strain += -steepness * sin(f) * vec3(direction.x * direction.x, direction.y * direction.y, direction.x * direction.y);
    #endif

    return vec3(
      direction.x * (amplitude * cos(f)),
      amplitude * sin(f),
      direction.y * (amplitude * cos(f))
    );

  }


  // ******************************** //
  // Grid reprojection: position of a grid vertex projected on the sea plane (y = 0)
  vec3 gridToPlane(vec3 gridPosition) {
    // Scale the vertices to fall inside the viewport
    vec3 scaledPosition = gridPosition;
    scaledPosition.x = gridPosition.x * u_cameraViewportScale.x; // TODO EXTRA SCALING IF BIG WAVES?
    scaledPosition.y = gridPosition.y * u_cameraViewportScale.y; // TODO EXTRA SCALING (* 1.5?) IF BIG WAVES?

    // Move vertices in front of the camera
    vec3 worldPosFrontCamera = vec3(modelMatrix * vec4(scaledPosition, 1.0));

    // Project vertex in the XZ plane
    // Calculate intersection between plane and camera ray
    vec3 ray = normalize(worldPosFrontCamera - u_cameraGridPosition);
    float t = ray.y != 0.0 ? (0.0 - u_cameraGridPosition.y) / ray.y : -1.0;
    vec3 intersectionPoint = u_cameraGridPosition + ray * t;

    // A ray that does not meet the sea in front of the camera (at or above the horizon; below it when the camera is
    // under the water) goes to the horizon, in its own horizontal direction, from the camera the grid was built for.
    // This replaces a mirror of the point through the origin: it only worked with the camera near (0, 0) (objects
    // that drift take the camera far away), it folded the grid back over the visible sea (drawn twice), and a ray
    // parallel to the sea kept the camera's height (a strip of sea in the sky)
    if (t <= 0.0) {
      vec2 h = ray.xz;
      if (dot(h, h) < 1e-12) h = -vec2(u_cameraModelMatrix[2].x, u_cameraModelMatrix[2].z); // Straight up / down: forward
      intersectionPoint = vec3(u_cameraUserPosition.x, 0.0, u_cameraUserPosition.z) + vec3(normalize(h), 0.0).xzy * u_horizonDistance;
    }
    return intersectionPoint;
  }


${FOAM_STATE_GLSL}
${FOAM_DISPLACEMENT_GLSL}

  // Displacement of an FFT cascade at rest position xz. Mip level from the size of the mesh: where the mesh is coarser
  // than the texels, it takes the filtered displacement instead of aliasing it
  float cascadeLod(float size, float n, float footprint) {
    return clamp(log2(max(footprint, 1e-6) * n / size), 0.0, log2(n));
  }
  vec3 cascadeDisplacement(sampler2D map, float size, float n, vec2 xz, float footprint) {
    return textureLod(map, xz / size + 0.5 / n, cascadeLod(size, n, footprint)).xyz;
  }


  void main() {

    // ******************************** //
    // Grid reprojection
    vec3 intersectionPoint = gridToPlane(position);
    // Distance between this vertex and its neighbours on the sea plane: the size of the mesh here (adaptive:
    // centimetres near the camera, metres far away). Ripples shorter than ~3 vertices are not put on the geometry
    // Only the FFT cascades need it (two more projections per vertex): not in SIMPLE_SHADING
    #ifndef SIMPLE_SHADING
    float footprint = max(distance(gridToPlane(position + vec3(u_gridStep.x, 0.0, 0.0)), intersectionPoint),
                          distance(gridToPlane(position + vec3(0.0, u_gridStep.y, 0.0)), intersectionPoint));
    #endif

    // ******************************** //


    // Get position
    vec3 modPos = intersectionPoint; // position;

    // Attenuate waves as they get further away form the center (avoids artifacts)
    float distanceToCenter = distance(vec3(0.0, 0.0, 0.0), intersectionPoint);
    float distanceStart = 200.0;
    distanceToCenter = min(10000.0, max(distanceStart, distanceToCenter));
    float distanceFactor = max(0.0001, distanceStart/(distanceToCenter));
    distanceFactor = 1.0;

    // Declare tangent and binormal
    vec3 tangent = vec3(1.0, 0.0, 0.0);
    vec3 binormal = vec3(0.0, 0.0, 1.0);
    vec3 strain = vec3(0.0);


    // Gerstner Waves (the discrete waves), chained: each one is evaluated at the position displaced by the previous ones
    // Iterate over all the waves (none when the sea is only an FFT sea)
    int numTexels = int(u_imgSize.x * u_imgSize.y);
    for (int n = 0; n < numTexels; n++){
      if (n >= u_numWaves) break;
      int i = n % int(u_imgSize.x);
      int j = n / int(u_imgSize.x);
      {
        // u_paramsTexture(period, wave height, direction, phase), sampled at the centre of the texel
        vec4 params = texture2D(u_paramsTexture, vec2((float(i) + 0.5)/u_imgSize.x, (float(j) + 0.5)/u_imgSize.y));
        // Skip if height or steepness are zero
        //if (params.r == 0.0 || params.g == 0.0){

        //} else {

          // Wave height encoded
          params.y = params.y * u_maxEncodedWaveHeight;
          // Period encoded
          params.x = params.x * u_maxEncodedPeriod;
          // Direction
          params.z = params.z * 360.0 * PI / 180.0;
          // Phase
          params.w = params.w * 360.0 * PI / 180.0;
          
          // Interate position
          modPos += GerstnerWave(params, modPos, tangent, binormal, strain);
          
          // Attenuation
          //modPos.y *= distanceFactor;
          //tangent.x /= distanceFactor;
          //binormal.z /= distanceFactor;
          tangent = normalize(tangent);
          binormal = normalize(binormal);
        //}
      }
    }


    // Normal
    vec3 normal = normalize(cross(binormal, tangent));
    v_Normal = normalize(normal.xyz);
    v_gerstnerStrain = strain;

    // FFT cascades (sea and ripples): displacement at the rest position (Tessendorf: linear superposition of
    // trochoidal components), added after the discrete waves, like in the analysis
    #ifndef SIMPLE_SHADING
    if (u_fftEnabled) {
      vec3 seaDisplacement = cascadeDisplacement(u_fftDisplacement, u_fftSize, u_fftN, intersectionPoint.xz, footprint);
      // Waves damped where they have broken (OceanShaderChunks.js)
      if (u_foamEnabled)
        seaDisplacement = dampedSeaDisplacement(seaDisplacement, intersectionPoint.xz / u_fftSize + 0.5 / u_fftN,
                                                cascadeLod(u_fftSize, u_fftN, footprint));
      modPos += seaDisplacement;
    }
    if (u_rippleEnabled)
      modPos += cascadeDisplacement(u_rippleDisplacement, u_rippleSize, u_rippleN, intersectionPoint.xz, footprint);
    #endif

    // World position
    //vec4 worldPosition = modelMatrix * vec4(modPos, 1.0);
    //v_WorldPosition = worldPosition.xyz;
    v_WorldPosition = intersectionPoint;
    v_wavePosition = modPos;


    // Screen space position
    //gl_Position = projectionMatrix * modelViewMatrix * vec4(modPos, 1.0);
    gl_Position = projectionMatrix * viewMatrix * vec4(modPos, 1.0);
  }
  `;












export const OceanProjectedGridFragShader = /* glsl */`

  #define PI 3.141592653589793
  // SIMPLE_SHADING: mediump is enough for colours and normals (half the register cost on mobile GPUs). The positions
  // come from the vertex shader in highp; only the fog distance uses them here
  #ifdef SIMPLE_SHADING
  precision mediump float;
  #else
  precision highp float;
  #endif

  varying highp vec3 v_WorldPosition; // Rest position of the surface point (projected grid on the plane y = 0)
  varying vec3 v_Normal;        // Normal of the Gerstner surface
  varying highp vec3 v_wavePosition;  // Position displaced by the Gerstner waves and the FFT cascades
  varying vec3 v_gerstnerStrain; // Strain of the Gerstner waves (dDx/dx, dDz/dz, dDx/dz)
  // The objects seen through the water: the objects alone, colour and depth (Assets/Ocean/Transmission.js)
  uniform bool u_transmissionEnabled;
  uniform sampler2D u_sceneColor;
  uniform sampler2D u_sceneDepth;
  uniform vec2 u_resolution;       // Drawing buffer (pixels)
  uniform mat4 u_invViewProj;      // Clip space to world
  uniform vec3 u_waterAbsorption;  // Beam attenuation c, 1/m (red, green, blue)
  uniform vec3 u_waterDiffuse;     // Diffuse attenuation Kd of the light coming down, 1/m
  uniform mat4 u_viewProj;         // World to clip space
  uniform vec4 u_objectRect;       // Screen box of the object (uv: min x, min y, max x, max y)
  uniform float u_focalPx;         // Pixels of u_sceneColor per unit of tan(angle)

  uniform vec2 u_rippleTailSigma2;        // Slope variance finer than the ripple grid (upwind, crosswind)
  uniform float u_rippleStrain;           // Ripples strained by the long waves. 0: off, 1: Longuet-Higgins & Stewart
  uniform vec2 u_windDirection;           // Direction the wind blows towards, in the xz plane (unit)

  // Surface slicks (Assets/Ocean/Slicks.js): bands and patches where the waves shorter than ~1 m are damped
  uniform sampler2D u_slicks;             // R: equalised field (slick where R < coverage), G: mask at the coverage, mipmapped
  uniform bool u_slicksEnabled;
  uniform float u_slickCoverage;
  uniform vec4 u_slickAxes;               // (along x, along z, 1 / (stretch tile), 1 / tile): bands along 'along'
  uniform float u_slickN;                 // Texels of the tile
  uniform float u_slickDamp;              // Amplitude factor of the short waves in a slick
  uniform float u_slickLod;               // Mip of the ripple maps where the damped waves are averaged out
  uniform float u_slickPhi[16];           // Per mip: share of the cascade slope variance finer than it that is damped

  // Sun and moon (Assets/Sky/SkyEntity.js). Light values are pre-exposed (times the exposure of the eye adaptation),
  // so they stay of the order of 1 day and night (mediump), and the colour is tone mapped with hdr(color, 1)
  uniform vec3 u_sunDirection;            // From the surface towards the sun (unit)
  uniform vec3 u_sunColor;                // Sun irradiance at the surface (after the atmosphere), pre-exposed
  uniform vec3 u_moonDirection;
  uniform vec3 u_moonColor;               // Moon irradiance at the surface, pre-exposed

  // Sky: radiance of the sky (atmosphere and clouds, Assets/Sky/SkyCube.js) in a cube map, with mipmaps. Stored
  // pre-exposed for the exposure of its render: times u_skyExposure gives the current exposure
  uniform samplerCube u_skyCube;
  uniform float u_skyExposure;
  uniform float u_skyTexel;               // rad, one texel of the base level
  uniform float u_skyMaxLod;              // Last mip level (1 texel per face)
  uniform vec3 u_skyZenith;               // Gradient until the cube is ready (and without it), pre-exposed
  uniform vec3 u_skyHorizon;
  // Shadows of the clouds on the sea (Assets/Sky/Clouds.js): transmittance of the sun light through the clouds over
  // a window of +-u_cloudShadowWindow km around the origin, x east, z south
  uniform sampler2D u_cloudShadow;
  uniform bool u_cloudShadowOn;
  uniform float u_cloudShadowWindow;

  // FFT cascades (Assets/Ocean/FFTOcean.js), mipmapped: sea (u_fft*) and surface ripples (u_ripple*)
  uniform bool u_fftEnabled;
  uniform sampler2D u_fftSlopes; // (hx, hz, Dxx, Dzz)
  uniform sampler2D u_fftExtra;  // (Dxz, hx^2, hz^2, hx hz)
  uniform float u_fftSize;
  uniform float u_fftN;
  uniform bool u_rippleEnabled;
  uniform sampler2D u_rippleSlopes;
  uniform sampler2D u_rippleExtra;
  uniform float u_rippleSize;
  uniform float u_rippleN;
  uniform bool u_skyReady;

  // Whitecaps (Assets/Ocean/Foam.js)
  uniform bool u_foamEnabled;
  uniform sampler2D u_foam;        // (foam, active breaking, bubbles, J) on the grid of the FFT sea, mipmapped
  uniform sampler2D u_foamDetail;  // Structure of the foam finer than its texture, uniform histogram
  uniform float u_foamDetailSize;  // Tile of the detail (m)
  uniform float u_foamDetailN;     // Its texels
  uniform float u_foamStretch;     // Stretch of the detail along the wind (foam streaks in strong winds)
  uniform float u_foamRippleDamping; // How much the foam damps the ripples under it (0: not at all)
  uniform float u_foamThreshold;   // Jacobian below which a crest of scale 0 breaks (debug view)
  // Shared with the vertex shader: highp, as there (SIMPLE_SHADING makes the fragment shader mediump)
  uniform sampler2D u_foamCollapse; // See the vertex shader
  uniform highp float u_collapseStrength;
  uniform highp float u_trailDamping;
  uniform highp float u_foamRadiusLod;
  uniform float u_foamLambda0;     // m, wavelength of the breakers of scale 0 (x 2 per scale)
  // Small breakers (waves of ~1-4 m), from the ripple FFT strained by the long waves, without state
  uniform bool u_smallEnabled;
  uniform vec2 u_smallLevels;      // Mip levels of the ripple maps: the waves longer than ~1 m and ~2 m
  uniform vec2 u_smallThreshold;   // Jacobian below which they break
  uniform vec2 u_smallWidth;       // From no foam to full foam
  uniform float u_smallShape;          // 0: thin breaking crests .. 1: patches
  uniform vec2 u_smallCrestLevels;    // 'Crests' end: mip levels, line threshold and ramp of the shorter ripples' crests
  uniform vec2 u_smallCrestOffset;
  uniform vec2 u_smallCrestWidth;
  uniform float u_smallExpected;   // Their mean coverage, where they are finer than the pixel
  uniform float u_smallFoam;       // Ripple whitecaps drawn: 0 off .. 1 dense (their foam value is source x this)
  uniform float u_smallFoamScale;  // Their lace pattern, x the scale of the detail
  uniform float u_sprayFoamScale;  // Lace pattern of the spray foam, x the scale of the detail
  // Ripple foam with memory (Assets/Ocean/RippleFoam.js): the foam of the small breakers (0..1), around the camera, at
  // the rest position: it fades and leaves a trail. Beyond its window, the small breakers without memory
  uniform bool u_rippleFoamEnabled;
  uniform sampler2D u_rippleFoam;
  uniform vec3 u_rippleFoamWindow; // (min x, min z, side) in metres
  uniform float u_rippleFoamMeanLod; // Its last mip level: the mean over the window
  uniform float u_smallCrest;      // Breaking crest of the small breakers drawn: 0 off .. 1 dense
  uniform float u_sprayFoamFull;   // Summed droplet area that makes the maximum foam
  uniform float u_sprayFoamLog;    // Steepness of the logarithm: how much foam the first droplets make
  uniform float u_sprayFoamMax;    // Maximum of the spray foam
  uniform float u_seaSigmaJ;       // Standard deviation of the Jacobian of the FFT sea (gate of the small breakers)
  // Spray foam (Assets/Ocean/Spray.js): the droplets that landed, merged (fraction of the surface covered), around the
  // camera, at the rest position
  uniform bool u_sprayFoamEnabled;
  uniform sampler2D u_sprayFoam;
  uniform vec3 u_sprayFoamWindow;  // (min x, min z, side) in metres

  // 0: final colour, 1: Fresnel, 2: normal, 3: roughness (red upwind, green crosswind), 4: resolved ripple slopes,
  // 5: stretch of the surface by the long waves (red squeezed, blue stretched), 6: foam (red drawn foam, green
  // breaking, blue trail damping), 7: Jacobian of the damped FFT sea (grey 0..2, red below the breaking threshold,
  // green breaking, blue collapse, yellow folded), 8: foam by breaking scale (blue small .. red large, green: small
  // breakers of the ripples)
  uniform int u_debugView;

  // Fog
  uniform float u_fogDensity;

  // Special uniforms for rendering frames
  // Grayscale
  uniform bool u_grayscale;
  // Render wave heights
  uniform bool u_paintWaveHeight;
  uniform float u_maxWaveHeight;

  const vec3 OCEAN_COLOR = vec3(0.016, 0.064, 0.192);
  // Light from the water body: OCEAN_COLOR x (WATER_SKY x sky ambient radiance + WATER_SUN x sun irradiance x N.L).
  // Scaled so that a day sky (sun 45° high, exposure 0.4: SkyState.js DAY_EXPOSURE) gives the water of the previous
  // fixed sky. WATER_SUN = 1 / (SUN_E x DAY_EXPOSURE) (Assets/Sky/Atmosphere.js): the sun term is then the
  // transmittance of the sun, as before
  const float WATER_SKY = 2.0;
  const float WATER_SUN = 1.0 / (160.0 * 0.4);
  // Sun glitter: irradiance x the reflectance of the rough surface (physical: 1)
  const float SUN_GLITTER = 1.0;
  // Whitecaps: diffuse reflectance of fresh and aged foam (lower in the red: the water in the foam absorbs it), the
  // bubble cloud under the surface (turquoise). Foam is Lambertian: sky radiance + sun irradiance x cos / pi
  const vec3 FOAM_FRESH = vec3(0.78, 0.84, 0.86);
  const vec3 FOAM_AGED = vec3(0.45, 0.52, 0.55);
  const vec3 BUBBLE_COLOR = vec3(0.012, 0.06, 0.05);
  const float FOAM_SUN = 1.0 / PI;


  // https://github.com/dli/waves/blob/master/simulation.js
  vec3 hdr (vec3 color, float exposure) {
      return 1.0 - exp(-color * exposure);
  }

  // Sky seen in a direction whose elevation has sine y: gradient from the horizon to the zenith
  vec3 skyRadiance(float y) {
    return mix(u_skyHorizon, u_skyZenith, sqrt(clamp(y, 0.0, 1.0)));
  }

  // Sky reflected in direction R. Rough water reflects a cone of directions of about "spread" radians: a blurrier
  // mip level of the cube map
  vec3 skyReflection(vec3 R, float spread) {
    if (!u_skyReady)
      return 0.25 * skyRadiance(R.y - spread) + 0.5 * skyRadiance(R.y) + 0.25 * skyRadiance(R.y + spread);
    // A ray reflected downwards (back of a steep crest) would hit another wave and see the sky from there: mirror it
    // upwards (below the horizon the cube holds the haze over the far sea, not the sky)
    vec3 dir = normalize(vec3(R.x, max(abs(R.y), 0.05), R.z));
    float lod = clamp(log2(max(spread, 1e-4) / u_skyTexel), 0.0, u_skyMaxLod);
    return textureLod(u_skyCube, dir, lod).rgb * u_skyExposure;
  }

  // Transmittance of the clouds towards direction D (alpha of the sky cube; slightly blurred: penumbra)
  float cloudTransmittance(vec3 D) {
    if (!u_skyReady) return 1.0;
    return textureLod(u_skyCube, D, 1.5).a;
  }

  // Direct sun light reaching the sea at xz (m): the cloud shadow map near the observer, the clouds in front of the
  // sun seen from the observer beyond it
  float sunVisibilityAt(vec2 xz, vec3 L) {
    float fromObserver = cloudTransmittance(L);
    if (!u_cloudShadowOn) return fromObserver;
    vec2 uv = xz / (2000.0 * u_cloudShadowWindow) + 0.5;
    float inside = 1.0 - smoothstep(0.42, 0.5, max(abs(uv.x - 0.5), abs(uv.y - 0.5)));
    return mix(fromObserver, texture2D(u_cloudShadow, clamp(uv, 0.0, 1.0)).r, inside);
  }

  // Ambient radiance of the sky (mean over the upper hemisphere, about): lights the water body and the foam
  vec3 skyAmbient() {
    if (!u_skyReady) return 0.5 * u_skyZenith + 0.5 * u_skyHorizon;
    return textureLod(u_skyCube, vec3(0.0, 1.0, 0.0), u_skyMaxLod).rgb * u_skyExposure;
  }

  // Slope variance of the surface along the azimuth of direction D (D projected on the tangent plane Tu, Tc)
  float slopeVarianceAlong(vec3 D, vec3 Tu, vec3 Tc, vec2 sigmaSq) {
    float du = dot(D, Tu), dc = dot(D, Tc);
    return (du * du * sigmaSq.x + dc * dc * sigmaSq.y) / max(du * du + dc * dc, 1e-6);
  }

  // Fresnel reflectance averaged over Gaussian slopes of standard deviation sigmaV (Bruneton et al. 2010).
  // With sigmaV = 0 it is the Schlick term (1 - cos)^5. Used as 0.02 + 0.98 * meanFresnel.
  float meanFresnel(float cosThetaV, float sigmaV) {
    return pow(1.0 - cosThetaV, 5.0 * exp(-2.69 * sigmaV)) / (1.0 + 22.7 * pow(sigmaV, 1.5));
  }

  float erfcApprox(float x) {
    return 2.0 * exp(-x * x) / (2.319 * x + sqrt(4.0 + 1.52 * x * x));
  }

  // Smith shadowing / masking for Gaussian slopes of variance sigmaSq
  float smithLambda(float cosTheta, float sigmaSq) {
    cosTheta = clamp(cosTheta, 0.01, 0.9999);
    float v = min(20.0, cosTheta / sqrt((1.0 - cosTheta * cosTheta) * 2.0 * sigmaSq));
    return max(0.0, (exp(-v * v) - v * sqrt(PI) * erfcApprox(v)) / (2.0 * v * sqrt(PI)));
  }

  // Sun reflected by a surface whose slopes are Gaussian around N, with variances sigmaSq along Tu and Tc
  // (Bruneton et al. 2010). Multiply by the sun irradiance.
  float reflectedSunRadiance(vec3 L, vec3 V, vec3 N, vec3 Tu, vec3 Tc, vec2 sigmaSq) {
    vec3 H = normalize(L + V);
    float zH = max(dot(H, N), 1e-3);
    float zetaU = dot(H, Tu) / zH; // Slopes of the facets that reflect the sun into the camera
    float zetaC = dot(H, Tc) / zH;
    float p = exp(-0.5 * (zetaU * zetaU / sigmaSq.x + zetaC * zetaC / sigmaSq.y)) / (2.0 * PI * sqrt(sigmaSq.x * sigmaSq.y));
    float zL = max(dot(L, N), 0.01);
    float zV = max(dot(V, N), 0.01);
    float sigmaL2 = slopeVarianceAlong(L, Tu, Tc, sigmaSq);
    float sigmaV2 = slopeVarianceAlong(V, Tu, Tc, sigmaSq);
    float fresnel = 0.02 + 0.98 * pow(1.0 - clamp(dot(V, H), 0.0, 1.0), 5.0);
    float zH2 = zH * zH;
    return fresnel * p / ((1.0 + smithLambda(zL, sigmaL2) + smithLambda(zV, sigmaV2)) * zV * zH2 * zH2 * 4.0);
  }



  // Slopes and Jacobian of an FFT cascade at rest position xz, at the mip level of the pixel (trilinear filtering):
  // adds (hx, hz, Dxx, Dzz) to s and Dxz to dxz. Its mipmaps of the squared slopes keep the slope variance finer than
  // that level (LEAN mapping); returned as a symmetric tensor (xx, zz, xz)
  vec3 sampleCascade(sampler2D slopes, sampler2D extra, float size, float n, vec2 xz, inout vec4 s, inout float dxz) {
    vec2 uv = xz / size + 0.5 / n;
    vec4 a = texture2D(slopes, uv); // (hx, hz, Dxx, Dzz)
    vec4 b = texture2D(extra, uv);  // (Dxz, hx^2, hz^2, hx hz)
    s += a;
    dxz += b.x;
    return vec3(max(0.0, b.y - a.x * a.x), max(0.0, b.z - a.y * a.y), b.w - a.x * a.y);
  }

  // Slope variance tensor (xx, zz, xz) as (upwind, crosswind) variances for the wind direction windU
  vec2 toWindFrame(vec3 v, vec2 windU) {
    return max(vec2(0.0), vec2(
      windU.x * windU.x * v.x + 2.0 * windU.x * windU.y * v.z + windU.y * windU.y * v.y,
      windU.y * windU.y * v.x - 2.0 * windU.x * windU.y * v.z + windU.x * windU.x * v.y));
  }

  // (Upwind, crosswind) variances as a tensor (xx, zz, xz)
  vec3 fromWindFrame(vec2 uc, vec2 windU) {
    return vec3(uc.x * windU.x * windU.x + uc.y * windU.y * windU.y,
                uc.x * windU.y * windU.y + uc.y * windU.x * windU.x,
                (uc.x - uc.y) * windU.x * windU.y);
  }

  // RIPPLES STRAINED BY THE LONG WAVES (Longuet-Higgins & Stewart 1960, "Changes in the form of short gravity waves on
  // long waves and tidal currents"). The orbital velocity of a long wave converges on its front face and diverges on its
  // back face, so a patch of surface is squeezed at the crest and stretched in the trough by J = 1 - ak cos(phase)
  // (the Jacobian of the horizontal displacement). The ripples riding on it change with it, only along the direction
  // of the squeeze: their wavenumber and their amplitude both scale by 1 / J, so their slope by 1 / J^2. Steeper and
  // shorter on the crests, longer and smoother in the troughs; ripples whose crests lie along the stretch do not change.
  //
  // principalStretch, inverseStretch, hash12, valueNoise, smallBreakerSource
${SMALL_BREAKERS_GLSL}

  // RIPPLE FIELD LOOP (Assets/Ocean/RippleLoop.js), 'low' quality (SIMPLE_SHADING): the ripples precomputed as a looping
  // animation in a texture array, two frames blended. Texels (su, sc, su^2, sc^2) in the wind frame, slopes mapped to
  // [0, 1] by u_rippleLoopScale; their mipmaps keep the slope variance finer than the pixel (LEAN)
  #ifdef RIPPLE_LOOP
  uniform mediump sampler2DArray u_rippleLoop;
  uniform bool u_rippleLoopEnabled;
  uniform vec3 u_rippleLoopFrames; // (frame a, frame b, weight of b), computed on the CPU (no u_time in mediump)
  uniform float u_rippleLoopScale;

  // slope: (dh/dx, dh/dz) of the ripples at the rest position xz. variance: slope variance finer than the pixel
  // (upwind, crosswind), like the roughness
  void sampleRippleLoop(highp vec2 xz, out vec2 slope, out vec2 variance) {
    highp vec2 uv = xz / u_rippleSize; // highp: xz reaches ~1e4 m
    vec4 t = mix(texture(u_rippleLoop, vec3(uv, u_rippleLoopFrames.x)),
                 texture(u_rippleLoop, vec3(uv, u_rippleLoopFrames.y)), u_rippleLoopFrames.z);
    vec2 s = (t.xy * 2.0 - 1.0) * u_rippleLoopScale; // (along, across) the ripple direction
    vec2 m2 = t.zw * (u_rippleLoopScale * u_rippleLoopScale);
    variance = max(vec2(0.0), m2 - s * s);
    vec2 w = u_windDirection;
    slope = vec2(w.x * s.x - w.y * s.y, w.y * s.x + w.x * s.y);
  }
  #endif

  // DETAIL RIPPLES (RippleSpectrum.js generateDetailRipples): the centimetre ripples finer than the ripple grid, a
  // looping texture like the ripple loop above (same texels), on a tile of u_detailSize metres sampled rotated by
  // u_detailRotation (cos, sin) so that its repeat is not aligned with the axes. Its slopes are along / across the
  // ripple direction. Near the camera they draw sharp centimetre ripples; farther, the mipmaps turn them into their
  // slope variance: the roughness they replace (the CPU takes them out of u_rippleTailSigma2)
  #ifdef DETAIL_RIPPLES
  uniform mediump sampler2DArray u_detailLoop;
  uniform bool u_detailEnabled;
  uniform vec3 u_detailFrames;     // (frame a, frame b, weight of b)
  uniform float u_detailScale;     // Slope of texel value 1
  uniform float u_detailSize;      // Tile (m)
  uniform vec2 u_detailRotation;   // (cos, sin) of the rotation of the pattern

  void sampleDetailLoop(highp vec2 xz, out vec2 slope, out vec2 variance) {
    highp vec2 uv = mat2(u_detailRotation.x, u_detailRotation.y, -u_detailRotation.y, u_detailRotation.x) * xz / u_detailSize;
    vec4 t = mix(texture(u_detailLoop, vec3(uv, u_detailFrames.x)),
                 texture(u_detailLoop, vec3(uv, u_detailFrames.y)), u_detailFrames.z);
    vec2 s = (t.xy * 2.0 - 1.0) * u_detailScale; // (along, across) the ripple direction
    vec2 m2 = t.zw * (u_detailScale * u_detailScale);
    variance = max(vec2(0.0), m2 - s * s);
    vec2 w = u_windDirection;
    slope = vec2(w.x * s.x - w.y * s.y, w.y * s.x + w.x * s.y);
  }
  #endif

  // SURFACE SLICKS: fraction of the pixel covered by a slick at rest position xz. Near the camera, the field thresholded
  // at the coverage (sharp edges along its smooth isolines); where its texels are finer than the pixel, the mipmapped
  // mask (the slick fraction of the pixel area, so distant bands fade instead of aliasing)
  float slickMask(highp vec2 xz) {
    if (!u_slicksEnabled || u_slickCoverage <= 0.0) return 0.0;
    vec2 along = u_slickAxes.xy;
    highp vec2 uv = vec2(dot(xz, along) * u_slickAxes.z, dot(xz, vec2(-along.y, along.x)) * u_slickAxes.w);
    vec2 t = texture2D(u_slicks, uv).rg;
    float texels = max(length(dFdx(uv)), length(dFdy(uv))) * u_slickN;
    float edge = max(fwidth(t.r), 1.0 / 255.0);
    float near = 1.0 - smoothstep(u_slickCoverage - edge, u_slickCoverage + edge, t.r);
    return mix(near, t.g, smoothstep(0.5, 2.0, texels));
  }

  // Share of the cascade's slope variance finer than mip level lod that the slicks damp (shorter than their wavelength)
  float slickPhi(float lod) {
    float l = clamp(lod, 0.0, 14.999);
    int i = int(l);
    return mix(u_slickPhi[i], u_slickPhi[i + 1], fract(l));
  }

  // T V T^t for a symmetric tensor v = (xx, zz, xz)
  vec3 transformTensor(mat2 T, vec3 v) {
    mat2 R = T * mat2(v.x, v.z, v.z, v.y) * mat2(T[0][0], T[1][0], T[0][1], T[1][1]);
    return vec3(R[0][0], R[1][1], 0.5 * (R[0][1] + R[1][0]));
  }


${FOAM_STATE_GLSL}
${UNDERWATER_GLSL}

  // World position of the point of the depth target at screen uv
  vec3 worldFromDepth(vec2 uv, float depth) {
    vec4 p = u_invViewProj * vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
    return p.xyz / p.w;
  }

  // Foam at rest position xz for a foam value (mean coverage): (fraction of the pixel covered, thickness 0..1). Near
  // the camera the detail texture draws it: foam where detail < foam, so as the foam ages it breaks into a network of
  // edges and patches instead of fading out evenly (the detail has a uniform histogram, so the mean coverage is
  // kept), thicker where the foam is well above the detail. Far away, where the detail is finer than the pixel, the
  // mean coverage itself (the mipmaps of the foam texture average it)
  vec2 foamPattern(vec2 xz, vec2 windU, float foam) {
    vec2 uv = vec2(dot(xz, windU) / u_foamStretch, dot(xz, vec2(-windU.y, windU.x))) / u_foamDetailSize;
    float detail = texture2D(u_foamDetail, uv).r;
    float texels = max(length(dFdx(uv)), length(dFdy(uv))) * u_foamDetailN;
    float fade = smoothstep(1.0, 16.0, texels);
    float edge = detail * 0.85;
    float sharp = smoothstep(edge, edge + 0.1, foam); // 0 without foam, 1 with fresh foam
    float thickness = clamp((foam - edge) * 2.5, 0.0, 1.0);
    return mix(vec2(sharp, thickness), vec2(foam), fade);
  }


  void main(){

    #ifdef SIMPLE_SHADING
    // ******************************** //
    // SIMPLE SHADING: geometric (Gerstner) normal only
    if (u_paintWaveHeight){
      float value = (v_wavePosition.y + u_maxWaveHeight) / (u_maxWaveHeight * 2.0);
      gl_FragColor = vec4(value, value, value, 1.0);
      return;
    }
    vec3 V = normalize(cameraPosition - v_wavePosition);
    bool underwater = u_uwOn; // The camera's side of the surface, the same for all pixels (Underwater.js)
    vec3 N = normalize(v_Normal);
    vec2 rippleVariance = vec2(0.0);
    // Slicks: the ripples damped as a whole here (no split by wavelength in this simple shading)
    float slick = slickMask(v_WorldPosition.xz);
    float slickD = mix(1.0, u_slickDamp, slick);
    #ifdef RIPPLE_LOOP
    if (u_rippleLoopEnabled) {
      vec2 rippleSlope;
      sampleRippleLoop(v_WorldPosition.xz, rippleSlope, rippleVariance);
      rippleSlope *= slickD;
      rippleVariance *= slickD * slickD;
      vec2 slope = -N.xz / max(N.y, 0.05) + rippleSlope;
      N = normalize(vec3(-slope.x, 1.0, -slope.y));
    }
    #endif
    #ifdef DETAIL_RIPPLES
    if (u_detailEnabled) {
      vec2 detailSlope, detailVariance;
      sampleDetailLoop(v_WorldPosition.xz, detailSlope, detailVariance);
      vec2 slope = -N.xz / max(N.y, 0.05) + detailSlope * slickD;
      N = normalize(vec3(-slope.x, 1.0, -slope.y));
      rippleVariance += detailVariance * (slickD * slickD);
    }
    #endif
    if (underwater) N = -N;
    float cosV = clamp(dot(V, N), 0.0, 1.0);
    #ifdef ROUGH_FRESNEL
    // Slope variance finer than the mesh, along the view direction (frame along / across the wind): the tail and the
    // ripples of the loop finer than the pixel
    vec2 sigmaSq = u_rippleTailSigma2 * (slickD * slickD) + rippleVariance + vec2(2e-4);
    vec3 wind3 = vec3(u_windDirection.x, 0.0, u_windDirection.y);
    vec3 Tu = normalize(wind3 - N * dot(N, wind3));
    vec3 Tc = cross(N, Tu);
    float sigmaV = sqrt(slopeVarianceAlong(V, Tu, Tc, sigmaSq));
    float fresnel = 0.02 + 0.98 * meanFresnel(cosV, sigmaV);
    #else
    float sigmaV = 0.0;
    float fresnel = 0.02 + 0.98 * pow(1.0 - cosV, 5.0); // Schlick
    #endif
    vec3 R = reflect(-V, N);
    #ifdef SKY_CUBEMAP
    vec3 sky = skyReflection(R, 2.0 * sigmaV);
    #else
    vec3 sky = skyRadiance(R.y);
    #endif
    vec3 L = normalize(u_sunDirection);
    float sunUp = L.y > 0.0 && !underwater ? cloudTransmittance(L) : 0.0; // Hidden by the clouds
    // Sun highlight (Phong, as in the first version: no roughness, so a single sharp reflection), and the moon's
    vec3 sun = sunUp * (5.0 / 6.0) * SUN_GLITTER * pow(max(0.0, dot(R, L)), 80.0) * u_sunColor;
    vec3 Lm = normalize(u_moonDirection);
    if (Lm.y > 0.0 && !underwater) sun += cloudTransmittance(Lm) * (5.0 / 6.0) * pow(max(0.0, dot(R, Lm)), 80.0) * u_moonColor;
    float diffuse = sunUp * max(0.0, dot(N, L));
    vec3 water = OCEAN_COLOR * (WATER_SKY * skyAmbient() + WATER_SUN * diffuse * u_sunColor);
    vec3 color = fresnel * sky + (1.0 - fresnel) * water + sun;
    if (u_debugView == 1) { gl_FragColor = vec4(vec3(fresnel), 1.0); return; }
    if (u_debugView == 2) { gl_FragColor = vec4(N.x * 0.5 + 0.5, N.y, N.z * 0.5 + 0.5, 1.0); return; }
    #else

    vec3 V = normalize(cameraPosition - v_wavePosition); // Towards the camera, from the displaced surface
    bool underwater = u_uwOn; // The camera's side of the surface, the same for all pixels (Underwater.js)
    vec3 geoNormal = normalize(v_Normal);

    // ******************************** //
    // FFT CASCADES (sea and ripples), at the rest position like the virtual buoy of the analysis.
    // Their fields add up (linear superposition): one normal from the summed slopes and Jacobian of the horizontal
    // displacement; their unresolved slope variances add up as roughness.
    vec2 xz = v_WorldPosition.xz;
    vec2 windU = u_windDirection;
    vec4 cs = vec4(0.0); // (hx, hz, Dxx, Dzz)
    float cDxz = 0.0;
    vec2 unresolved = vec2(0.0); // Slope variance finer than the pixel (upwind, crosswind)
    if (u_fftEnabled)
      unresolved += toWindFrame(sampleCascade(u_fftSlopes, u_fftExtra, u_fftSize, u_fftN, xz, cs, cDxz), windU);
    // Waves damped where they have broken (trail and collapse, as in the vertex shader): the FFT sea slopes and
    // Jacobian terms scale with its horizontal displacement, so the shading follows the softened shape
    // WHITECAPS (Assets/Ocean/Foam.js): foam state at the rest position, on the grid of the FFT sea
    vec4 foamState = vec4(0.0);
    float foamScale = 0.0, foamTrail = 0.0, foamCollapseAround = 0.0, foamDamp = 1.0;
    if (u_foamEnabled) {
      vec2 foamUV = xz / u_fftSize + 0.5 / u_fftN;
      foamState = texture2D(u_foam, foamUV);
      foamScale = foamScaleOf(foamState);
      vec4 around = textureLod(u_foam, foamUV, u_foamRadiusLod + 3.0 * foamScale);
      foamTrail = max(around.r, around.b) * (1.0 - around.g);
      foamCollapseAround = foamCollapse(foamUV, 0.0);
      foamDamp = (1.0 - u_trailDamping * foamTrail) * (1.0 - 0.6 * u_collapseStrength * foamCollapseAround);
      cs *= foamDamp;
      cDxz *= foamDamp;
    }
    // Jacobian of the FFT sea (damped): below 1 where the waves squeeze the surface into crests (Assets/Ocean/Foam.js)
    float seaJ = (1.0 + cs.z) * (1.0 + cs.w) - cDxz * cDxz;

    float foamCoverage = 0.0, foamThickness = 0.0;
    if (u_foamEnabled) {
      vec2 f = foamPattern(xz, windU, foamState.r);
      foamCoverage = f.x;
      foamThickness = f.y;
    }
    // Foam damps the short waves: smoother ripples under it (u_foamRippleDamping: up to this fraction, 0: off)
    float rippleDamp = 1.0 - u_foamRippleDamping * foamCoverage;

    // Ripples strained by the long waves (Gerstner + FFT sea; see principalStretch). Their slope gets 1 / J twice:
    //  - amplitude (Longuet-Higgins & Stewart): the inverse of the whole long-wave strain
    //  - wavenumber: the ripples are sampled at the rest position, so the displaced mesh already squeezes them; their
    //    slope follows by the chain rule. The normal below does it for the FFT sea (it sums the Jacobians), not for
    //    the Gerstner waves (their slopes are added): their inverse strain here
    // u_rippleStrain scales the strain (0: off, as before; > 1: exaggerated)
    vec3 gStrain = v_gerstnerStrain;
    vec3 longStrain = gStrain + vec3(cs.z, cs.w, cDxz); // Gerstner + FFT sea (the ripples are not added yet)
    // Off (x0): identity, skip the two inverses (uniform branch: the same for every pixel)
    mat2 rippleT = mat2(1.0);
    if (u_rippleStrain > 0.0)
      rippleT = inverseStretch(u_rippleStrain * gStrain) * inverseStretch(u_rippleStrain * longStrain);
    // SURFACE SLICKS (Assets/Ocean/Slicks.js): the waves shorter than the slick wavelength (~1 m) are damped by
    // u_slickDamp in a slick: the detail ripples and the tail (all centimetric) as a whole; the ripple cascade only
    // below its mip u_slickLod (its slopes minus their part longer than that), and its variance finer than the pixel
    // by the share of it that is short (slickPhi)
    float slick = slickMask(xz);
    float slickD = mix(1.0, u_slickDamp, slick);
    vec2 slickUV = xz / u_rippleSize + 0.5 / u_rippleN; // Derivatives outside the branches below
    float slickPixelLod = log2(max(max(length(dFdx(slickUV)), length(dFdy(slickUV))) * u_rippleN, 1e-6));

    vec3 rippleTensor = fromWindFrame(u_rippleTailSigma2, windU) * (slickD * slickD); // Tail: strained like the ripples

    vec4 rippleS = vec4(0.0); float rippleDxz = 0.0;
    if (u_rippleEnabled) {
      vec3 cascadeVariance = sampleCascade(u_rippleSlopes, u_rippleExtra, u_rippleSize, u_rippleN, xz, rippleS, rippleDxz);
      if (slick > 0.0) {
        float lodLong = max(u_slickLod, slickPixelLod);
        vec4 longS = textureLod(u_rippleSlopes, slickUV, lodLong);
        float longDxz = textureLod(u_rippleExtra, slickUV, lodLong).x;
        rippleS = longS + slickD * (rippleS - longS);
        rippleDxz = longDxz + slickD * (rippleDxz - longDxz);
        cascadeVariance *= 1.0 - slick * (1.0 - u_slickDamp * u_slickDamp) * slickPhi(slickPixelLod);
      }
      rippleTensor += cascadeVariance;
      rippleS.xy = rippleT * rippleS.xy;
      // Their own Jacobian (trochoidal ripples) scales like their slope
      mat2 rJ = rippleT * mat2(rippleS.z, rippleDxz, rippleDxz, rippleS.w);
      rippleS.zw = vec2(rJ[0][0], rJ[1][1]);
      rippleDxz = 0.5 * (rJ[0][1] + rJ[1][0]);
      rippleS *= rippleDamp; rippleDxz *= rippleDamp;
      cs += rippleS; cDxz += rippleDxz;
    }
    // Detail ripples (centimetre, finer than the ripple grid): their slope, strained and damped like the ripples, and
    // their variance finer than the pixel
    #ifdef DETAIL_RIPPLES
    if (u_detailEnabled) {
      vec2 detailSlope, detailVariance;
      sampleDetailLoop(xz, detailSlope, detailVariance);
      cs.xy += (rippleT * detailSlope) * (rippleDamp * slickD);
      rippleTensor += fromWindFrame(detailVariance, windU) * (slickD * slickD);
    }
    #endif
    unresolved += toWindFrame(transformTensor(rippleT, rippleTensor * (rippleDamp * rippleDamp)), windU); // Ripples finer than the pixel + tail

    // SMALL BREAKERS (waves of ~1-4 m, Assets/Ocean/Foam.js; smallBreakerSource in OceanShaderChunks.js): the
    // strained ripples where their crest breaks. Two stages, like the whitecaps:
    //  - breaking crest: while it breaks, dense white; everywhere, no memory
    //  - trail: the foam left behind (RippleFoam.js, with memory, around the camera): it fades and changes shape. Beyond
    //    its window, its mean over the window: the far sea is as whitish as the near sea
    // Drawn with a finer lace than the large whitecaps; where they are finer than the pixel, their mean coverage. None
    // on the foam of the large breakers
    float smallSource = 0.0, smallCoverage = 0.0;
    if (u_smallEnabled && u_rippleEnabled) {
      float largeMask = 1.0 - smoothstep(0.05, 0.3, foamState.r);
      float crest = smallBreakerSource(xz, seaJ, rippleT, rippleDamp) * largeMask;
      float trail = 0.0, trailMean = 0.0;
      if (u_rippleFoamEnabled) {
        vec2 fuv = (xz - u_rippleFoamWindow.xy) / u_rippleFoamWindow.z;
        float memory = smoothstep(0.0, 0.08, min(min(fuv.x, fuv.y), min(1.0 - fuv.x, 1.0 - fuv.y)));
        trailMean = textureLod(u_rippleFoam, vec2(0.5), u_rippleFoamMeanLod).r;
        trail = mix(trailMean, memory > 0.0 ? texture2D(u_rippleFoam, fuv).r : 0.0, memory) * largeMask;
      }
      smallSource = max(crest, trail);
      vec2 ruv = xz / u_rippleSize + 0.5 / u_rippleN;
      float pixelLod = log2(max(max(length(dFdx(ruv)), length(dFdy(ruv))) * u_rippleN, 1e-6));
      float far = min(1.0, u_smallExpected * u_smallCrest / 0.75 + u_smallFoam * trailMean) * largeMask;
      // The breaking crest: through the lace for patches; solid at the 'crests' end (u_smallShape 0), where it is a thin
      // line along the ripple crest that the holes of the lace would break up. The trail: always the lace
      float crestFoam = u_smallCrest * crest;
      float laced = foamPattern(xz * u_smallFoamScale, windU, max(crestFoam * u_smallShape, u_smallFoam * trail)).x;
      float near = max(laced, crestFoam * (1.0 - u_smallShape));
      smallCoverage = mix(near,
                          far, clamp(pixelLod - mix(u_smallCrestLevels.x, u_smallLevels.y, u_smallShape), 0.0, 1.0));
      smallSource = max(u_smallCrest * crest, 0.6 * u_smallFoam * trail); // Thickness: the crest is thick, fresh foam
    }
    // SPRAY FOAM: the droplets that fell back (Assets/Ocean/Spray.js), merged where they landed close together. Drawn
    // with the same lacy pattern as the whitecaps, finer (u_sprayFoamScale), fading out at the edges of its window
    float sprayFoam = 0.0, sprayCoverage = 0.0;
    if (u_sprayFoamEnabled) {
      vec2 suv = (xz - u_sprayFoamWindow.xy) / u_sprayFoamWindow.z;
      float edge = min(min(suv.x, suv.y), min(1.0 - suv.x, 1.0 - suv.y));
      if (edge > 0.0) {
        // Logarithmic: the first droplets make some foam at once, many more are needed to whiten the sea; capped at
        // the maximum, reached at u_sprayFoamFull
        float landed = texture2D(u_sprayFoam, suv).r / u_sprayFoamFull;
        float grown = min(1.0, log(1.0 + u_sprayFoamLog * landed) / log(1.0 + u_sprayFoamLog));
        sprayFoam = u_sprayFoamMax * grown * smoothstep(0.0, 0.05, edge);
        sprayCoverage = foamPattern(xz * u_sprayFoamScale, windU, sprayFoam).x;
      }
    }
    vec3 cT = vec3(1.0 + cs.z, cs.x, cDxz);
    vec3 cB = vec3(cDxz, cs.y, 1.0 + cs.w);
    vec3 cN = normalize(cross(cB, cT));
    vec2 cascadeSlope = -cN.xz / max(cN.y, 0.05); // d(height)/dx, d(height)/dz
    vec2 rippleSlope = rippleS.xy;

    // Render wave heights: the geometry (Gerstner waves and the ripples the mesh represents)
    if (u_paintWaveHeight){
      float value = (v_wavePosition.y + u_maxWaveHeight) / (u_maxWaveHeight * 2.0);
      gl_FragColor = vec4(value, value, value, 1.0);
      return;
    }

    // Normal: slopes of the Gerstner surface plus the resolved ripples (partial derivative blending,
    // https://blog.selfshadow.com/publications/blending-in-detail/)
    vec2 slope = -geoNormal.xz / max(geoNormal.y, 0.05) + cascadeSlope;
    vec3 N = normalize(vec3(-slope.x, 1.0, -slope.y));
    if (underwater) { N = -N; geoNormal = -geoNormal; }

    // Roughness: slope variance of everything finer than the pixel, in a frame along / across the wind
    vec2 sigmaSq = unresolved + vec2(2e-4);
    vec3 wind3 = vec3(windU.x, 0.0, windU.y);
    vec3 Tu = normalize(wind3 - N * dot(N, wind3));
    vec3 Tc = cross(N, Tu);

    // ******************************** //
    // LIGHTING
    // Fresnel, averaged over the unresolved slopes (no aliasing at grazing angles)
    float sigmaV2 = slopeVarianceAlong(V, Tu, Tc, sigmaSq);
    float fresnel = 0.02 + 0.98 * meanFresnel(clamp(dot(V, N), 0.0, 1.0), sqrt(sigmaV2));

    // Sky reflection. Rough water reflects a range of directions (about twice the slope spread)
    vec3 R = reflect(-V, N);
    vec3 sky = skyReflection(R, 2.0 * sqrt(sigmaV2));

    // Sun glitter
    vec3 L = normalize(u_sunDirection);
    // Direct sun light reaching the sea: dimmed by the clouds in front of the sun
    float sunVisible = L.y > 0.0 ? sunVisibilityAt(xz, L) : 0.0;
    vec3 sun = vec3(0.0);
    if (L.y > 0.0 && !underwater)
      sun = SUN_GLITTER * sunVisible * u_sunColor * reflectedSunRadiance(L, V, N, Tu, Tc, sigmaSq);
    // Moon glade: the same reflection of the moon
    vec3 Lm = normalize(u_moonDirection);
    if (Lm.y > 0.0 && !underwater)
      sun += cloudTransmittance(Lm) * u_moonColor * reflectedSunRadiance(Lm, V, N, Tu, Tc, sigmaSq);

    // Light from the water body (sky and sun light scattered up). With the rippled normal, so that the ripples still
    // show where the reflection is weak (looking down at the water)
    float diffuse = L.y > 0.0 ? max(0.0, dot(N, L)) * sunVisible : 0.0;
    vec3 skyLight = skyAmbient();
    vec3 water = OCEAN_COLOR * (WATER_SKY * skyLight + WATER_SUN * diffuse * u_sunColor);

    // Whitecaps: foam is a diffuse scatterer, lit by the sky (blurred sky cube) and the sun (wrapped: light goes
    // through the foam). Under it, the bubble cloud brightens the water, seen along the refracted ray at a depth of
    // ~0.15 the wavelength of the breakers (0.3 to 4 m). Large and small foam add up
    float allFoam = 1.0 - (1.0 - foamCoverage) * (1.0 - smallCoverage) * (1.0 - sprayCoverage);
    foamThickness = max(foamThickness, max(smallSource, 0.6 * sprayFoam));
    vec3 foamColor = vec3(0.0);
    if (u_foamEnabled) {
      float wrapLight = L.y > 0.0 ? clamp(dot(N, L) * 0.6 + 0.4, 0.0, 1.0) * sunVisible : 0.0;
      vec3 foamLight = skyLight + FOAM_SUN * wrapLight * u_sunColor;
      if (!underwater) {
        vec3 Rr = refract(-V, N, 1.0 / 1.33);
        float bubbleDepth = clamp(0.15 * u_foamLambda0 * exp2(3.0 * foamScale), 0.3, 4.0);
        vec2 bubbleXZ = xz + Rr.xz / max(-Rr.y, 0.25) * bubbleDepth;
        float bubbles = texture2D(u_foam, bubbleXZ / u_fftSize + 0.5 / u_fftN, 1.5).b;
        water += BUBBLE_COLOR * bubbles * foamLight;
      }
      foamColor = mix(FOAM_AGED, FOAM_FRESH, foamThickness) * foamLight;
    }

    // THE OBJECTS SEEN THROUGH THE WATER (Assets/Ocean/Transmission.js), inside the screen box of the object:
    // - the point of the object behind the surface along the view, if it is under the water (depth read): its depth;
    // - refraction (Snell): the ray bent by the surface (normal with the ripples) down to that depth, projected to the
    //   screen: the object looks raised, and the deeper it is the more the ripples scramble it;
    // - what is left of its light: exp(-c * path in the water along the bent ray - Kd * depth);
    // - blur: the image is read at a coarser level the wider the spread of the rays: the unresolved ripples bend them by
    //   ~(1 - 1/1.33) of their slope spread, the water scatters them by ~0.02 rad, along the path in the water.
    // It replaces part of the light of the water body; the reflection (Fresnel), the glitter and the foam stay on top
    vec2 suv = gl_FragCoord.xy / u_resolution;
    if (u_transmissionEnabled && !underwater && all(greaterThan(suv, u_objectRect.xy)) && all(lessThan(suv, u_objectRect.zw))) {
      float depth = texture2D(u_sceneDepth, suv).r;
      if (depth < 1.0) {
        vec3 P = worldFromDepth(suv, depth);
        float surfDist = distance(cameraPosition, v_wavePosition);
        float below = v_wavePosition.y - P.y;
        if (distance(cameraPosition, P) > surfDist + 0.01 && below > 0.0) {
          vec3 Rr = refract(-V, N, 1.0 / 1.33);
          float path = below / max(-Rr.y, 0.1);
          vec4 clip = u_viewProj * vec4(v_wavePosition + Rr * path, 1.0);
          vec2 ruv = clip.xy / clip.w * 0.5 + 0.5;
          float spread = 0.25 * sqrt(sigmaV2) + 0.02;
          float lod = log2(max(1.0, spread * path / surfDist * u_focalPx));
          vec4 seen = textureLod(u_sceneColor, ruv, lod); // Mipmaps: colour times coverage
          vec3 T = exp(-u_waterAbsorption * path - u_waterDiffuse * below);
          // Displayed colour of the object (sRGB) back to the radiance before hdr(): hdr(x) = 1 - exp(-x)
          vec3 seenRGB = seen.rgb / max(seen.a, 1e-3);
          vec3 object = -log(1.0 - clamp(pow(max(seenRGB, vec3(0.0)), vec3(1.0 / 2.2)), 0.0, 0.98));
          water = mix(water, object, T * seen.a);
        }
      }
    }

    vec3 color = fresnel * sky + (1.0 - fresnel) * water + sun;
    // Seen from below (Assets/Ocean/Underwater.js; N points down here): Snell's window. Within ~48.6 degrees of the
    // vertical the sky comes through the surface, refracted, n^2 = 1.77 times brighter (the sky hemisphere squeezed
    // into the cone), with the sun blurred by the slopes; the rest is reflected (Fresnel on the air side of the ray).
    // Beyond the window the surface is a mirror (total internal reflection) of the water below it
    vec3 uwSkyAmbient = skyAmbient();
    float uwSunVisible = L.y > 0.0 ? cloudTransmittance(L) : 0.0;
    if (underwater) {
      vec3 below = uwPath(R, 1e4, 0.0, uwSkyAmbient, uwSunVisible); // The water under the surface, to the depths
      vec3 Tdir = refract(-V, N, 1.33);
      if (dot(Tdir, Tdir) < 1e-6) color = below;
      else {
        float Fw = 0.02 + 0.98 * pow(1.0 - clamp(dot(Tdir, -N), 0.0, 1.0), 5.0);
        float slopeSpread = sqrt(sigmaV2);
        vec3 through = skyReflection(Tdir, 2.0 * slopeSpread);
        if (L.y > 0.0) { // Sun: a disc blurred to a Gaussian of width w (rad) by the unresolved slopes
          float w = max(0.02, 1.5 * slopeSpread);
          float a2 = 2.0 * max(0.0, 1.0 - dot(Tdir, L)); // Angle to the sun, squared
          through += min(sunVisible * u_sunColor * exp(-a2 / (2.0 * w * w)) / (6.2832 * w * w), vec3(1e3));
        }
        color = Fw * below + (1.0 - Fw) * 1.77 * through;
      }
    }
    // Foam covers the water, its reflection and the sun glitter: thin (old) foam lets some of them through. Seen from
    // below it only dims the light
    float foamOpacity = allFoam * mix(0.45, 1.0, foamThickness);
    color = mix(color, underwater ? 0.4 * foamColor : foamColor, foamOpacity);

    // Debug views
    if (u_debugView == 1) { gl_FragColor = vec4(vec3(fresnel), 1.0); return; }
    if (u_debugView == 2) { gl_FragColor = vec4(N.x * 0.5 + 0.5, N.y, N.z * 0.5 + 0.5, 1.0); return; }
    if (u_debugView == 3) { gl_FragColor = vec4(sqrt(sigmaSq) * 4.0, 0.0, 1.0); return; }
    if (u_debugView == 4) { gl_FragColor = vec4(rippleSlope * 2.0 + 0.5, 0.5, 1.0); return; }
    if (u_debugView == 5) {
      vec2 p = principalStretch(longStrain);
      gl_FragColor = vec4(0.1 + 3.0 * max(0.0, 1.0 - p.y), 0.1, 0.1 + 3.0 * max(0.0, p.x - 1.0), 1.0);
      return;
    }
    if (u_debugView == 6) { gl_FragColor = vec4(foamCoverage, foamState.g, u_trailDamping * foamTrail, 1.0); return; }
    if (u_debugView == 7) {
      vec3 c = vec3(clamp(0.5 * seaJ, 0.0, 1.0));
      c = mix(c, vec3(0.2, 0.3, 1.0), clamp(u_collapseStrength * foamCollapseAround, 0.0, 1.0)); // Collapse: blue
      if (u_foamEnabled && seaJ < u_foamThreshold) c = vec3(1.0, 0.1, 0.1);              // Below the threshold: red
      c = mix(c, vec3(0.1, 1.0, 0.2), smoothstep(0.05, 0.3, foamState.g));                 // Breaking: green
      if (seaJ < 0.0) c = vec3(1.0, 1.0, 0.0);                                             // Folded: yellow
      gl_FragColor = vec4(c, 1.0);
      return;
    }
    if (u_debugView == 8) {
      vec3 c = vec3(0.05, 0.08, 0.15) + foamCoverage * mix(vec3(0.1, 0.5, 1.0), vec3(1.0, 0.25, 0.1), foamScale)
        + smallCoverage * vec3(0.2, 1.0, 0.3) + sprayCoverage * vec3(1.0, 0.9, 0.2);
      gl_FragColor = vec4(c, 1.0);
      return;
    }

    #endif

    // Debug view 9: the slicks in red over the shaded sea
    if (u_debugView == 9) color = mix(color, vec3(1.0, 0.12, 0.08), 0.75 * slick);

    // Seen from under the water (Assets/Ocean/Underwater.js): the water between the camera and the surface
    if (underwater) {
      vec3 toSurface = v_wavePosition - cameraPosition;
      float dist = length(toSurface);
      vec3 toSun = normalize(u_sunDirection);
      color = uwView(color, toSurface / max(dist, 1e-4), dist, 0.0, skyAmbient(), toSun.y > 0.0 ? cloudTransmittance(toSun) : 0.0);
    }

    color = hdr(color, 1.0); // From David Li https://github.com/dli/waves/blob/master/simulation.js. Pre-exposed

    // Fog in the air (exp 2), when u_fogDensity > 0
    if (!underwater && u_fogDensity > 0.0) {
      // highp: the squared distances overflow mediump (half float) beyond ~256 m
      highp float fogOpticalDepth = 0.5 * u_fogDensity * distance(v_WorldPosition, cameraPosition);
      color = mix(color, vec3(0.8, 0.93, 1.0), 1.0 - exp(-fogOpticalDepth * fogOpticalDepth));
    }

    if (u_grayscale == false) {
      gl_FragColor = vec4(color, 1.0);
    } else {
      float luminance = color.r * 0.3 + color.g * 0.59 + color.b * 0.11;// https://en.wikipedia.org/wiki/Grayscale
      gl_FragColor = vec4(luminance, luminance, luminance, 1.0);
    }
  }
  `;
