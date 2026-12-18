"""Validate a whole edit, then collect only the changed surfaces for the player."""

import math
import re

import bpy
from mathutils import Euler, Vector
from model import (
    BASIS,
    clear_step,
    count,
    evaluated,
    modifier,
    number,
    repetition,
    restore,
)

PAINT = {"color": "Base Color", "metallic": "Metallic", "roughness": "Roughness"}
POSE = ("x", "y", "z", "rx", "ry", "rz", "scale")
MODIFIERS = ("bevel", "thickness", "twist", "subdivision", "array")


def rgba(code):
    if not isinstance(code, str) or not re.fullmatch(r"#?(?:[a-fA-F0-9]{3}){1,2}", code):
        raise ValueError("Use #RGB or #RRGGBB for a Blender color")
    code = code.removeprefix("#")
    if len(code) == 3:
        code = "".join(c * 2 for c in code)

    def linear(channel):
        v = channel / 255
        return v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4

    return (*map(linear, bytes.fromhex(code)), 1.0)


def validate(obj, key, value, tool):
    if key in PAINT and not tool:
        mat = obj.active_material
        shader = mat and mat.node_tree and mat.node_tree.nodes.get("Principled BSDF")
        if not shader or shader.inputs[PAINT[key]].is_linked:
            raise ValueError(f"Use a constant PBR {key} for {obj.name}")
        if key == "color":
            rgba(value)
        elif not 0 <= number(value, key) <= 1:
            raise ValueError(f"Use 0..1 for {key}")
    elif key in POSE:
        number(value, key)
        if key == "scale" and value <= 0:
            raise ValueError("Use a positive scale")
    elif key in MODIFIERS:
        if obj.data.shape_keys:
            raise ValueError(f"Cannot change topology on a morphing mesh ({obj.name})")
        if key == "array":
            if value is not None:
                repetition(value, 1)
        elif key == "subdivision":
            count(value, 0, 4, key)
        elif number(value, key) < 0 and key == "bevel":
            raise ValueError("Use a nonnegative bevel")
    else:
        raise ValueError(f"Unknown edit {key}")


def moves(obj, changes, scale):
    position = BASIS.transposed() @ obj.location / scale
    rotation = (
        BASIS.transposed() @ obj.matrix_basis.to_quaternion().to_matrix() @ BASIS
    ).to_euler()
    if any(key in changes for key in "xyz"):
        position = Vector([changes.get(k, position[i]) for i, k in enumerate("xyz")])
        obj.location = BASIS @ position * scale
    if any("r" + k in changes for k in "xyz"):
        rotation = Euler(
            [
                math.radians(changes["r" + k]) if "r" + k in changes else rotation[i]
                for i, k in enumerate("xyz")
            ]
        )
        result = BASIS @ rotation.to_matrix() @ BASIS.transposed()
        if obj.rotation_mode == "QUATERNION":
            obj.rotation_quaternion = result.to_quaternion()
        else:
            obj.rotation_euler = result.to_euler()
    if "scale" in changes:
        obj.scale = (changes["scale"],) * 3


def apply(obj, patch, scale):
    if not patch.keys().isdisjoint(POSE):
        moves(obj, patch, scale)
    for key, value in patch.items():
        if key in PAINT:
            slot = obj.material_slots[0]
            if slot.link == "DATA" or slot.material.users > 1:
                local = slot.material.copy()
                slot.link, slot.material = "OBJECT", local
            shader = slot.material.node_tree.nodes["Principled BSDF"]
            shader.inputs[PAINT[key]].default_value = rgba(value) if key == "color" else value
        elif key in MODIFIERS:
            modifier(obj, key, value, scale)


class Edits:
    def __init__(self, objects, scale):
        self.objects = objects
        self.scale = scale
        self.parts = {}
        self.geometry = set()

    def remodel(self, solids):
        """Replace only the changed modifier stacks in the private preview scene."""
        for path, recipe in solids.items():
            obj = self.objects[path]
            cutters = [m.object for m in obj.modifiers if m.type == "BOOLEAN" and m.object]
            clear_step(obj)
            obj.modifiers.clear()
            for cutter in cutters:
                clear_step(cutter)
                data = cutter.data
                bpy.data.objects.remove(cutter, do_unlink=True)
                if not data.users:
                    bpy.data.meshes.remove(data)
            restore(obj, recipe, self.scale)
            self.geometry.add(path)
        return self.sync()["geometry"]

    def edit(self, parts, update=True):
        actions = []
        for path, patch in parts.items():
            obj = self.objects.get(path)
            if not obj or obj.type != "MESH":
                raise ValueError("Unknown Blender mesh " + path)
            for key, value in patch.items():
                if key != "tools":
                    validate(obj, key, value, False)
                    continue
                tools = {
                    m.object.get("lichtkernTool"): m.object
                    for m in obj.modifiers
                    if m.type == "BOOLEAN" and m.object
                }
                for name, changes in value.items():
                    if name not in tools:
                        raise ValueError(f"Unknown tool {path}/{name}")
                    for field, new in changes.items():
                        validate(tools[name], field, new, True)
                    actions.append((tools[name], changes))
            actions.append((obj, patch))

        for obj, patch in actions:
            apply(obj, patch, self.scale)
        for path, patch in parts.items():
            surface = {k: v for k, v in patch.items() if k in POSE or k in PAINT}
            if surface:
                self.parts.setdefault(path, {}).update(surface)
            if len(surface) != len(patch):
                self.geometry.add(path)
        if update:
            bpy.context.view_layer.update()

    def sync(self):
        changed = {}
        if self.geometry:
            graph = bpy.context.evaluated_depsgraph_get()
            changed = {
                path: evaluated(self.objects[path], self.scale, graph)
                for path in sorted(self.geometry)
            }
        parts, self.parts = self.parts, {}
        self.geometry.clear()
        return {"parts": parts, "geometry": changed}
