"""Run with bpy or blender -b --python-exit-code 1 -P test/blender.py -- fader.glb."""

import math
import sys
import tempfile
from pathlib import Path

import bpy
import bmesh

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.fps = 60
bpy.ops.import_scene.gltf(filepath=str(Path(sys.argv[-1]).resolve()))
assert set(scene.objects.keys()) == {"Body", "Rail", "Knob"}
for obj in scene.objects:
    mesh = bmesh.new()
    mesh.from_mesh(obj.data)
    assert all(edge.is_manifold for edge in mesh.edges), obj.name
    mesh.free()

knob = scene.objects["Knob"]
for dimension, expected in zip(knob.dimensions, (.025, .008, .014)):
    assert abs(dimension - expected) < 1e-6
for frame, z in [(0, -.029), (42, 0), (60, .029)]:
    scene.frame_set(frame)
    assert abs(knob.location.z - z) < 1e-6

vertex = knob.data.vertices[0]
vertex.co.x += .001
original = vertex.co.copy()
with tempfile.TemporaryDirectory() as work:
    dest = str(Path(work, "edit.blend"))
    bpy.ops.wm.save_as_mainfile(filepath=dest)
    bpy.ops.wm.open_mainfile(filepath=dest)
    edit = bpy.context.scene
    assert (edit.objects["Knob"].data.vertices[0].co - original).length < 1e-7
    edit.frame_start, edit.frame_end = 0, 120
    glb = str(Path(work, "edit.glb"))
    bpy.ops.export_scene.gltf(filepath=glb, export_frame_range=True)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    imported = bpy.context.scene
    imported.render.fps = 60
    bpy.ops.import_scene.gltf(filepath=glb)
    assert set(imported.objects.keys()) == {"Body", "Rail", "Knob"}
    knob = imported.objects["Knob"]
    assert any((v.co - original).length < 1e-6 for v in knob.data.vertices)
    for frame, z in [(0, -.029), (42, 0), (60, .029)]:
        imported.frame_set(frame)
        assert math.isclose(knob.location.z, z, abs_tol=1e-6)
print("Blender", bpy.app.version_string, "passed")
