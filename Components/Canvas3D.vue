<template>
  <!-- Container -->
  <div id="canvas3Dcontainer">
    <canvas id="canvas3D" ref="canvas3D"></canvas>



  </div>
</template>



<script>
// Import components

//import Map from "Map.vue";

export default {
  name: "Canvas3D",
  created() {
    
  },
  mounted() {
    window.sceneManager = this.sceneManager = new window.SceneManager(this.$refs.canvas3D);
    this.sceneManager.startRender();
    this.sceneManager.windowWasResized();

    // Event listeners
    // Window resize
    window.addEventListener('resize', (e) => {
      this.sceneManager.windowWasResized();
    });
    // ***** INSTRUMENTS PANEL *****
    // Center on instruments
    window.eventBus.on('InstrumentsMenu_buoyButtonClicked', () => {
      this.sceneManager.focusOnBuoy();
    });
    window.eventBus.on('InstrumentsMenu_baseButtonClicked', () => {
      this.sceneManager.focusOnBase();
    });
    // ***** MENU *****
    window.eventBus.on('MenuPanel_fpsClicked', () => {
      this.sceneManager.showHideFPS();
    });
    window.eventBus.on('RenderStereoPanel_calibrateClicked', () => {
      this.sceneManager.calibrate();
    });
    // ***** CAMERA VIEWS (render sections) *****
    window.eventBus.on('CameraViewButtons_cameraClicked', (value) => {
      this.sceneManager.changeCamera(value);
    });
    // ***** DISCRETE WAVES PANEL *****
    window.eventBus.on('DiscreteWavesPanel_setDiscreteWaves', (discreteWaves) => {
      this.sceneManager.setDiscreteWaves(discreteWaves);
    });
    // ***** GENERATE SEA STATE PANEL *****
    window.eventBus.on('SeaStatePanel_changed', (settings) => {
      this.sceneManager.generateSeaState(settings);
    });
    // ***** SURFACE RIPPLES PANEL *****
    window.eventBus.on('SurfaceRipplesPanel_changed', (settings) => {
      this.sceneManager.setRippleSettings(settings);
    });
    window.eventBus.on('SurfaceRipplesPanel_slicksChanged', (settings) => {
      this.sceneManager.setSlickSettings(settings);
    });
    // ***** FOAM PANEL *****
    window.eventBus.on('FoamPanel_changed', (settings) => {
      this.sceneManager.setFoamSettings(settings);
    });
    window.eventBus.on('SurfaceRipplesPanel_debugViewChanged', (view) => {
      this.sceneManager.setDebugView(view);
    });
    // ***** QUALITY PANEL *****
    window.eventBus.on('QualityPanel_changed', (name) => {
      this.sceneManager.setQuality(name);
    });
    window.eventBus.on('QualityPanel_shadingOptionsChanged', (options) => {
      this.sceneManager.setShadingOptions(options);
    });
    // ***** ENVIRONMENT PANEL *****
    window.eventBus.on('EnvironmentPanel_sunChanged', (sun) => {
      this.sceneManager.setSun(sun);
    });
    window.eventBus.on('EnvironmentPanel_skyChanged', (settings) => {
      this.sceneManager.setSkySettings(settings);
    });
    window.eventBus.on('EnvironmentPanel_cloudsChanged', (settings) => {
      this.sceneManager.setCloudSettings(settings);
    });
    // A place picked on the globe of the digital twin: the sky of that place
    window.eventBus.on('DigitalTwinPanel_locationPicked', ({ lat, lon, name }) => {
      this.sceneManager.setSkySettings({ lat, lon, locationName: name || '' });
    });
    // ***** RECORD STEREO PANEL *****
    window.eventBus.on('RenderStereoPanel_renderFramesClicked', (el) => {
      this.sceneManager.record(el.duration, el.fps, el.grayscale);
    });
    window.eventBus.on('RenderStereoPanel_camConfigChanged', el => {
      this.sceneManager.recorder.setStereoCamerasPosRot(el);
    });
    // Camera helpers: shown only while their export panel is open
    window.eventBus.on('RenderStereoPanel_visibility', (visible) => {
      this.sceneManager.recorder.setHelpersVisible('stereo', visible);
    });
    window.eventBus.on('RenderHeightPanel_visibility', (visible) => {
      this.sceneManager.recorder.setHelpersVisible('top', visible);
    });
    // ***** OBJECTS PANEL *****
    window.eventBus.on('ObjectsPanel_changed', (settings) => {
      this.sceneManager.setObjectSettings(settings);
    });
    window.eventBus.on('ObjectsPanel_resetPosition', () => {
      this.sceneManager.resetObjectPosition();
    });
    window.eventBus.on('ObjectsPanel_transmissionChanged', (options) => {
      this.sceneManager.setTransmission(options);
    });
    window.eventBus.on('ObjectsPanel_lettersChanged', (visible) => {
      this.sceneManager.setCompassLetters(visible);
    });
    // Camera following the object (bottom-right button)
    window.eventBus.on('SidePanel_followClicked', () => {
      this.sceneManager.changeCamera('F');
      this.sceneManager.setFollow(!this.sceneManager.follow);
    });
    // ***** RECORD HEIGHT PANEL *****
    window.eventBus.on('RenderHeightPanel_coverageChange', (coverage) => {
      this.sceneManager.recorder.changeCoverage(coverage);
    });
    window.eventBus.on('RenderHeightPanel_renderFramesClicked', (el) => {
      this.sceneManager.recordHeights(el);
    });
    // ***** BOTTOM-RIGHT BUTTONS *****
    // They move the free camera, so switch back to it first
    window.eventBus.on('SidePanel_faceNorthClicked', () => {
      this.sceneManager.changeCamera('F');
      this.sceneManager.faceNorthward();
    });
    window.eventBus.on('SidePanel_centerCameraClicked', () => {
      this.sceneManager.changeCamera('F');
      this.sceneManager.centerCamera();
    });


    // ***** SIDE PANEL - EXPORT WAVES *****
    window.eventBus.on('SidePanel_ExportWavesClicked', ()=>{
      this.sceneManager.exportOceanParamsJSON();
    })



    // ********** CMEMS DATA **********
    window.eventBus.on('WidgetExternalData_CMEMSDataLoaded', dataValues => {
      
      // Wave sign. height
      this.sceneManager.ocean.updateWaveSignificantHeight(dataValues['Wave significant height'].value);
      // Wave direction
      this.sceneManager.ocean.updateMeanWaveDirection(dataValues['Wave direction'].value);
      // Calculate spread according to difference between wave and wind wave direction
      let angleDiff = Math.abs(dataValues['Wave direction'].value - dataValues['Wind wave direction'].value);
      let dirSpreading = Math.min(Math.max(30, angleDiff * 2), 180);
      this.sceneManager.ocean.updateDirectionalSpread(dirSpreading);
      // Steepness based on wind wave
      // TODO: generate new parameters based on a relationship between wind and period
      // let percentageWindWave = dataValues['Wind wave significant height'].value / dataValues['Wave significant height'].value;
      // let steepness = 0.05 + 0.25 * Math.min(1, percentageWindWave); // TODO: use wind wave directly?
      // this.sceneManager.ocean.updateSteepness(steepness);

      // Swell 1
      // this.generateSwell(dataValues['Primary swell wave significant height'].value, dataValues['Primary swell wave direction'].value);
      // Swell 2
      // this.generateSwell(dataValues['Secondary swell wave significant height'].value, dataValues['Secondary swell wave direction'].value, 1);

      // Flag
      this.sceneManager.flag.showFlag();
      // Phillips, O.M. 1957. On the generation of waves by turbulent wind. Journal of Fluid Mechanics. 2 (5): 417–445.
      // Hs = C * (U^2 / g)
      let wwHm0 = dataValues['Wind wave significant height'].value;
      let C = 0.08;
      let U = Math.sqrt(wwHm0 * 9.81 / C); // wind speed in m/s
      this.sceneManager.flag.setWindParameters('windSpeed', U * 3.6); // km/h
      this.sceneManager.flag.setWindParameters('windDirection', dataValues['Wind wave direction'].value);
    })






    // ***** TIME BAR WITH DATA *****
    const updateData = (dataInTimestamp) => {
      // Ocean
      if (this.sceneManager.ocean){
        if (dataInTimestamp['Hm0']){
          // TODO: THIS CALLS GENERATEWAVES 3 TIMES (PARAMETERS COULD BE SET AT ONCE)
          this.sceneManager.ocean.updateWaveSignificantHeight(dataInTimestamp['Hm0']);
          this.sceneManager.ocean.updateMeanWaveDirection(dataInTimestamp['Mdir']);
          this.sceneManager.ocean.updateDirectionalSpread(dataInTimestamp['Spr1']);
          // Generate swell
          // this.generateSwell(dataInTimestamp['Hm0'], dataInTimestamp['Mdir']);
          // Calculate steepness
          // let steepness = 0.1 + 0.3 * Math.min(1, dataInTimestamp['Hm0'] / 6);
          // this.sceneManager.ocean.updateSteepness(steepness);
        } else { // No ocean data
          this.sceneManager.ocean.updateWaveSignificantHeight(0.1);
          this.sceneManager.ocean.updateMeanWaveDirection(0);
          this.sceneManager.ocean.updateDirectionalSpread(180);
          // this.sceneManager.ocean.updateSteepness(0.05);
          // Reset swell
          // this.generateSwell(0.05, 180);
        }
      }
      // Wind
      if (this.sceneManager.flag){
        if (dataInTimestamp['WSPD']){
          this.sceneManager.flag.showFlag();
          this.sceneManager.flag.setWindParameters('windSpeed', dataInTimestamp['WSPD'] * 3.6); // km/h
          this.sceneManager.flag.setWindParameters('windDirection', dataInTimestamp['WDIR']);
          // Ocean steepness
          if (this.sceneManager.ocean){
            let windKMH = dataInTimestamp['WSPD'] * 3.6;
            // TODO: update ocean parameters according to wind
            // let steepness = 0.05 + 0.25 * Math.min(1, windKMH / 25);
            // this.sceneManager.ocean.updateSteepness(steepness);
          }
        } else { // Hide flag when there is no wind data
          this.sceneManager.flag.hideFlag();
        }
      }// Wind text
      if (this.sceneManager.windText){
        if (dataInTimestamp['WSPD']) {
          let text = (dataInTimestamp['WSPD'] * 3.6).toFixed(1);
          this.sceneManager.windText.updateText(text + " km/h");
        } else
          this.sceneManager.windText.removeText();
      }
      // Currents
      if (this.sceneManager.currents && dataInTimestamp['UCUR_0m']){
        this.sceneManager.currents.showCurrents();
        this.sceneManager.currents.setCurrentParameters(dataInTimestamp);
      } else if (this.sceneManager.currents) {
        this.sceneManager.currents.hideCurrents();
      }

      // Temperature and salinity texts
      if (this.sceneManager.tempText)
        if (dataInTimestamp['TEMP'])
          this.sceneManager.tempText.updateText(dataInTimestamp['TEMP'].toFixed(1) + " C");
        else
          this.sceneManager.tempText.removeText();
      if (this.sceneManager.salText)
        if (dataInTimestamp['PSAL'])
          this.sceneManager.salText.updateText(dataInTimestamp['PSAL'].toFixed(1) + " psu");
        else
          this.sceneManager.salText.removeText();

    };
    
    window.eventBus.on('DataStreamsBar_dataDailyUpdate', updateData);
    window.eventBus.on('DataStreamsBar_dataHalfHourlyUpdate', updateData);

    // ***** SEA PANEL *****
    // Change ocean steepness
    window.eventBus.on('SeaPanel_steepnessSliderClicked', (steepness) => {
      if (this.sceneManager.ocean)
        this.sceneManager.ocean.updateSteepness(steepness);
    });
    // Change wave significant height
    window.eventBus.on('SeaPanel_waveSignificantHeightSliderClicked', (hm0) => {
      if (this.sceneManager.ocean)
        this.sceneManager.ocean.updateWaveSignificantHeight(hm0);
    });
    // Change mean wave direction
    window.eventBus.on('SeaPanel_meanWaveDirectionKnobClicked', (mdir) => {
      if (this.sceneManager.ocean)
        this.sceneManager.ocean.updateMeanWaveDirection(mdir);
    });
    // Change swell 1
    window.eventBus.on('SeaPanel_swell1HeightSliderClicked', (height) => {
      if (this.sceneManager.ocean)
        this.sceneManager.ocean.updateSwell('height',height, 0);
    });
    window.eventBus.on('SeaPanel_swell1DirectionKnobClicked', (direction) => {
      if (this.sceneManager.ocean)
        this.sceneManager.ocean.updateSwell('direction', direction, 0);
    });
    window.eventBus.on('SeaPanel_swell1SteepnessSliderClicked', (steepness) => {
      if (this.sceneManager.ocean)
        this.sceneManager.ocean.updateSwell('steepness', steepness, 0);
    });
    // ***** WIND PANEL *****
    // Change wind
    window.eventBus.on('WindPanel_windSpeedSliderClicked', (windSpeed) => {
      if (this.sceneManager.flag)
        this.sceneManager.flag.setWindParameters('windSpeed', windSpeed);
      if (this.sceneManager.windText)
        this.sceneManager.windText.updateText(windSpeed.toFixed(1) + ' km/h');
    });
    window.eventBus.on('WindPanel_windDirectionKnobClicked', (direction) => {
      if (this.sceneManager.flag)
        this.sceneManager.flag.setWindParameters('windDirection', direction);
    });



    // ****** LOADING SCREEN  - INITIAL PARAMETERS *****
    window.eventBus.on('SceneManager_LoadingComplete', () => {
        let params = {
        'Hm0': 0.3,
        'Mdir': 97,
        'Spr1': 150,
        'WSPD': 6,
        'WDIR': 180,
      }
      updateData(params);
      // Physics-based (on by default): drives Generation from the start
      const twin = window.physicsBased;
      if (twin && twin.enabled) {
        window.PhysicsBased.initialiseFrom(twin, this.sceneManager);
        window.PhysicsBased.apply(twin);
      }
    });

    



    // Event emitters
    // Listeners: SidePanel (compass)
    this.sceneManager.controls.addEventListener('change', (e) => {
      window.eventBus.emit('Canvas3D_cameraChange', this.sceneManager);

      // Update text mesh
      if (this.sceneManager.scene){
        if (this.sceneManager.windText){
          this.sceneManager.windText.faceCamera();
        }
      }

    });

  },
  data() {
    return {

    }
  },
  methods: {
    //onclick: function(e){},    
    // generateSwell: function(Hm0, Mdir, index) {
    //   // Calculate steepness
    //   let steepness = 0.1 + 0.2 * Math.min(1, Hm0/3);
    //   if (Hm0 < 0.1) steepness = 0.05;
    //   this.sceneManager.ocean.updateSwell('height', Hm0, index);
    //   this.sceneManager.ocean.updateSwell('direction', Mdir, index);
    //   this.sceneManager.ocean.updateSwell('steepness', steepness, index);
    // },
  },
  components: {
    //"ol-map": Map,
  }
}
</script>


<style scoped>
#canvas3Dcontainer{
  position: relative;
  width: 100%;
  height: 100%;
}

#canvas3D {
  width: 100%;
  height: 100%;
  position: absolute;
  background-color: red;
  z-index: 0;
}
</style>