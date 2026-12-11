<template>
  <div id="objects-panel" class="content">

    <p>An object placed at the centre of the scene (0, 0). It floats on the waves: it rises and tilts with the surface
      under its hull, follows the orbital motion of the water, and a breaking crest pushes it forward and down. Moored
      buoys stay at the centre; drifters, the vessel and the dummy drift with the waves (Stokes drift) and the wind
      (leeway), and the camera follows them. The ruler is fixed, as a scale.</p>

    <label class="check"><input type="checkbox" :checked="letters" @change="setLetters($event.target.checked)">
      Show the N and S letters on the sea</label>

    <!-- OPTIONS OF THE SELECTED OBJECT -->
    <div v-if="settings.id != 'none' && settings.id != 'ruler'" class="container-vertical options">
      <p class="section-title">{{ selected ? selected.label : '' }}</p>

      <template v-if="settings.id == 'dummy'">
        <div class="segmented" role="radiogroup" aria-label="State of the person">
          <button class="clickable" role="radio" :aria-checked="settings.dummyState == 'alive'"
            :class="{ 'button-active': settings.dummyState == 'alive' }" @click="change({ dummyState: 'alive' })"
            title="Face up, the head out of the water and back, most of the body in the water">Alive (face up)</button>
          <button class="clickable" role="radio" :aria-checked="settings.dummyState == 'deceased'"
            :class="{ 'button-active': settings.dummyState == 'deceased' }" @click="change({ dummyState: 'deceased' })"
            title="Floating face down, the limbs hanging">Deceased (face down)</button>
        </div>
        <label class="check"><input type="checkbox" :checked="settings.lifeJacket"
          @change="change({ lifeJacket: $event.target.checked })"> Life jacket (shown)</label>
        <p class="hint left">The posture comes from where the buoyancy is: the life jacket turns an alive person face up;
          without it the air in the lungs keeps the back at the surface. The jacket checkbox only changes the model.</p>
      </template>

      <div class="container-horizontal orientation">
        <div class="knob-wrap">
          <knob size="60px" :value="settings.heading" @change="onHeading"></knob>
        </div>
        <div class="readouts">
          <div>{{ settings.id == 'dummy' ? 'Head towards' : (settings.id == 'vessel' ? 'Bow towards' : 'Heading') }}:
            <b>{{ compass(settings.heading) }}</b></div>
          <div v-if="seaText">Waves travel towards <b>{{ seaText }}</b></div>
        </div>
      </div>

      <div class="readouts" aria-live="polite">
        <div>Model: <b>{{ lodText }}</b></div>
        <template v-if="state.heave !== undefined">
          <div>Heave <b>{{ fmt(state.heave) }} m</b>, pitch <b>{{ fmt(state.pitch, 1) }}°</b>, roll <b>{{ fmt(state.roll, 1) }}°</b></div>
          <div v-if="!settings.drifting || !canDrift">Pushed by breakers: <b>{{ fmt(state.surge) }} m</b> from its place</div>
        </template>
        <template v-if="state.faceClearance !== undefined">
          <div>Face <b>{{ fmt(Math.abs(state.faceClearance)) }} m</b> {{ state.faceClearance >= 0 ? 'above' : 'below' }} the surface,
            facing <b>{{ state.faceUp > 0.3 ? 'up' : (state.faceUp < -0.3 ? 'down' : 'sideways') }}</b></div>
        </template>
        <div v-if="state.breaking !== undefined">Breaking on it: <b>{{ Math.round(100 * state.breaking) }} %</b></div>
        <div class="muted">Surface sampled on the {{ gpu ? 'GPU (FFT sea)' : 'CPU (Gerstner waves)' }}</div>
      </div>

      <!-- DRIFT -->
      <template v-if="canDrift">
        <label class="check"><input type="checkbox" :checked="settings.drifting"
          @change="change({ drifting: $event.target.checked })"> Drift with the waves and the wind</label>
        <div v-if="settings.drifting && state.drift !== undefined" class="readouts" aria-live="polite">
          <div>Drifting <b>{{ fmt(100 * state.drift, 1) }} cm/s</b> towards <b>{{ compass(state.driftDir) }}</b></div>
          <div class="muted">Stokes drift {{ fmt(100 * state.stokes, 1) }} cm/s at its depth, leeway {{ fmt(100 * state.leeway, 1) }} cm/s</div>
          <div>{{ fmt(distance, 0) }} m from the centre</div>
        </div>
        <div class="buttons-row">
          <button class="clickable small-button" @click="resetPosition">Back to the centre</button>
        </div>
      </template>
      <p v-else-if="settings.id.startsWith('buoy:')" class="hint left">Moored: the mooring brings it back to its place
        after a breaker pushes it.</p>
    </div>
    <div v-else-if="settings.id == 'ruler'" class="readouts">
      <div class="muted">Model: {{ lodText }}</div>
    </div>

    <!-- THE WATER: its clarity (Assets/Ocean/Transmission.js, Underwater.js), the object seen through it -->
    <div class="container-vertical options">
      <p class="section-title">Water</p>
      <div class="segmented" role="radiogroup" aria-label="Clarity of the water">
        <button v-for="(c, key) in transmission.clarities" :key="key" class="clickable" role="radio"
          :aria-checked="transmission.clarity == key" :class="{ 'button-active': transmission.clarity == key }"
          @click="setTransmission({ clarity: key })">{{ c.label }}</button>
      </div>
      <label v-if="settings.id != 'none'" class="check"><input type="checkbox" :checked="transmission.enabled"
        @change="setTransmission({ enabled: $event.target.checked })"> See the parts under the water</label>
      <p class="hint left">How far you see in the water (red goes first). From above, the object shows through it, bent
        by the waves, hidden by the reflection at grazing angles and by the foam (not in low quality). Under the water,
        everything fades into its colour.</p>
    </div>

    <!-- CATALOG -->
    <div v-for="group in groups" :key="group.name" class="container-vertical options">
      <p class="section-title">{{ group.name }}</p>
      <div class="cards" role="radiogroup" :aria-label="group.name">
        <button v-for="o in group.items" :key="o.id" class="card clickable" role="radio" :aria-checked="settings.id == o.id"
          :class="{ 'button-active': settings.id == o.id }" @click="select(o.id)">
          <span class="card-label">{{ o.label }}</span>
          <span class="card-detail">{{ o.detail }}</span>
        </button>
      </div>
      <!-- Attribution of the models of this section, when one of them is shown -->
      <p v-if="ATTRIBUTIONS[group.name] && group.items.some(o => o.id == settings.id)" class="attribution">
        <template v-if="ATTRIBUTIONS[group.name] == 'dataset'">3D model: {{ DATASET.text }}
          <a :href="DATASET.url" target="_blank" rel="noopener noreferrer">{{ DATASET.url }}</a></template>
        <template v-else-if="ATTRIBUTIONS[group.name] == 'trawler'">3D model: "<a :href="TRAWLER.url" target="_blank"
          rel="noopener noreferrer">Salt-Beaten Fishing Trawler (Game-Ready)</a>" by Moon Moon (Sketchfab), licensed under
          <a href="http://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer">CC-BY-4.0</a>.
          Scaled to 20 m and simplified for the low-poly version.</template>
        <template v-else>{{ ATTRIBUTIONS[group.name] }}</template>
      </p>
    </div>

    <p class="footnote">Models are shown low-poly first, then in full (low quality keeps them low-poly).</p>
  </div>
