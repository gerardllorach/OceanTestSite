<template>
  <div id="environment-panel" class="content">

    <p>The sky of a place at a time: the sun, the moon (with its phase), the planets and the stars are where they
      really are, and the atmosphere scatters their light (blue sky, sunsets, twilight, moonlit nights). The water
      reflects this sky and is lit by it.</p>

    <!-- MODE -->
    <div class="container-vertical options">
      <p class="section-title">Sun</p>
      <div class="segmented" role="radiogroup" aria-label="Position of the sun">
        <button class="clickable" role="radio" :aria-checked="settings.mode == 'real'"
          :class="{ 'button-active': settings.mode == 'real' }" @click="setMode('real')"
          title="The sun where it is at the place and time below">Real (place and time)</button>
        <button class="clickable" role="radio" :aria-checked="settings.mode == 'manual'"
          :class="{ 'button-active': settings.mode == 'manual' }" @click="setMode('manual')"
          title="Move the sun by hand, to check the reflections from any angle">Manual</button>
      </div>

      <template v-if="settings.mode == 'manual'">
        <!-- Elevation: the sun moves on a vertical semicircle -->
        <sun-arc-control :value="arcAngle" :azimuth="azimuth" @change="onArcChange"></sun-arc-control>
        <p class="hint">Drag the sun along the arc, or focus it and use the arrow keys (shift: 10°).</p>
        <div class="container-horizontal orientation">
          <div class="knob-wrap">
            <knob size="60px" :value="azimuth" @change="onAzimuthChange"></knob>
          </div>
          <div class="readouts">
            <div>Arc orientation: right horizon at <b>{{ compass(azimuth) }}</b></div>
            <div>Sun elevation: <b>{{ manualElevation.toFixed(0) }}°</b></div>
            <div>Sun bearing: <b>{{ manualBearingText }}</b></div>
          </div>
        </div>
        <div class="buttons">
          <button class="clickable" @click="resetManual" title="Sun overhead">Reset (overhead)</button>
        </div>
      </template>
      <div v-else class="readouts">
        <div>Sun: <b>{{ fmtElev(sky.sun) }}</b> elevation, bearing <b>{{ sky.sun ? compass(sky.sun.azimuth) : '–' }}</b>
          <span v-if="sky.sun && sky.sun.elevation < 0" class="muted">({{ twilightText }})</span></div>
      </div>
      <div class="readouts">
        <div>Moon: <b>{{ fmtElev(sky.moon) }}</b> elevation, bearing <b>{{ sky.moon ? compass(sky.moon.azimuth) : '–' }}</b></div>
        <div v-if="sky.moon">{{ sky.moon.name }}, <b>{{ (100 * sky.moon.fraction).toFixed(0) }}%</b> lit</div>
      </div>
    </div>

    <!-- PLACE -->
    <div class="container-vertical options">
      <p class="section-title">Place</p>
      <div class="container-horizontal wrap">
        <label class="field">Latitude
          <input type="number" step="0.0001" min="-90" max="90" :value="settings.lat.toFixed(4)"
            @change="setLat($event.target.value)" aria-label="Latitude in degrees, north positive">
        </label>
        <label class="field">Longitude
          <input type="number" step="0.0001" min="-180" max="180" :value="settings.lon.toFixed(4)"
            @change="setLon($event.target.value)" aria-label="Longitude in degrees, east positive">
        </label>
      </div>
      <div class="readouts">
        <div>{{ settings.locationName || 'Custom place' }}</div>
      </div>
      <div class="buttons">
        <button class="clickable" @click="resetPlace">Somorrostro buoy (Barcelona)</button>
      </div>
      <p class="hint left">A place picked in Generation &gt; Digital twin moves the sky there too.</p>
    </div>

    <!-- TIME -->
    <div class="container-vertical options">
      <p class="section-title">Time</p>
      <div class="container-horizontal wrap">
        <label class="field">Date and time (UTC)
          <input type="datetime-local" step="60" :value="utcInputValue" @change="setDate($event.target.value)">
        </label>
        <button class="clickable" :class="{ 'button-active': settings.live }" @click="setNow"
          title="Follow the clock">Now</button>
      </div>
      <div class="readouts">
        <div>{{ localTimeText }}</div>
      </div>
      <p class="section-subtitle">Time-lapse</p>
      <div class="segmented" role="radiogroup" aria-label="Speed of the sky time">
        <button v-for="s in SPEEDS" :key="s.value" class="clickable" role="radio" :aria-checked="settings.speed == s.value"
          :class="{ 'button-active': settings.speed == s.value }" @click="setSpeed(s.value)" :title="s.title">{{ s.label }}</button>
      </div>
    </div>

    <!-- CLOUDS -->
    <div class="container-vertical options">
      <p class="section-title">Clouds</p>
      <div class="segmented" role="radiogroup" aria-label="Source of the clouds">
        <button v-for="c in CLOUD_SOURCES" :key="c.id" class="clickable" role="radio" :aria-checked="clouds.source == c.id"
          :class="{ 'button-active': clouds.source == c.id }" @click="setCloudSource(c.id)" :title="c.title">{{ c.label }}</button>
      </div>
      <div class="readouts" aria-live="polite">
        <div>{{ cloudStatus.message || '–' }}</div>
        <div v-if="cloudStatus.time && clouds.source != 'manual' && clouds.source != 'off'">Data of
          {{ fmtDate(cloudStatus.time) }}</div>
        <div v-if="cloudStatus.wind && clouds.source != 'off'">Drift: {{ cloudStatus.wind.speed.toFixed(1) }} m/s from
          {{ compass(cloudStatus.wind.direction) }} <span class="muted">({{ cloudStatus.wind.source }})</span></div>
      </div>
      <template v-if="clouds.source == 'manual'">
        <label class="slider">Cover <b>{{ Math.round(clouds.manual.cover * 100) }} %</b>
          <input type="range" min="0" max="1" step="0.01" :value="clouds.manual.cover" @change="setManual('cover', $event.target.value)">
        </label>
        <label class="slider">Cloud top <b>{{ clouds.manual.top.toFixed(1) }} km</b>
          <input type="range" min="0.6" max="12" step="0.1" :value="clouds.manual.top" @change="setManual('top', $event.target.value)">
        </label>
        <label class="slider">Opacity <b>{{ clouds.manual.eps.toFixed(2) }}</b> <span class="muted">(low: thin cirrus; high above 7 km: storm)</span>
          <input type="range" min="0.05" max="1" step="0.01" :value="clouds.manual.eps" @change="setManual('eps', $event.target.value)">
        </label>
      </template>
      <p class="hint left">Satellite: Meteosat cloud top height and 10.5 µm infrared (EUMETSAT, every 10-15 min, any date
        since 2020) over the ~400 km of sky visible from the sea. Future dates use the model forecast. The clouds drift
        with the wind at 850 hPa, light the sky and the sea, and cast shadows on it (medium and high quality).</p>
    </div>

    <p class="footnote">Positions: astronomy-engine (Don Cross, MIT), with refraction, topocentric moon. Stars: Yale
      Bright Star Catalogue (to magnitude 6). Atmosphere: Hillaire 2020 (Rayleigh and Mie scattering, ozone, multiple
      scattering). Moon texture: NASA SVS CGI Moon Kit. Clouds: EUMETSAT EUMETView (Meteosat CTH, MTG FCI IR 10.5 µm),
      Open-Meteo. The exposure adapts like the eye, partly: nights stay dark.</p>
  </div>
