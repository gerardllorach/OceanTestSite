import { ObjectEntity, OBJECTS_PATH } from '/SeaStateVirtualLab/Assets/Objects/ObjectEntity.js';

// RULER: a 10 m pole with marks, static at (0, 0), from 5 m below to 5 m above the mean sea level. It does not float:
// it is a scale for the waves (Environment > Objects).

class RulerEntity extends ObjectEntity {

  constructor(scene, options = {}) {
    super(scene, options);
    this.root.visible = true;
    this.loadModels(null, OBJECTS_PATH + 'Ruler/ruler.glb', gltf => {
      this.obj = gltf.scene.children[0] || gltf.scene;
      return gltf.scene;
    });
  }
}

export { RulerEntity };
