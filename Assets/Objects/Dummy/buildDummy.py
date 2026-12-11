# Builds the water rescue dummy (RescueDummy.glb, RescueDummy.blend): a low-poly mannequin in an orange coverall with
# black straps, red mesh panels, a yellow-green hood and black boots (like the Ruth Lee water rescue dummies), an
# inflated life jacket (separate mesh, same skeleton) and a skeleton for the ragdoll (DummyEntity.js).
#
#   /Applications/Blender.app/Contents/MacOS/Blender -b --python buildDummy.py
#
# Blender axes: z up, the dummy faces -y (glTF / three.js: y up, faces +z). Standing on z = 0, 1.78 m tall.
# Every part is a tube with rounded ends (or an ellipsoid) with its own frame, so that the straps and panels are
# coloured from the angle around the part and the height (one colour per face, no texture: one draw call).
# Each part is skinned to its bone, blended with the parent bone near the joint.

import bpy, bmesh, math, os
from mathutils import Vector, Matrix

HERE = os.path.dirname(os.path.abspath(__file__))
OUT_GLB = os.path.join(HERE, 'RescueDummy.glb')
OUT_BLEND = os.path.join(HERE, 'RescueDummy.blend')

# COLOURS (sRGB)
ORANGE = (1.00, 0.40, 0.06)
BLACK = (0.035, 0.035, 0.04)
RED_MESH = (0.42, 0.07, 0.05)    # Chest mesh panels (dark)
LEG_MESH = (0.80, 0.22, 0.07)    # Lower-leg mesh panels
HOOD = (0.80, 0.93, 0.10)
FACE = (0.34, 0.05, 0.09)
WHITE = (0.88, 0.88, 0.86)
SILVER = (0.70, 0.72, 0.74)
JACKET = (1.00, 0.72, 0.02)

# JOINTS (Blender coordinates). Arms 40 degrees below the horizontal (A pose): good for skinning and for the ragdoll
J = {
  'hips': (0, 0, 0.92), 'spine': (0, 0, 1.10), 'chest': (0, 0, 1.30), 'neck': (0, 0, 1.49), 'head': (0, 0, 1.59),
  'headTop': (0, 0, 1.80),
}
for side, sx in (('L', 1), ('R', -1)):
  J['shoulder.' + side] = (sx * 0.185, 0, 1.43)
  J['elbow.' + side] = (sx * 0.415, 0, 1.25)
  J['wrist.' + side] = (sx * 0.62, 0, 1.075)
  J['handTip.' + side] = (sx * 0.735, 0, 0.98)
  J['hip.' + side] = (sx * 0.095, 0, 0.92)
  J['knee.' + side] = (sx * 0.105, -0.01, 0.50)
  J['ankle.' + side] = (sx * 0.11, 0, 0.09)
  J['toe.' + side] = (sx * 0.11, -0.17, 0.03)

# BONES: name, head, tail, parent
BONES = [
  ('hips', J['hips'], J['spine'], None),
  ('spine', J['spine'], J['chest'], 'hips'),
  ('chest', J['chest'], J['neck'], 'spine'),
  ('neck', J['neck'], J['head'], 'chest'),
  ('head', J['head'], J['headTop'], 'neck'),
]
for s in ('L', 'R'):
  BONES += [
    ('upperArm.' + s, J['shoulder.' + s], J['elbow.' + s], 'chest'),
    ('forearm.' + s, J['elbow.' + s], J['wrist.' + s], 'upperArm.' + s),
    ('hand.' + s, J['wrist.' + s], J['handTip.' + s], 'forearm.' + s),
    ('thigh.' + s, J['hip.' + s], J['knee.' + s], 'hips'),
    ('shin.' + s, J['knee.' + s], J['ankle.' + s], 'thigh.' + s),
    ('foot.' + s, J['ankle.' + s], J['toe.' + s], 'shin.' + s),
  ]


class MeshBuilder:
  def __init__(self):
    self.verts = []    # (x, y, z)
    self.weights = []  # {bone: w}
    self.faces = []    # vertex indices
    self.colors = []   # face colour

  def add_vertex(self, p, weights):
    self.verts.append(tuple(p))
    self.weights.append(weights)
    return len(self.verts) - 1

  def add_face(self, idx, color_fn, frame):
    c = sum((Vector(self.verts[i]) for i in idx), Vector()) / len(idx)
    self.faces.append(idx)
    self.colors.append(color_fn(c, frame))