</template>



<script>

import SunArcControl from '../SunArcControl.vue';
import Knob from '../Knob.vue';

const DEFAULT_SUN = { arcAngle: 90, azimuth: 90 };
const BUOY = { lat: 41.375694, lon: 2.216194, locationName: 'Somorrostro buoy, Barcelona' };
const CLOUD_SOURCES = [
  { id: 'satellite', label: 'Satellite', title: 'Meteosat observations (EUMETSAT): where the clouds are and how high' },
  { id: 'model', label: 'Model', title: 'Low, mid and high cloud cover of the weather model (Open-Meteo)' },
  { id: 'manual', label: 'Manual', title: 'A cover, height and opacity set by hand' },
  { id: 'off', label: 'Off', title: 'Clear sky' },
];
const SPEEDS = [
  { value: 0, label: 'Pause', title: 'The sky time stops' },
  { value: 1, label: '×1', title: 'Real time' },
  { value: 60, label: '×60', title: 'A minute per second' },
  { value: 600, label: '×600', title: 'Ten minutes per second' },
  { value: 3600, label: '×3600', title: 'An hour per second' },
];

export default {
  name: "EnvironmentPanel",
  mounted() {
    if (window.sceneManager) {
      this.onSunChanged(window.sceneManager.getSunSettings());
      this.onSkyChanged({ settings: window.sceneManager.getSkySettings(), state: window.sceneManager.getSkyState() });
    }
    window.eventBus.on('SceneManager_sunChanged', this.onSunChanged);
    window.eventBus.on('SceneManager_skyChanged', this.onSkyChanged);
    window.eventBus.on('SceneManager_cloudStatus', this.onCloudStatus);
    if (window.sceneManager) {
      this.clouds = window.sceneManager.getCloudSettings();
      this.onCloudStatus(window.sceneManager.getCloudStatus());
    }
  },
  unmounted() {
    window.eventBus.off('SceneManager_sunChanged', this.onSunChanged);
    window.eventBus.off('SceneManager_skyChanged', this.onSkyChanged);
    window.eventBus.off('SceneManager_cloudStatus', this.onCloudStatus);
  },
  data() {
    return {
      ...DEFAULT_SUN,
      SPEEDS,
      CLOUD_SOURCES,
      clouds: { source: 'satellite', manual: { cover: 0.5, top: 2, eps: 0.9 } },
      cloudStatus: { message: '' },
      settings: { mode: 'real', lat: BUOY.lat, lon: BUOY.lon, locationName: BUOY.locationName, live: true, speed: 1, date: new Date() },
      sky: { sun: null, moon: null },
    };
  },
  computed: {
    manualElevation() {
      return this.arcAngle <= 90 ? this.arcAngle : 180 - this.arcAngle;
    },
    manualBearingText() {
      if (Math.abs(this.arcAngle - 90) < 0.05) return 'overhead';
      return this.compass(this.arcAngle < 90 ? this.azimuth : this.azimuth + 180);
    },
    // Value of the datetime-local input, in UTC
    utcInputValue() {
      const d = this.settings.date;
      return d ? d.toISOString().slice(0, 16) : '';
    },
    localTimeText() {
      const d = this.settings.date;
      if (!d) return '';
      const s = d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
      return (this.settings.live ? 'Now: ' : '') + s + ' (this browser\'s time zone)';
    },
    twilightText() {
      const e = this.sky.sun ? this.sky.sun.elevation : 0;
      if (e > -0.833) return 'sunset or sunrise';
      if (e > -6) return 'civil twilight';
      if (e > -12) return 'nautical twilight';
      if (e > -18) return 'astronomical twilight';
      return 'night';
    },
  },
  methods: {
    onSunChanged: function (s) {
      this.arcAngle = s.arcAngle;
      this.azimuth = s.azimuth;
    },
    onSkyChanged: function ({ settings, state }) {
      if (settings) this.settings = settings;
      if (state) this.sky = { sun: state.sun, moon: state.moon };
    },
    onCloudStatus: function (status) {
      if (status) this.cloudStatus = { ...status };
    },
    setCloudSource: function (source) {
      this.clouds.source = source;
      window.eventBus.emit('EnvironmentPanel_cloudsChanged', { source });
    },
    setManual: function (key, value) {
      this.clouds.manual[key] = Number(value);
      window.eventBus.emit('EnvironmentPanel_cloudsChanged', { manual: { ...this.clouds.manual } });
    },
    fmtDate: function (d) {
      const date = d instanceof Date ? d : new Date(d);
      return date.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
    },
    emitSky: function (partial) {
      window.eventBus.emit('EnvironmentPanel_skyChanged', partial);
    },
    setMode: function (mode) {
      this.settings.mode = mode;
      this.emitSky({ mode });
      if (mode == 'manual') this.emitSun();
    },
    setLat: function (value) {
      const lat = Math.max(-90, Math.min(90, Number(value)));
      if (Number.isFinite(lat)) this.emitSky({ lat, locationName: '' });
    },
    setLon: function (value) {
      let lon = Number(value);
      if (!Number.isFinite(lon)) return;
      lon = ((lon + 180) % 360 + 360) % 360 - 180;
      this.emitSky({ lon, locationName: '' });
    },
    resetPlace: function () {
      this.emitSky({ ...BUOY });
    },
    setDate: function (value) {
      if (!value) return;
      const date = new Date(value + ':00Z');
      if (!isNaN(date)) this.emitSky({ date, speed: this.settings.speed == 0 ? 0 : this.settings.speed });
    },
    setNow: function () {
      this.emitSky({ live: true, speed: 1 });
    },
    setSpeed: function (speed) {
      this.emitSky({ speed });
    },
    onArcChange: function (angle) {
      this.arcAngle = angle;
      this.emitSun();
    },
    onAzimuthChange: function (angle) {
      this.azimuth = Math.round(angle);
      this.emitSun();
    },
    resetManual: function () {
      Object.assign(this, DEFAULT_SUN);
      this.emitSun();
    },
    emitSun: function () {
      window.eventBus.emit('EnvironmentPanel_sunChanged', { arcAngle: this.arcAngle, azimuth: this.azimuth });
    },
    fmtElev: function (body) {
      return body ? body.elevation.toFixed(1) + '°' : '–';
    },
    compass: function (deg) {
      deg = ((deg % 360) + 360) % 360;
      return Math.round(deg) + '° ' + (window.AnalysisCharts ? window.AnalysisCharts.compass(deg) : '');
    },
  },
  components: {
    'sun-arc-control': SunArcControl,
    'knob': Knob,
  }
}
</script>



