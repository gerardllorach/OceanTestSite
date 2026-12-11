import * as THREE from 'three';
import Stats from '/SeaStateVirtualLab/lib/three.js/examples/jsm/libs/stats.module.js';
import { OrbitControls } from '/SeaStateVirtualLab/lib/three.js/examples/jsm/controls/OrbitControls.js';

import { SkyEntity } from '/SeaStateVirtualLab/Assets/Sky/SkyEntity.js';
import { SUN_E } from '/SeaStateVirtualLab/Assets/Sky/Atmosphere.js';

import { OceanEntity } from '/SeaStateVirtualLab/Assets/Ocean/OceanEntity.js';
import { spectralDensity } from '/SeaStateVirtualLab/Assets/Ocean/SeaSpectrum.js';
import * as InputSpectrum from '/SeaStateVirtualLab/Assets/Ocean/InputSpectrum.js';
import * as Quality from '/SeaStateVirtualLab/Assets/Ocean/Quality.js';

import { TextMeshEntity } from '/SeaStateVirtualLab/Assets/TextMesh/TextMeshEntity.js';

import { ObjectsManager } from '/SeaStateVirtualLab/Assets/Objects/ObjectsManager.js';
import { Transmission, OBJECT_LAYER, WATER_CLARITY } from '/SeaStateVirtualLab/Assets/Ocean/Transmission.js';
import { underwater } from '/SeaStateVirtualLab/Assets/Ocean/Underwater.js';

import { Recorder } from './Recorder.js';


class SceneManager{

  stats;
  prevTime = 0;

  isRecording = false;

  constructor(canvas){
    // Add loading screen
    this.addLoadingScreen();
    
    // Cache
    THREE.Cache.enabled = false;

    //const canvas = document.querySelector('#c');
    const renderer = new THREE.WebGLRenderer({ canvas });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer = renderer;
    // Texture units. three.js warns from MAX_TEXTURE_IMAGE_UNITS (16), the limit of samplers per shader stage, but it
    // numbers the units of a program across its stages; units go up to MAX_COMBINED_TEXTURE_IMAGE_UNITS (>= 32 in
    // WebGL2, which three.js's own state cache already uses). The ocean uses 5 samplers in its vertex shader and 15 in
    // its fragment shader (with the objects seen through the water, Assets/Ocean/Transmission.js), 18 units in all:
    // each stage stays within 16, so the program is valid. Keep each stage under 16 when adding textures to the ocean
    {
      const gl = renderer.getContext();
      renderer.capabilities.maxTextures = Math.max(renderer.capabilities.maxTextures, gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS));
    }

    const fov = 45;
    const aspect = 2;  // the canvas default
    const near = 0.1;
    const far = 2000;
    const camera = new THREE.PerspectiveCamera(fov, aspect, near, far);
    this.selectedCamera = this.camera = camera;

    // CAMERA CONTROLS
    const controls = new OrbitControls(camera, canvas);
    this.controls = controls;
    // TODO: limit orbit controls
    // Surface
    // Start close to the centre of the scene (0,0), as in boiasomorrostro
    camera.position.set(5, 3, 5);
    controls.target.set(0, 1, 0);


    controls.update();
    controls.enableDamping = true;


    // STATS
    let stats = new Stats();
    this.stats = stats;
    document.body.appendChild(stats.dom);
    stats.dom.style.right = null;
    stats.dom.style.left = '0px';
    stats.isVisible = true;
    stats.showPanel(0); // 0 = the fps panel. showPanel(true) matched no panel index and hid them all
    
    






    // SCENE
    const scene = new THREE.Scene();
    this.scene = scene;
    scene.background = null; // The sky (SkyEntity) draws the background
    this.scene.camera = this.camera;

    // Under the water, the view fades into the colour of the water: Assets/Ocean/Underwater.js (no three.js fog)
    // AO shader fix
    THREE.ShaderChunk.aomap_fragment = `
    #ifdef USE_AOMAP
      float ambientOcclusion = ( texture2D( aoMap, vAoMapUv ).r ) * aoMapIntensity ;
      reflectedLight.directDiffuse *= ambientOcclusion;
      reflectedLight.indirectDiffuse *= ambientOcclusion;
      reflectedLight.directSpecular *= ambientOcclusion;
      reflectedLight.indirectSpecular *= ambientOcclusion;
      #if defined( USE_ENVMAP ) && defined( STANDARD )
        float dotNV = saturate( dot( geometryNormal, geometryViewDir ) );
        reflectedLight.indirectSpecular *= computeSpecularOcclusion( dotNV, ambientOcclusion, material.roughness );
      #endif
    #endif`