def frame_for(axis, ref):
  # Orthonormal frame (side, front, axis): front is `ref` made perpendicular to the axis
  w = axis.normalized()
  f = (ref - w * ref.dot(w)).normalized()
  s = f.cross(w).normalized()
  return s, f, w


def tube(mb, a, b, profile, around, bone_fn, color_fn, ref=Vector((0, -1, 0)), cap=(4, 4), cap_scale=1.0):
  """Closed tube from a to b. profile: [(t, rx, ry)] half-widths along the side and front axes at fraction t of a-b;
  rounded caps of cap rings at both ends. bone_fn(t) -> {bone: weight}. color_fn(centre, frame) -> colour"""
  a, b = Vector(a), Vector(b)
  L = (b - a).length
  s, f, w = frame_for(b - a, ref)
  frame = {'origin': a, 'side': s, 'front': f, 'axis': w, 'length': L}
  rings = []  # (axial distance, rx, ry)
  t0, rx0, ry0 = profile[0]
  r0 = max(rx0, ry0)
  for i in range(cap[0]):
    phi = -math.pi / 2 + (i + 1) * (math.pi / 2) / (cap[0] + 0)
    if i == cap[0] - 1: break
    rings.append((t0 * L + r0 * cap_scale * math.sin(phi), rx0 * math.cos(phi), ry0 * math.cos(phi)))
  for t, rx, ry in profile:
    rings.append((t * L, rx, ry))
  t1, rx1, ry1 = profile[-1]
  r1 = max(rx1, ry1)
  for i in range(1, cap[1]):
    phi = i * (math.pi / 2) / cap[1]
    rings.append((t1 * L + r1 * cap_scale * math.sin(phi), rx1 * math.cos(phi), ry1 * math.cos(phi)))
  bottom = mb.add_vertex(a + w * (t0 * L - r0 * cap_scale), bone_fn(0.0))
  top = mb.add_vertex(a + w * (t1 * L + r1 * cap_scale), bone_fn(1.0))
  ring_idx = []
  for d, rx, ry in rings:
    t = max(0.0, min(1.0, d / L))
    idx = []
    for k in range(around):
      ang = 2 * math.pi * k / around  # 0: front
      p = a + w * d + f * (math.cos(ang) * ry) + s * (math.sin(ang) * rx)
      idx.append(mb.add_vertex(p, bone_fn(t)))
    ring_idx.append(idx)
  for k in range(around):
    k1 = (k + 1) % around
    mb.add_face([bottom, ring_idx[0][k1], ring_idx[0][k]], color_fn, frame)
    for r in range(len(ring_idx) - 1):
      A, B = ring_idx[r], ring_idx[r + 1]
      mb.add_face([A[k], A[k1], B[k1], B[k]], color_fn, frame)
    mb.add_face([ring_idx[-1][k], ring_idx[-1][k1], top], color_fn, frame)
  return frame


def ellipsoid(mb, centre, axis, ref, radii, bone_fn, color_fn, around=16, rings=10):
  """radii: (side, front, axis) half-widths"""
  c = Vector(centre)
  s, f, w = frame_for(Vector(axis), ref)
  frame = {'origin': c, 'side': s, 'front': f, 'axis': w, 'length': 2 * radii[2]}
  top = mb.add_vertex(c + w * radii[2], bone_fn(1.0))
  bottom = mb.add_vertex(c - w * radii[2], bone_fn(0.0))
  ring_idx = []
  for r in range(1, rings):
    phi = -math.pi / 2 + math.pi * r / rings
    idx = []
    for k in range(around):
      ang = 2 * math.pi * k / around
      p = c + w * (radii[2] * math.sin(phi)) + (f * (math.cos(ang) * radii[1]) + s * (math.sin(ang) * radii[0])) * math.cos(phi)
      idx.append(mb.add_vertex(p, bone_fn(r / rings)))
    ring_idx.append(idx)
  for k in range(around):
    k1 = (k + 1) % around
    mb.add_face([bottom, ring_idx[0][k1], ring_idx[0][k]], color_fn, frame)
    for r in range(len(ring_idx) - 1):
      A, B = ring_idx[r], ring_idx[r + 1]
      mb.add_face([A[k], A[k1], B[k1], B[k]], color_fn, frame)
    mb.add_face([ring_idx[-1][k], ring_idx[-1][k1], top], color_fn, frame)
  return frame