<style scoped>
.content {
  padding: 20px;
  overflow: auto;
  font-size: small;
  max-width: 700px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.content > p {
  margin: 0;
}

.container-vertical {
  display: flex;
  flex-direction: column;
  flex-wrap: nowrap;
  gap: 8px;
}

.options {
  padding: 16px 20px;
  background: var(--lightBlue);
  border-radius: 20px;
}

.section-title {
  font-weight: 600;
  margin: 0;
}

.section-subtitle {
  font-weight: 600;
  font-size: x-small;
  margin: 4px 0 0;
}

.segmented {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.segmented button {
  padding: 4px 12px;
}

.hint {
  margin: 0;
  font-size: x-small;
  text-align: center;
}

.hint.left {
  text-align: left;
}

.container-horizontal {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 16px;
}

.container-horizontal.wrap {
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 10px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: x-small;
}

.field input {
  font-size: small;
  padding: 2px 6px;
  border: 1px solid #9bb8c9;
  border-radius: 6px;
  background: white;
}

.field input[type="number"] {
  width: 110px;
}

.knob-wrap {
  display: flex;
  justify-content: center;
  min-width: 70px;
}

.readouts {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.muted {
  color: #3d3c39;
}

.buttons {
  display: flex;
  justify-content: center;
}

.buttons button, .container-horizontal button {
  padding: 4px 14px;
}

.slider {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: x-small;
}

.slider input {
  width: 100%;
}

.footnote {
  color: #3d3c39;
  font-size: x-small;
}
</style>