    // Ocean (the FFT sea is computed with the renderer)
    this.ocean = new OceanEntity(scene);
    this.ocean.setRenderer(renderer);
    underwater.share(this.ocean.oceanTile.material);
    // Sky: atmosphere, sun, moon and stars for a place and a time (Assets/Sky). The water reflects its cube map and is
    // lit by it
    this.sky = new SkyEntity(scene, renderer, {
      quality: this.ocean.getQuality().name,
      cubeSize: Quality.QUALITY_PRESETS[this.ocean.getQuality().name].skyCubeSize,
      onCloudStatus: (status) => window.eventBus && window.eventBus.emit('SceneManager_cloudStatus', status),
      onCloudShadow: (texture, windowKm) => this.ocean.setCloudShadow(texture, windowKm),
      onSkyCube: (texture, texelAngle, size) => { this.ocean.setSkyCube(texture, texelAngle, size); underwater.setSkyCube(texture, size); },
      onLight: (light) => this.applySkyLight(light),
      onStateChanged: (state) => this.emitSkyChanged(state),
    });
    underwater.share(this.sky.backgroundMaterial);



    

    



    // SCENE TEXT
    // SURFACE
    // Wind text mesh
    // this.windText = new TextMeshEntity(scene, "", 0.25, 0x000000, () => {
    //   this.windText.textObj.position.y = 3;
    // });
    // Orientation text meshes
    this.Ntext = new TextMeshEntity(scene, "N", 0.5, 0xff0000, () => {
      this.Ntext.textObj.rotation.x = -Math.PI / 2;
      this.Ntext.textObj.position.y = 1;
      this.Ntext.textObj.position.z = -4;
    });
    this.Stext = new TextMeshEntity(scene, "S", 0.5, 0xffffff, () => {
      this.Stext.textObj.rotation.x = -Math.PI / 2;
      this.Stext.textObj.position.y = 1;
      this.Stext.textObj.position.z = 4;
    });


    // Object in the sea (Environment > Objects): the ruler, a buoy, a drifter, a vessel or a rescue dummy, floating on
    // the waves (Assets/Objects)
    this.objects = new ObjectsManager(scene, renderer, this.ocean, { lowOnly: this.ocean.getQuality().name == 'low' });
    // Its parts under the water seen through it (Assets/Ocean/Transmission.js)
    this.transmission = new Transmission(renderer, this.ocean);
    this.transmission.setQuality(this.ocean.getQuality().name);





    // Light intensities are physical since three.js r155 (the legacy mode scaled them by PI): times PI keeps the old look
    { // LIGHT (sky): its colours follow the sky (applySkyLight)
      const skyColor = 0xB1E1FF;  // light blue
      const groundColor = 0x2090b9;  // blue
      const intensity = 0.6 * Math.PI;
      const light = new THREE.HemisphereLight(skyColor, groundColor, intensity);
      scene.add(light);
      light.layers.enable(OBJECT_LAYER); // Also lights the objects seen through the water (Transmission.js)
      this.hemiLight = light;
    }

    { // LIGHT (sun): its direction is set by setSun()
      const color = 0xFFFFFF;
      const intensity = 0.8 * Math.PI;
      const light = new THREE.DirectionalLight(color, intensity);
      light.position.set(0, 10, 0);
      light.target.position.set(0, 0, 0);
      scene.add(light);
      scene.add(light.target);
      light.layers.enable(OBJECT_LAYER);
      this.sunLight = light;
    }
    this.sky.publishLight();