def local(c, frame):
  # (angle around the part in degrees, 0 = front, + toward the side axis; distance along the axis; side; front)
  d = c - frame['origin']
  x, y, z = d.dot(frame['side']), d.dot(frame['front']), d.dot(frame['axis'])
  return math.degrees(math.atan2(x, y)), z, x, y


def blend(bone, parent, t, width):
  # Weight of the parent bone near the start of the part (t < width)
  if parent is None or t >= width: return {bone: 1.0}
  k = 0.5 * (1 - t / width)
  return {bone: 1 - k, parent: k}


# BODY
body = MeshBuilder()

def torso_weights(z):
  # Hips below 1.05 m, spine around 1.2 m, chest above 1.33 m, blended in between
  def ramp(z, z0, z1): return max(0.0, min(1.0, (z - z0) / (z1 - z0)))
  up1 = ramp(z, 1.03, 1.15)
  up2 = ramp(z, 1.24, 1.34)
  w = {'hips': 1 - up1, 'spine': up1 * (1 - up2), 'chest': up2}
  return {k: v for k, v in w.items() if v > 1e-3}

def torso_color(c, frame):
  ang = math.degrees(math.atan2(c.x, -c.y))  # 0: front, +90: the dummy's left (+x)
  front = abs(ang) < 70
  z, ax = c.z, abs(c.x)
  if front and ax < 0.02 and z < 1.5: return BLACK                    # Central strap
  if abs(ang) < 100 and 1.405 < z < 1.45: return BLACK                # Band across the chest and the shoulders
  if 1.055 < z < 1.11: return BLACK                                   # Belt
  if front and 0.045 < c.x < 0.14 and 1.335 < z < 1.39: return WHITE  # Label
  if front and 1.17 < z < 1.40 and 0.02 <= ax < 0.155: return RED_MESH
  if abs(abs(ang) - 180) < 10 and 0.9 < z < 1.4: return BLACK         # Strap on the back
  return ORANGE

# Torso: rings (z, half-width, half-depth), one tube from the crotch to the base of the neck
TORSO = [(0.84, 0.125, 0.095), (0.88, 0.165, 0.115), (0.95, 0.172, 0.12), (1.02, 0.163, 0.115), (1.10, 0.153, 0.11),
         (1.18, 0.158, 0.114), (1.26, 0.172, 0.12), (1.34, 0.186, 0.125), (1.40, 0.192, 0.124), (1.45, 0.185, 0.112),
         (1.49, 0.15, 0.09), (1.52, 0.085, 0.066)]
z0, z1 = TORSO[0][0], TORSO[-1][0]
a, bb = Vector((0, 0, z0)), Vector((0, 0, z1))
tframe = tube(body, a, bb, [((z - z0) / (z1 - z0), rx, ry) for z, rx, ry in TORSO], 28,
              lambda t: torso_weights(z0 + t * (z1 - z0)), torso_color, cap=(3, 3), cap_scale=0.5)
# Torso weights by height of each vertex (tube() only knows the fraction of its rings)
# (recomputed below for the torso vertices)
torso_range = (0, len(body.verts))
for i in range(*torso_range):
  body.weights[i] = torso_weights(body.verts[i][2])

# Neck and head
tube(body, (0, 0.005, 1.47), (0, 0.005, 1.62), [(0, 0.058, 0.058), (1, 0.055, 0.055)], 14,
     lambda t: blend('neck', 'chest', t, 0.5), lambda c, fr: HOOD, cap=(2, 2), cap_scale=0.5)

def head_color(c, frame):
  d = c - Vector((0, -0.005, 1.685))
  ang = math.degrees(math.atan2(d.x, -d.y))
  if abs(d.x) < 0.016 and d.z > 0.03 and d.y < 0.06: return SILVER   # Reflective strip over the top
  if abs(ang) < 52 and -0.085 < d.z < 0.065: return FACE              # Face opening of the hood
  return HOOD
