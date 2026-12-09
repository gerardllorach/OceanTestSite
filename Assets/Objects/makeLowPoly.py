# Low-poly versions of the objects (Environment > Objects): the scene loads them first, then the full models.
# Decimates every mesh to a target number of triangles and embeds the textures downscaled, as JPEG.
#
#   /Applications/Blender.app/Contents/MacOS/Blender -b --python makeLowPoly.py
#
# Writes <model>_low.glb next to each model. Re-run after changing a model.

import bpy, os

HERE = os.path.dirname(os.path.abspath(__file__))

# (source, output, target triangles, texture size)
MODELS = [
  ('BuoysAndDrifters/MSMBuoy/MSMBuoy.glb', 'BuoysAndDrifters/MSMBuoy/MSMBuoy_low.glb', 3500, 512),
  ('BuoysAndDrifters/EMSToroidalBuoy/EMSToroidalBuoy.glb', 'BuoysAndDrifters/EMSToroidalBuoy/EMSToroidalBuoy_low.glb', 3500, 512),
  ('BuoysAndDrifters/SomorrostroBuoy/SomorrostroBuoy.glb', 'BuoysAndDrifters/SomorrostroBuoy/SomorrostroBuoy_low.glb', 2500, 512),
  ('BuoysAndDrifters/POEMSOLABuoy/POEMSOLABuoy.glb', 'BuoysAndDrifters/POEMSOLABuoy/POEMSOLABuoy_low.glb', 3000, 512),
  ('BuoysAndDrifters/CODEDrifter/CODEDavis.glb', 'BuoysAndDrifters/CODEDrifter/CODEDavis_low.glb', 1200, 256),
  ('BuoysAndDrifters/StokesDrifter/StokesDrifter.glb', 'BuoysAndDrifters/StokesDrifter/StokesDrifter_low.glb', 800, 256),
  ('BuoysAndDrifters/ArgoFloat/Argo.glb', 'BuoysAndDrifters/ArgoFloat/Argo_low.glb', 1200, 256),
  ('BuoysAndDrifters/SVPDrifter/SVP.glb', 'BuoysAndDrifters/SVPDrifter/SVP_low.glb', 1500, 256),
  ('salt-beaten_fishing_trawler_game-ready/scene.gltf', 'salt-beaten_fishing_trawler_game-ready/trawler_low.glb', 8000, 512),
]


def triangles(ob):
  return sum(len(p.vertices) - 2 for p in ob.data.polygons)


for src, dst, target, tex in MODELS:
  bpy.ops.wm.read_factory_settings(use_empty=True)
  bpy.ops.import_scene.gltf(filepath=os.path.join(HERE, src))
  meshes = [o for o in bpy.context.scene.objects if o.type == 'MESH']
  total = sum(triangles(o) for o in meshes)
  ratio = min(1.0, target / max(total, 1))
  for ob in meshes:
    if ob.data.users > 1: ob.data = ob.data.copy()  # Instanced meshes (EMS buoy): modifiers apply to single users only
    if ratio < 1:
      mod = ob.modifiers.new('Decimate', 'DECIMATE')
      mod.ratio = ratio
      mod.use_collapse_triangulate = True
      bpy.context.view_layer.objects.active = ob
      bpy.ops.object.modifier_apply(modifier=mod.name)
  for img in bpy.data.images:
    if img.size[0] > tex or img.size[1] > tex:
      img.scale(min(tex, img.size[0]), min(tex, img.size[1]))
  out = os.path.join(HERE, dst)
  bpy.ops.export_scene.gltf(filepath=out, export_format='GLB', export_image_format='JPEG', export_jpeg_quality=82,
                            export_animations=False, export_yup=True)
  print('LOWPOLY', dst, total, '->', sum(triangles(o) for o in meshes), 'tris', os.path.getsize(out) // 1024, 'KB')