</template>



<script>

import Knob from '../Knob.vue';

const LOD_TEXT = { none: '–', loading: 'loading…', low: 'low-poly (full model loading)', high: 'full', error: 'could not load' };

// Attributions of the models, by section of the catalog: 'dataset' (DATASET), 'trawler', or a text
const DATASET = {
  text: 'Llorach Tó, G. (2026). 3D oceanographic assets for the web and digital twins (Version 1.0) [Dataset]. ICATMAR, ICM-CSIC.',
  url: 'https://doi.org/10.5281/zenodo.20664552',
};
const TRAWLER = { url: 'https://sketchfab.com/3d-models/salt-beaten-fishing-trawler-game-ready-fd28c35b76754c9386b32aa281a0e238' };
const ATTRIBUTIONS = {
  Buoys: 'dataset',
  Drifters: 'dataset',
  Vessels: 'trawler',
  People: 'Rescue dummy: low-poly model made for Sea State Virtual Lab (Assets/Objects/Dummy/buildDummy.py), after the Ruth Lee water rescue dummies.',
};

export default {
  name: "ObjectsPanel",
  mounted() {
    if (window.sceneManager) {
      this.catalog = window.sceneManager.getObjectCatalog();
      this.onChanged(window.sceneManager.getObjectState());
    }
    window.eventBus.on('ObjectsManager_changed', this.onChanged);
  },
  unmounted() {
    window.eventBus.off('ObjectsManager_changed', this.onChanged);
  },
  data() {
    return {
      catalog: [],
      settings: { id: 'ruler', heading: 0, dummyState: 'alive', lifeJacket: true },
      status: { lod: 'none' },
      state: {},
      gpu: false,
      canDrift: false,
      seaDirection: null,
      letters: window.sceneManager ? window.sceneManager.lettersVisible : true,
      transmission: window.sceneManager ? window.sceneManager.getTransmission() : { enabled: true, clarity: 'coastal', clarities: {} },
      ATTRIBUTIONS, DATASET, TRAWLER,
    };
  },
  computed: {
    groups() {
      const groups = [];
      for (const o of this.catalog) {
        let g = groups.find(g => g.name == o.group);
        if (!g) groups.push(g = { name: o.group, items: [] });
        g.items.push(o);
      }
      return groups;
    },
    selected() {
      return this.catalog.find(o => o.id == this.settings.id);
    },
    lodText() {
      const lod = this.status.lod;
      if (lod == 'low' && this.settings.id == 'dummy') return 'low-poly';
      return LOD_TEXT[lod] || lod;
    },
    seaText() {
      return this.seaDirection == null ? '' : this.compass(this.seaDirection);
    },
    distance() {
      return this.state.x === undefined ? 0 : Math.hypot(this.state.x, this.state.z);
    },
  },
  methods: {
    onChanged: function (s) {
      if (!s) return;
      this.settings = s.settings;
      this.status = s.status || {};
      this.state = s.state || {};
      this.gpu = s.gpu;
      this.canDrift = !!s.canDrift;
      const sea = window.sceneManager && window.sceneManager.getFFTSea && window.sceneManager.getFFTSea();
      const u = window.sceneManager && window.sceneManager.ocean.oceanTile.material.uniforms.u_seaDirection.value;
      this.seaDirection = sea && u ? ((Math.atan2(u.x, -u.y) * 180 / Math.PI) + 360) % 360 : null;
    },
    select: function (id) {
      this.change({ id });
    },
    setTransmission: function (partial) {
      Object.assign(this.transmission, partial);
      window.eventBus.emit('ObjectsPanel_transmissionChanged', partial);
    },
    setLetters: function (visible) {
      this.letters = visible;
      window.eventBus.emit('ObjectsPanel_lettersChanged', visible);
    },
    resetPosition: function () {
      window.eventBus.emit('ObjectsPanel_resetPosition');
    },
    change: function (partial) {
      Object.assign(this.settings, partial);
      window.eventBus.emit('ObjectsPanel_changed', partial);
    },
    onHeading: function (angle) {
      const heading = ((Math.round(angle) % 360) + 360) % 360;
      if (heading == this.settings.heading) return;
      this.change({ heading });
    },
    fmt: function (x, digits = 2) {
      return x === undefined || x === null || !isFinite(x) ? '–' : Number(x).toFixed(digits);
    },
    compass: function (deg) {
      deg = ((deg % 360) + 360) % 360;
      return Math.round(deg) + '° ' + (window.AnalysisCharts ? window.AnalysisCharts.compass(deg) : '');
    },
  },
  components: {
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

.cards {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 6px;
}

.card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 6px 14px;
  text-align: left;
  border-radius: 14px;
  background-color: var(--darkBlue);
  color: white;
}

.card.button-active {
  background-color: var(--red);
}

.card-label {
  font-weight: 600;
}

.card-detail {
  font-size: x-small;
}

.segmented {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.segmented button {
  padding: 4px 12px;
}

.check {
  display: flex;
  align-items: center;
  gap: 6px;
}

.hint {
  margin: 0;
  font-size: x-small;
}

.container-horizontal {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 16px;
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

.attribution {
  margin: 0;
  font-size: x-small;
  color: #1d2b3a;
  overflow-wrap: anywhere;
}

.buttons-row {
  display: flex;
  gap: 8px;
}

.small-button {
  padding: 4px 14px;
}

.footnote {
  color: #3d3c39;
  font-size: x-small;
}
</style>