ellipsoid(body, (0, -0.005, 1.685), (0, 0, 1), Vector((0, -1, 0)), (0.096, 0.11, 0.125),
          lambda t: {'head': 1.0}, head_color, around=20, rings=12)

for side, sx in (('L', 1), ('R', -1)):
  S = lambda n: n + '.' + side
  # Arms: orange, black cuffs, black gloves
  def arm_color(c, frame):
    return ORANGE
  tube(body, J[S('shoulder')], J[S('elbow')], [(0, 0.064, 0.064), (1, 0.054, 0.054)], 16,
       lambda t: blend(S('upperArm'), 'chest', t, 0.3), arm_color)
  def forearm_color(c, frame):
    ang, d, x, y = local(c, frame)
    return BLACK if d > 0.72 * frame['length'] else ORANGE
  tube(body, J[S('elbow')], J[S('wrist')], [(0, 0.053, 0.053), (0.7, 0.047, 0.047), (0.74, 0.052, 0.052), (1, 0.05, 0.05)], 16,
       lambda t: blend(S('forearm'), S('upperArm'), t, 0.25), forearm_color)
  wrist, tip = Vector(J[S('wrist')]), Vector(J[S('handTip')])
  ellipsoid(body, (wrist + tip) / 2, tip - wrist, Vector((0, -1, 0)), (0.028, 0.048, 0.085),
            lambda t: {S('hand'): 1.0}, lambda c, fr: BLACK, around=12, rings=8)

  # Legs: two black straps on the front, black band at the knee, mesh panel on the lower leg, boots
  def leg_color(c, frame):
    ang = math.degrees(math.atan2(c.x - sx * 0.1, -c.y))
    z = c.z
    if abs(ang - 32) < 9 or abs(ang + 32) < 9:
      if 0.2 < z < 0.88: return BLACK
    if 0.395 < z < 0.44: return BLACK
    if z < 0.2: return BLACK
    if z < 0.395: return LEG_MESH
    return ORANGE
  tube(body, J[S('hip')], J[S('knee')], [(0, 0.088, 0.088), (0.5, 0.078, 0.08), (1, 0.064, 0.066)], 24,
       lambda t: blend(S('thigh'), 'hips', t, 0.3), leg_color, cap=(4, 3))
  tube(body, J[S('knee')], J[S('ankle')], [(0, 0.063, 0.065), (0.35, 0.062, 0.066), (0.7, 0.055, 0.058), (1, 0.05, 0.05)], 24,
       lambda t: blend(S('shin'), S('thigh'), t, 0.2), leg_color, cap=(3, 3))
  # Boot: sole and toe
  ankle, toe = Vector(J[S('ankle')]), Vector(J[S('toe')])
  ellipsoid(body, Vector((sx * 0.11, -0.045, 0.055)), Vector((0, -1, 0)), Vector((0, 0, 1)), (0.05, 0.06, 0.135),
            lambda t: {S('foot'): 1.0}, lambda c, fr: BLACK, around=14, rings=10)


# LIFE JACKET: two inflated lobes on the chest and a collar behind the neck (same skeleton)
jacket = MeshBuilder()
def jacket_color(c, frame):
  ang, d, x, y = local(c, frame)
  return SILVER if abs(d - 0.5 * frame['length']) < 0.012 and y < 0 else JACKET
for sx in (1, -1):
  ellipsoid(jacket, (sx * 0.085, -0.125, 1.33), (0, 0, 1), Vector((0, -1, 0)), (0.075, 0.06, 0.14),
            lambda t: {'chest': 1.0}, lambda c, fr: SILVER if abs(c.z - 1.30) < 0.012 and c.y < -0.15 else JACKET,
            around=16, rings=10)
# Collar: tube along an arc around the neck, from one lobe, behind the neck, to the other
arc = []
for i in range(13):
  th = -math.radians(150) + math.radians(300) * i / 12  # 0: behind the neck
  arc.append(Vector((0.115 * math.sin(th), 0.10 * math.cos(th) + 0.005, 1.49 - 0.06 * (abs(th) / math.radians(150)) ** 2)))