    // RECORDER
    this.recorder = new Recorder(scene, this.ocean);

  }



  // SKY (Assets/Sky/SkyEntity.js)
  // Settings: {mode: 'real' | 'manual', lat, lon, locationName, live (follow the clock), speed (time-lapse), date}
  setSkySettings = function(partial){
    this.sky.setSettings(partial);
  }
  getSkySettings = function(){
    return this.sky.getSettings();
  }
  // Positions of the sun, moon, planets... (SkyState.compute)
  getSkyState = function(){
    return this.sky.getState();
  }
  // Clouds: {source: 'satellite' | 'model' | 'manual' | 'off', manual: {cover, top (km), eps}}
  setCloudSettings = function(partial){
    this.sky.setCloudSettings(partial);
  }
  getCloudSettings = function(){
    return this.sky.getCloudSettings();
  }
  getCloudStatus = function(){
    return this.sky.getCloudStatus();
  }

  // Light of the sky (pre-exposed) to the water and to the lights of the other objects
  applySkyLight = function(light){
    this.sunDirection.fromArray(light.sunDirection);
    this.sunColor.setRGB(...light.sunColor);
    this.ocean.setSun(this.sunDirection, this.sunColor);
    this.ocean.setSky(light);
    underwater.setLight(light);
    // Lights of the rest of the scene (standard materials, tone mapped by three.js): the sun relative to a day sun,
    // the sky relative to a day sky
    if (this.sunLight) {
      this.sunLight.position.copy(this.sunDirection).multiplyScalar(10);
      const k = 1 / SUN_E;
      this.sunLight.color.setRGB(...light.sunColor.map(c => Math.min(2, c * k)));
      this.sunLight.intensity = this.sunDirection.y > 0 ? 0.8 * Math.PI : 0;
    }
    if (this.hemiLight) {
      const sky = light.skyZenith.map((z, c) => Math.min(1.5, (0.5 * z + 0.5 * light.skyHorizon[c]) / 6));
      this.hemiLight.color.setRGB(...sky);
      this.hemiLight.groundColor.setRGB(sky[0] * 0.1, sky[1] * 0.4, sky[2] * 0.6);
    }
  }

  // Listeners: EnvironmentPanel. At most ~5 times a second (a time-lapse changes the sky every frame)
  emitSkyChanged = function(state){
    if (!this.sky) return; // First computation, inside the constructor of the sky
    const now = performance.now();
    if (this.lastSkyEmit && now - this.lastSkyEmit < 200) return;
    this.lastSkyEmit = now;
    if (window.eventBus) window.eventBus.emit('SceneManager_skyChanged', { settings: this.getSkySettings(), state });
  }

  // SUN (manual mode)
  // The sun moves on a vertical semicircle (Environment > Sky & light): arcAngle 0 = horizon at bearing `azimuth`,
  // 90 = zenith, 180 = horizon at the opposite bearing. Bearings in degrees clockwise from north (north = -z, east = +x).
  // Only used in the manual mode of the sky: in the real mode the sun is where it is at the time of the sky
  sunSettings = { arcAngle: 90, azimuth: 90 };
  sunDirection = new THREE.Vector3(0, 1, 0);
  sunColor = new THREE.Color(1, 1, 1);

  setSun = function(settings){
    Object.assign(this.sunSettings, settings);
    const a = this.sunSettings.arcAngle * Math.PI / 180;
    const phi = this.sunSettings.azimuth * Math.PI / 180;
    // Horizontal direction of the bearing phi, times cos(a), plus the vertical, times sin(a)
    const direction = new THREE.Vector3(Math.cos(a) * Math.sin(phi), Math.sin(a), -Math.cos(a) * Math.cos(phi)).normalize();
    this.sky.setManualSun(direction);
    // Listeners: EnvironmentPanel (keeps its controls in sync when the sun is moved from elsewhere)
    if (window.eventBus) window.eventBus.emit('SceneManager_sunChanged', this.getSunSettings());
  }

  getSunSettings = function(){
    return { ...this.sunSettings };
  }

  // Elevation (deg) and bearing (deg, clockwise from north) of the sun
  getSunPosition = function(){
    const d = this.sunDirection;
    return {
      elevation: Math.asin(THREE.MathUtils.clamp(d.y, -1, 1)) * 180 / Math.PI,
      bearing: ((Math.atan2(d.x, -d.z) * 180 / Math.PI) + 360) % 360,
    };
  }


  // SEA STATE FROM A SPECTRUM (see Assets/Ocean/SeaSpectrum.js)
  // settings: {Hm0, Tp (null: fully developed sea), gamma, Mdir, Spr1, numComponents, seed}
  generateSeaState = function(settings){
    this.ocean.generateSeaState(settings);
  }
  getSeaSettings = function(){
    return this.ocean.getSeaSettings();
  }
  // Spectrum of the current waves ({settings, waves, bins, ...}) or null if they were set by hand
  getSea = function(){
    return this.ocean.getSea();
  }
  // FFT sea ({settings, L, kCut, components, ...}) or null
  getFFTSea = function(){
    return this.ocean.getFFTSea();
  }
  // Target variance density S(f) (m^2/Hz) of the current spectrum at the frequencies `freqs`, or null
  getSeaSpectralDensity = function(freqs){
    const sea = this.ocean.getSea() || this.ocean.getFFTSea();
    return sea ? Array.from(freqs, f => spectralDensity(f, sea.settings)) : null;
  }

  // INPUT SPECTRUM: the sea (FFT), the swell (discrete Gerstner waves) and the ripples together
  // (see Assets/Ocean/InputSpectrum.js)
  getInputSpectrumState = function(){
    const fft = this.ocean.getFFTSea(), sea = this.ocean.getSea();
    // With a Gerstner sea (fallback), the discrete waves are its components, not swells
    return { fft, sea: fft ? null : sea, swell: sea && !fft ? [] : this.ocean.getDiscreteWaves(), ripples: this.ocean.getRipples() };
  }
  // {sea, ripples (m^2/Hz at `freqs`), swell lines [{f, T, dir, variance}], seaBand, rippleBand}
  getInputFrequencySpectrum = function(freqs){
    return InputSpectrum.frequencySpectrum(this.getInputSpectrumState(), freqs);
  }
  // Polar grid {freq, df, dirs, binWidth, energy (m^2/Hz/deg), max, peak}. options: {fmin, fmax, numFreqs, numDirections}
  getInputDirectionalSpectrum = function(options){
    return InputSpectrum.directionalSpectrum(this.getInputSpectrumState(), options);
  }
  // Variance of each layer {sea, swell, ripples} (m^2)
  getInputLayerVariances = function(){
    return InputSpectrum.layerVariances(this.getInputSpectrumState());
  }


  // RENDERING QUALITY: 'low', 'medium' or 'high' (see Assets/Ocean/Quality.js), remembered in this browser
  setQuality = function(name){
    this.ocean.setQuality(name);
    this.objects.setQuality(name);
    this.transmission.setQuality(name);
    if (Quality.QUALITY_PRESETS[name]) this.sky.setQuality(name, Quality.QUALITY_PRESETS[name].skyCubeSize);
    Quality.saveQuality(name);
  }
  getQuality = function(){
    return this.ocean.getQuality();
  }
  // {presets (Quality.QUALITY_PRESETS), shadingOptions (Quality.SHADING_OPTIONS), deviceDefault: the quality this
  // device starts with}
  getQualityPresets = function(){
    return { presets: Quality.QUALITY_PRESETS, shadingOptions: Quality.SHADING_OPTIONS, deviceDefault: Quality.defaultQuality() };
  }
  // Options of the simple shading ('low'), e.g. {skyCube: true}, remembered in this browser
  setShadingOptions = function(options){
    this.ocean.setShadingOptions(options);
    Quality.saveShadingOptions(this.ocean.getQuality().shadingOptions);
  }

  // SURFACE RIPPLES (see Assets/Ocean/RippleSpectrum.js)
  setRippleSettings = function(settings){
    this.ocean.setRippleSettings(settings);
  }
  getRippleSettings = function(){
    return this.ocean.getRippleSettings();
  }
  getRipples = function(){
    return this.ocean.getRipples();
  }

  // SURFACE SLICKS (see Assets/Ocean/Slicks.js)
  setSlickSettings = function(settings){
    this.ocean.setSlickSettings(settings);
  }
  getSlickSettings = function(){
    return this.ocean.getSlickSettings();
  }
  getSlicks = function(){
    return this.ocean.getSlicks();
  }

  // WHITECAPS (see Assets/Ocean/Foam.js)
  setFoamSettings = function(settings){
    this.ocean.setFoamSettings(settings);
  }
  getFoamSettings = function(){
    return this.ocean.getFoamSettings();
  }
  getFoam = function(){
    return this.ocean.getFoam();
  }
  measureFoamCoverage = function(){
    return this.ocean.measureFoamCoverage();
  }
  setDebugView = function(view){
    this.ocean.setDebugView(view);
  }

  // OBJECTS (Assets/Objects/ObjectsManager.js): {id, heading, dummyState, lifeJacket, drifting}
  // A new object: the camera goes back to the centre and frames it; it follows the object if the object drifts
  setObjectSettings = function(settings){
    const before = this.objects.getSettings();
    this.objects.setSettings(settings);
    const after = this.objects.getSettings();
    if (after.id != before.id || (after.id == 'dummy' && after.dummyState != before.dummyState)) {
      this.frameObject();
      this.setFollow(this.objects.drifts());
    } else if (after.drifting && !before.drifting && this.objects.drifts()) {
      this.setFollow(true);
    }
    this.emitFollow();
  }
  // OBJECTS SEEN THROUGH THE WATER (Assets/Ocean/Transmission.js): {enabled, clarity ('clear', 'coastal', 'turbid')}
  setTransmission = function(options){
    this.transmission.setOptions(options);
    if (options && options.clarity) underwater.setClarity(options.clarity);
  }
  getTransmission = function(){
    return { ...this.transmission.getOptions(), clarities: WATER_CLARITY };
  }

  // The object back to the centre (and the camera with it)
  resetObjectPosition = function(){
    this.objects.resetPosition();
    this.frameObject();
  }
  // {settings, status, state}
  getObjectState = function(){
    return this.objects.getState();
  }
  getObjectCatalog = function(){
    return this.objects.getCatalog();
  }












  // Show/Hide FPS
  showHideFPS = function(){
    let stats = this.stats;
    if (stats.isVisible){
      stats.showPanel(false);
      stats.isVisible = false;
    } else{
      stats.showPanel(0);
      stats.isVisible = true;
    }
  }


  calibrate = function(){
    // Create calibration frames
    this.recorder.renderCalibration();
  }



  // Record frames
  record = async function(inDuration, inFps, grayscale){
    if (this.isRecording)
      return;
    this.isRecording = !this.isRecording;
    let currentPercent = 0;
    if (this.isRecording){

      // Iterate through time
      const fps = inFps || 10;
      const duration = inDuration || 1;
      // Set default width and height
      this.recorder.renderer.setSize(this.recorder.imgWidth, this.recorder.imgHeight);
      // The sky does not move during the recording (and its cube is complete)
      this.sky.frozen = true;
      this.sky.flush();
      // The objects read the surface without waiting for the browser
      this.objects.setRecording(true);

      // Create JSZip
      let zip = new JSZip();

      for (let i = 0; i < fps * duration; i++){
        let time = i/fps;
        this.update(1000 * time);
        this.recorder.renderLeft(grayscale);
        let timeStr = String(time.toFixed(2)).padStart(6, '0');
        zip.file('L_' + timeStr + '.png', this.recorder.getImgData(), {binary: true});
        this.recorder.renderRight(grayscale);
        zip.file('R_' + timeStr + '.png', this.recorder.getImgData(), {binary: true});

        // Show progress
        if ((100 *(i+1) / (fps*duration)) > currentPercent){
          currentPercent++;
          window.eventBus.emit('SceneManager_recordProgress', 100 * (i+1) / (fps*duration));
        }
      }

      // Generate zip and download
      let nowDateISO = new Date().toISOString();
      zip.generateAsync({type:"blob"})
      .then(function(content) {
        let blobUrl = URL.createObjectURL(content);
        let link = document.createElement('a');
        link.download = 'SeaStateVirtualLab_StereoCameras_' + nowDateISO.substring(0,10) + '.zip';
        link.href = blobUrl;
        link.click();
        link.delete;
      });
      window.eventBus.emit('SceneManager_recordFinished');


      // Export json
      this.exportOceanParamsJSON();

      this.objects.setRecording(false);
      this.sky.frozen = false;
      this.isRecording = false;
      this.startRender();
    }
  }

  // Record heights
  recordHeights = async function(params){
    if (this.isRecording)
      return;
    // Input variables
    let duration = params.duration;
    let fps = params.fps;
    let imgSize = params.imgSize;
    let maxWaveHeight = params.maxWaveHeight;
    // Is recording
    this.isRecording = !this.isRecording;
    // Set canvas size
    this.recorder.renderer.setSize(imgSize, imgSize);
    // Hide N and S letters
    this.Ntext.textObj.visible = false;
    this.Stext.textObj.visible = false;
    // Hide the object (ruler, buoy...): only the sea
    this.objects.setVisible(false);
    this.objects.setRecording(true);
    // Keep track of progress
    let currentPercent = 0;
    // Reset timer in ocean entity
    this.ocean.prevTime = 0;
    // The sky does not move during the recording
    this.sky.frozen = true;
    this.sky.flush();
    // Create JSZip
    let zip = new JSZip();
    // Iterate frames
    for (let i = 0; i < fps * duration; i++){
      let time = i/fps;
      this.update(1000 * time);
      this.recorder.renderTop(maxWaveHeight);
      let timeStr = String(time.toFixed(2)).padStart(6, '0');
      zip.file('WaveHeight_range_' + maxWaveHeight + '_' + timeStr + '.png', this.recorder.getImgData(), {binary: true});

      // Show progress
      if ((100 *(i+1) / (fps*duration)) > currentPercent){
        currentPercent++;
        window.eventBus.emit('SceneManager_recordProgress', 100 * (i+1) / (fps*duration));
      }
    }
    // Generate zip and download
    let nowDateISO = new Date().toISOString();
    zip.generateAsync({type:"blob"})
    .then(function(content) {
      let blobUrl = URL.createObjectURL(content);
      let link = document.createElement('a');
      link.download = 'SeaStateVirtualLab_WaveHeights_' + nowDateISO.substring(0,10) + '.zip';
      link.href = blobUrl;
      link.click();
      link.delete;
    });
    // Loaded
    window.eventBus.emit('SceneManager_recordFinished');

    // Export json
    this.exportOceanParamsJSON();

    // Restore N and S letters (as the user had them)
    this.setCompassLetters(this.lettersVisible);
    // Restore the object
    this.objects.setVisible(true);
    this.objects.setRecording(false);
    // Start rendering again
    this.sky.frozen = false;
    this.isRecording = false;
    this.startRender();
  }

  setDiscreteWaves = function(discreteWaves){
    this.ocean.setDiscreteWaves(discreteWaves);
  }

  getDiscreteWaves = function(){
    return this.ocean.getDiscreteWaves();
  }

  // Export JSON: discreteWaves.json (unchanged format: a list of waves) and surfaceRipples.json (sidecar with the
  // ripples and the sun, so that a render can be reproduced)
  exportOceanParamsJSON = function(){
    this.ocean.oceanParams.exportOceanParameters().then(() => this.exportRipplesJSON());
  }

  exportRipplesJSON = function(){
    const r = this.ocean.getRipples();
    if (!r) return;
    const data = {
      description: 'Surface ripples: second FFT cascade (Assets/Ocean/RippleSpectrum.js generateRipples). ' +
        'Deterministic: the same settings (seed included), discrete waves and FFT sea give the same ripples. ' +
        'Grid of N x N wavevectors on a tile of L metres, from kMin to kCut (rad/m). ' +
        'tailSigma2: slope variance finer than the grid (roughness only), upwind and crosswind.',
      settings: r.settings,
      windSpeed: r.windSpeed, windDir: r.windDir,
      grid: { N: r.N, L: r.L, kMin: r.kMin, kCut: r.kCut, components: r.numComponents, choppiness: r.choppiness },
      heightVariance: r.heightVariance,
      tailSigma2: r.tailSigma2,
      slopes: r.slopes,
      fftSea: this.ocean.getFFTSea() ? { settings: this.ocean.getFFTSea().settings, L: this.ocean.getFFTSea().L, N: this.ocean.getFFTSea().N } : null,
      sun: { ...this.getSunSettings(), ...this.getSunPosition() },
      // Sky (Assets/Sky): place and time, so that the sun, the moon and the stars can be reproduced
      sky: (st => st ? { mode: this.sky.settings.mode, lat: st.lat, lon: st.lon, date: st.date.toISOString(),
        exposure: st.exposure, moon: { elevation: st.moon.elevation, azimuth: st.moon.azimuth, phase: st.moon.phase,
          fraction: st.moon.fraction } } : null)(this.getSkyState()),
      // Surface slicks (Assets/Ocean/Slicks.js): mask settings (seeded, deterministic), the coverage at this wind and
      // how much they damp the waves shorter than settings.wavelength
      slicks: (sl => sl ? { settings: sl.settings, coverage: sl.coverage, layout: sl.layout,
        damping: { d: sl.damping.d, slopes: sl.damping.slopes } } : null)(this.ocean.getSlicks()),
    };
    const link = document.createElement('a');
    link.download = 'surfaceRipples.json';
    link.href = window.URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'text/json' }));
    link.click();
  }

  // N and S letters on the sea
  lettersVisible = true;
  setCompassLetters = function(visible){
    this.lettersVisible = !!visible;
    [this.Ntext, this.Stext].forEach(t => { if (t && t.textObj) t.textObj.visible = this.lettersVisible; });
  }


  // CAMERA TRANSITIONS AND FOLLOWING THE OBJECT
  // Transition of the free camera: {from: {position, target}, to: {position, target}, start (ms), duration (ms)}
  flight = null;
  FLIGHT_MS = 600; // At most 0.7 s
  // Follow: the free camera moves with the object (its drift, not the bobbing of the waves). Orbiting and zooming
  // keep it; moving the centre of the view (pan, or the centre button) stops it
  follow = false;
  followLast = null;      // Last point followed
  followTarget = null;    // Where the orbit target was left after the last follow step (a pan moves it)

  // Fly the free camera to the centre of the scene and frame the object: same compass direction, distance and height
  // of the object (ObjectsManager VIEWS), from ~22° above the horizon
  frameObject = function(){
    const view = this.objects.selected().view || { distance: 7.5, height: 0.5 };
    const target = new THREE.Vector3(0, view.height, 0);
    const offset = this.camera.position.clone().sub(this.controls.target);
    offset.y = 0;
    if (offset.lengthSq() < 1e-6) offset.set(1, 0, 1);
    offset.normalize();
    const elevation = 22 * Math.PI / 180;
    const position = offset.multiplyScalar(view.distance * Math.cos(elevation)).add(target);
    position.y = target.y + view.distance * Math.sin(elevation);
    this.flyTo(position, target);
  }

  flyTo = function(position, target){
    if (this.selectedCameraName != 'F') this.changeCamera('F');
    this.flight = { from: { position: this.camera.position.clone(), target: this.controls.target.clone() },
      to: { position: position.clone(), target: target.clone() }, start: performance.now(), duration: this.FLIGHT_MS };
  }

  setFollow = function(on){
    const id = this.objects.selected().id;
    this.follow = !!on && id != 'none' && id != 'ruler';
    this.followLast = null;
    this.followTarget = null;
    this.emitFollow();
  }

  // Listeners: the follow button (SidePanel). available: there is an object that floats
  emitFollow = function(){
    const id = this.objects.selected().id;
    if (window.eventBus) window.eventBus.emit('SceneManager_followChanged', { active: this.follow, available: id != 'none' && id != 'ruler' });
  }

  // Each frame, before rendering
  updateCamera = function(){
    const controls = this.controls, camera = this.camera;
    if (this.flight) {
      const f = this.flight;
      const t = Math.min(1, (performance.now() - f.start) / f.duration);
      const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; // Ease in and out
      // While following, the destination moves with the object
      const p = this.follow && this.objects.followPoint(this._fp || (this._fp = new THREE.Vector3()));
      const shift = p ? new THREE.Vector3(p.x, 0, p.z) : new THREE.Vector3();
      camera.position.lerpVectors(f.from.position, f.to.position.clone().add(shift), e);
      controls.target.lerpVectors(f.from.target, f.to.target.clone().add(shift), e);
      if (t >= 1) { this.flight = null; this.followLast = p ? p.clone() : null; this.followTarget = controls.target.clone(); }
      return;
    }
    if (!this.follow) return;
    // The user moved the centre of the view: stop following
    if (this.followTarget && controls.target.distanceTo(this.followTarget) > 1e-3) {
      this.setFollow(false);
      return;
    }
    const p = this.objects.followPoint(this._fp || (this._fp = new THREE.Vector3()));
    if (!p) return;
    if (this.followLast) {
      const dx = p.x - this.followLast.x, dz = p.z - this.followLast.z;
      camera.position.x += dx; camera.position.z += dz;
      controls.target.x += dx; controls.target.z += dz;
    } else {
      // Start: centre the view on the object, keeping the camera's angle and distance
      const offset = camera.position.clone().sub(controls.target);
      controls.target.x = p.x; controls.target.z = p.z;
      camera.position.copy(controls.target).add(offset);
    }
    this.followLast = (this.followLast || new THREE.Vector3()).copy(p);
    this.followTarget = (this.followTarget || new THREE.Vector3()).copy(controls.target);
  }

  // Camera used to render the view: 'F' (free, orbit controls), 'L' / 'R' (stereo cameras), 'Top' (heights camera)
  selectedCameraName = 'F';
  changeCamera = function(value){
    if (value == 'F')
      this.selectedCamera = this.camera;
    else if (value == 'R')
      this.selectedCamera = this.recorder.cameraR;
    else if (value == 'L')
      this.selectedCamera = this.recorder.cameraL;
    else if (value == 'Top')
      this.selectedCamera = this.recorder.cameraTop;
    else
      return;
    this.selectedCameraName = value;
    window.eventBus.emit('SceneManager_cameraChanged', value);
  }

  // Move the free camera so that it looks at the centre of the scene (0,0), keeping its viewing angle and distance
  centerCamera = function(){
    const offset = this.camera.position.clone().sub(this.controls.target);
    this.controls.target.set(0, 0, 0);
    this.camera.position.copy(this.controls.target).add(offset);
    this.controls.update();
  }

  faceNorthward = function(){
    // Tween camera position to face northward
    let dist = this.camera.position.distanceTo(this.controls.target);
    let newZ = Math.sqrt(dist * dist - Math.pow(this.camera.position.y-this.controls.target.y, 2));

    this.controls.target.x = 0;
    this.camera.position.set(this.controls.target.x, this.camera.position.y, newZ*0.5);
    this.controls.update();
  }




  

  // ADD LOADING SCREEN
  addLoadingScreen = function(){
    // Create
    let loadDiv = document.createElement("div");
    loadDiv.style.width = '100vw';//document.body.clientWidth + 'px';
    loadDiv.style.height = '100vh';//document.body.clientHeight + 'px';
    // Style
    loadDiv.style.background = 'radial-gradient(rgba(160, 215, 242, 0.95) 0%, rgba(0, 90, 134, 0.95) 100%';
    loadDiv.style.position = 'absolute';
    loadDiv.style.display = 'flex';
    loadDiv.style["flex-direction"] = 'column';
    loadDiv.style["justify-content"] = 'center';
    loadDiv.style['align-items'] = 'center';
    loadDiv.style['transition'] = 'all 1.5s ease-in-out';


    // Create progress bar
    let progress = document.createElement('div');
    let progressBar = document.createElement('div');
    progressBar.className = 'progressBarLoadScreen';
    progress.appendChild(progressBar);
    progress.style = `
      margin-top: 20px;
      width: 70vw;
      height: 20px;
      background: rgba(40, 122, 163, 1);
      border: none;
      border-radius: 10px`;
    progressBar.style = `width: 70vw;
      height: 20px;
      background: rgba(11, 85, 122, 1);
      border: none;
      border-radius: 10px`;



    // Add to div
    loadDiv.appendChild(progress);
    // Add to body
    document.body.appendChild(loadDiv);


    // Load manager
    THREE.DefaultLoadingManager.onStart = function (url, itemsLoaded, itemsTotal) {
      if (url.includes('OceanSurfaceMR') || url.includes('OceanSurfaceHR')){
        debugger;
      }
      console.log('Started loading file: ' + url + '.\nLoaded ' + itemsLoaded + ' of ' + itemsTotal + ' files.');
    };

    THREE.DefaultLoadingManager.onLoad = function () {
      console.log('Loading Complete!');
      if (loadDiv.parentElement != null){
        loadDiv.style.opacity = 0;
        setTimeout(() => document.body.removeChild(loadDiv), 1300);
        
      }
      // Emit event
      window.eventBus.emit('SceneManager_LoadingComplete');
      // TODO: Twice OceanSurfaceMR
      // TODO: For some reason the files appear to be loaded twice?
    };
    THREE.DefaultLoadingManager.onProgress = function (url, itemsLoaded, itemsTotal) {
      console.log('Loading file: ' + url + '.\nLoaded ' + itemsLoaded + ' of ' + itemsTotal + ' files.');
      progressBar.style.width = (itemsLoaded / itemsTotal * 100) + '%';
    };

    THREE.DefaultLoadingManager.onError = function (url) {
      console.log('There was an error loading ' + url);
    };
  }

  // WINDOW RESIZE (called from Canvas3D.vue)
  windowWasResized = function(){
    if (this.resizeRendererToDisplaySize(this.renderer)) {
      const canvas = this.renderer.domElement;
      this.camera.aspect = canvas.clientWidth / canvas.clientHeight;
      this.camera.updateProjectionMatrix();
    }
  }








  // UPDATE
  update = function(time){
    
    if (this.prevTime == 0) this.prevTime = time; // Initial timestamp
    let dt = (time - this.prevTime) / 1000;
    this.prevTime = time;
    this.stats.update();


    // Sky (time, sun and moon, the sky cube a few faces per frame)
    if (this.sky) this.sky.update(dt, this.selectedCamera);

    // Ocean updates
    if (this.ocean && this.camera.position.y > -4) { // Limiting the updates by camera position does not improve performance in my PC 
      if (this.ocean.isLoaded) {

        // Update ocean grid
        this.ocean.gridEntity.update(this.ocean.oceanTile, this.selectedCamera);
        this.ocean.update(dt, this.selectedCamera);

        // Objects floating on the new surface
        if (this.objects) this.objects.update(dt, this.selectedCamera);
      }
    }






  }





  // Resize renderer
  resizeRendererToDisplaySize = function (renderer) {
    const canvas = renderer.domElement;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    const needResize = canvas.width !== width || canvas.height !== height;
    if (needResize) {
      renderer.setSize(width, height, false);
    }
    return needResize;
  }




  // RENDER
  render = function (time) {
    if (this.isRecording)
      return;
    // // Tween update
    // if (TWEEN)
    //   TWEEN.update();

    // if (this.resizeRendererToDisplaySize(this.renderer)) {
    //   const canvas = this.renderer.domElement;
    //   this.camera.aspect = canvas.clientWidth / canvas.clientHeight;
    //   this.camera.updateProjectionMatrix();
    // }

    this.update(time);
    // Camera transitions and following the object (after the object moved)
    this.updateCamera();

    // The objects alone, to be seen through the water
    // Under the water (Assets/Ocean/Underwater.js), from the sea surface at the camera: water instead of the sky and
    // the stars, the view fades into it, and the light from below on the objects is the upwelling light of the water
    // (a few percent)
    underwater.update(this.selectedCamera, this.objects.cameraSurfaceY);
    this.transmission.render(this.scene, this.selectedCamera,
      this.objects.visibleBounds(this._objectBounds || (this._objectBounds = new THREE.Box3())), this.hemiLight,
      underwater.on);
    if (this.sky.stars) this.sky.stars.visible = !underwater.on;
    const ground = this._ground || (this._ground = new THREE.Color());
    if (underwater.on && this.hemiLight) { ground.copy(this.hemiLight.groundColor); this.hemiLight.groundColor.multiplyScalar(0.05); }
    this.renderer.render(this.scene, this.selectedCamera);
    if (underwater.on && this.hemiLight) this.hemiLight.groundColor.copy(ground);
    // Lens flare of the sun, when it is seen (Assets/Sky/LensFlare.js)
    this.sky.renderFlare(this.selectedCamera, !underwater.on);

    this.controls.update();

    //this.recorder.renderLeft();

    requestAnimationFrame(this.render.bind(this));
  }


  startRender = function(){
    requestAnimationFrame(this.render.bind(this));
  }









  

}

export default SceneManager;