prev_ring = None
rcol = 0.042
around = 12
collar_frame = None
for i, p in enumerate(arc):
  tdir = (arc[min(i + 1, len(arc) - 1)] - arc[max(i - 1, 0)]).normalized()
  s, f, w = frame_for(tdir, Vector((0, 0, 1)))
  ring = [jacket.add_vertex(p + f * (math.cos(2 * math.pi * k / around) * rcol) + s * (math.sin(2 * math.pi * k / around) * rcol),
                            {'chest': 0.6, 'neck': 0.4}) for k in range(around)]
  if prev_ring:
    for k in range(around):
      k1 = (k + 1) % around
      jacket.add_face([prev_ring[k], prev_ring[k1], ring[k1], ring[k]], lambda c, fr: JACKET, None)
  else:
    first_ring = ring
  prev_ring = ring
# Close the ends of the collar (inside the lobes)
for ring in (first_ring, prev_ring):
  c = jacket.add_vertex(sum((Vector(jacket.verts[i]) for i in ring), Vector()) / len(ring), {'chest': 1.0})
  for k in range(around):
    jacket.add_face([ring[k], ring[(k + 1) % around], c] if ring is prev_ring else [ring[(k + 1) % around], ring[k], c],
                    lambda c_, fr: JACKET, None)


# BLENDER SCENE
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene

arm_data = bpy.data.armatures.new('DummyRig')
arm = bpy.data.objects.new('DummyRig', arm_data)
scene.collection.objects.link(arm)
bpy.context.view_layer.objects.active = arm
arm.select_set(True)
bpy.ops.object.mode_set(mode='EDIT')
eb = {}
for name, h, t, parent in BONES:
  b = arm_data.edit_bones.new(name)
  b.head, b.tail = Vector(h), Vector(t)
  b.roll = 0
  if parent:
    b.parent = eb[parent]
    b.use_connect = (Vector(eb[parent].tail) - Vector(h)).length < 1e-6
  eb[name] = b
bpy.ops.object.mode_set(mode='OBJECT')


def material(name, roughness):
  m = bpy.data.materials.new(name)
  m.use_nodes = True
  nt = m.node_tree
  bsdf = nt.nodes.get('Principled BSDF')
  bsdf.inputs['Roughness'].default_value = roughness
  bsdf.inputs['Metallic'].default_value = 0.0
  col = nt.nodes.new('ShaderNodeVertexColor')
  col.layer_name = 'Col'
  nt.links.new(col.outputs['Color'], bsdf.inputs['Base Color'])
  return m


def make_object(name, mb, mat):
  me = bpy.data.meshes.new(name)
  me.from_pydata(mb.verts, [], mb.faces)
  me.update()
  ob = bpy.data.objects.new(name, me)
  scene.collection.objects.link(ob)
  # Face colours (face corners)
  attr = me.color_attributes.new('Col', 'BYTE_COLOR', 'CORNER')
  for poly, c in zip(me.polygons, mb.colors):
    for li in poly.loop_indices:
      attr.data[li].color = (c[0], c[1], c[2], 1.0)
  me.color_attributes.active_color = attr
  me.color_attributes.render_color_index = 0
  for poly in me.polygons: poly.use_smooth = True
  # Skin weights
  groups = {}
  for vi, w in enumerate(mb.weights):
    for bone, value in w.items():
      if bone not in groups: groups[bone] = ob.vertex_groups.new(name=bone)
      groups[bone].add([vi], value, 'REPLACE')
  ob.data.materials.append(mat)
  ob.parent = arm
  mod = ob.modifiers.new('Armature', 'ARMATURE')
  mod.object = arm
  return ob


body_ob = make_object('DummyBody', body, material('Coverall', 0.85))
jacket_ob = make_object('LifeJacket', jacket, material('LifeJacket', 0.55))
print('BODY faces', len(body.faces), 'verts', len(body.verts), 'JACKET faces', len(jacket.faces))

bpy.ops.wm.save_as_mainfile(filepath=OUT_BLEND)
bpy.ops.export_scene.gltf(filepath=OUT_GLB, export_format='GLB', export_skins=True, export_animations=False,
                          export_yup=True, export_apply=False, export_vertex_color='ACTIVE', export_normals=True,
                          export_texcoords=False, export_def_bones=True)
print('EXPORTED', OUT_GLB, os.path.getsize(OUT_GLB))
