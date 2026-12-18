"""Blender solids use local Y-up coordinates in the author's units."""

import base64
import math
from contextlib import contextmanager

import bmesh
import bpy
import numpy as np
from mathutils import Euler, Matrix, Vector

BASIS = Matrix(((1, 0, 0), (0, 0, -1), (0, 1, 0)))
OPS = {"cut": "DIFFERENCE", "union": "UNION", "intersect": "INTERSECT"}


def number(x, name):
    if type(x) not in (int, float) or not math.isfinite(x):
        raise ValueError(f"{name} must be a finite number")
    return x


def positive(x, name):
    if number(x, name) <= 0:
        raise ValueError(f"{name} must be positive")
    return x


def count(n, lo, hi, name):
    if type(n) is not int or not lo <= n <= hi:
        raise ValueError(f"Use {lo}..{hi} for {name}")
    return n


def vector(values, name):
    if len(values) != 3:
        raise ValueError(f"{name} needs three coordinates")
    return Vector([number(x, name) for x in values])


def extrude(name, shape, scale):
    depth = positive(shape["depth"], "extrusion depth") * scale
    points = np.asarray(shape["points"], dtype=np.float64)
    if points.ndim != 2 or points.shape[1] != 2 or not np.isfinite(points).all():
        raise ValueError("An outline needs finite XY pairs")
    if len(points) and np.array_equal(points[0], points[-1]):
        points = points[:-1]
    n = len(points)
    if n < 3 or len(np.unique(points, axis=0)) < n:
        raise ValueError("Use at least three distinct points and no repeated corners")
    x, y = points.T
    area = x @ np.roll(y, -1) - y @ np.roll(x, -1)
    if not area:
        raise ValueError("The outline has no area")
    if area < 0:
        points = points[::-1]
    vertices = [(x * scale, z, y * scale) for z in (depth / 2, -depth / 2) for x, y in points]
    faces = [list(reversed(range(n))), list(range(n, 2 * n))]
    for i in range(n):
        j = (i + 1) % n
        faces.append([i, j, j + n, i + n])
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(vertices, [], faces)
    if shape["smooth"]:
        for face in mesh.polygons[2:]:
            face.use_smooth = True
    # Front and back share a planar map. Wrap the wall once around the perimeter.
    uv = (points - points.min(axis=0)) / np.ptp(points, axis=0)
    lengths = np.linalg.norm(np.roll(points, -1, axis=0) - points, axis=1)
    u = np.insert(lengths.cumsum(), 0, 0) / lengths.sum()
    sides = [(v, h) for a, b in zip(u, u[1:]) for v, h in ((a, 0), (b, 0), (b, 1), (a, 1))]
    coords = np.vstack((uv[::-1], uv, sides)).astype(np.float32)
    mesh.uv_layers.new().data.foreach_set("uv", coords.ravel())
    return mesh


def primitive(name, shape, scale):
    kind = shape["kind"]
    if kind == "polygon":
        return extrude(name, shape, scale)
    if kind == "box":
        size = vector(shape["size"], "size")
        positive(min(size), "size")
        x, y, z = scale * size
    else:
        segments = count(shape["segments"], 3, 4096, "segments")
        radius = positive(shape["radius"], "radius") * scale
    if kind == "torus":
        tube = positive(shape["tube"], "tube") * scale
        bpy.ops.mesh.primitive_torus_add(
            major_radius=radius, minor_radius=tube, major_segments=segments, minor_segments=24
        )
        obj = bpy.context.active_object
        mesh = obj.data
        mesh.name = name
        bpy.data.objects.remove(obj, do_unlink=True)
    else:
        bm = bmesh.new()
        try:
            if kind == "box":
                bmesh.ops.create_cube(
                    bm, size=1, matrix=Matrix.Diagonal((x, z, y, 1)), calc_uvs=True
                )
            elif kind == "cylinder":
                height = positive(shape["height"], "height") * scale
                bmesh.ops.create_cone(
                    bm,
                    cap_ends=True,
                    segments=segments,
                    radius1=radius,
                    radius2=radius,
                    depth=height,
                    calc_uvs=True,
                )
            elif kind == "sphere":
                bmesh.ops.create_uvsphere(
                    bm,
                    u_segments=segments,
                    v_segments=max(3, segments // 2),
                    radius=radius,
                    calc_uvs=True,
                )
            else:
                raise ValueError(f"Unknown solid {kind}")
            mesh = bpy.data.meshes.new(name)
            bm.to_mesh(mesh)
        finally:
            bm.free()
    if kind != "box":
        for face in mesh.polygons:
            face.use_smooth = kind != "cylinder" or abs(face.normal.z) < 0.99
    return mesh


def repetition(value, scale):
    copies = count(value["count"], 1, 10000, "array count")
    if set(value) == {"count", "offset"}:
        return copies, BASIS @ vector(value["offset"], "offset") * scale, None
    if set(value) != {"count", "rotate", "pivot"}:
        raise ValueError("An array needs an offset or both rotate and pivot")
    pivot = BASIS @ vector(value["pivot"], "pivot") * scale
    angles = vector(value["rotate"], "rotate")
    rotation = BASIS @ Euler([math.radians(a) for a in angles]).to_matrix() @ BASIS.transposed()
    step = rotation.to_4x4()
    step.translation = pivot - rotation @ pivot
    return copies, None, step


def clear_step(obj):
    mod = obj.modifiers.get("array")
    if mod and mod.offset_object and mod.offset_object.parent == obj:
        bpy.data.objects.remove(mod.offset_object, do_unlink=True)


def modifier(obj, key, value, scale):
    types = {
        "bevel": "BEVEL",
        "thickness": "SOLIDIFY",
        "twist": "SIMPLE_DEFORM",
        "subdivision": "SUBSURF",
        "array": "ARRAY",
    }
    mod = obj.modifiers.get(key)
    if key == "bevel" and (normals := obj.modifiers.get("Face normals")):
        mod.width = value * scale
        normals.show_render = normals.show_viewport = bool(value)
        for face in obj.data.polygons:
            face.use_smooth = bool(value)
        return
    if not value:
        if key == "array":
            clear_step(obj)
        if mod:
            obj.modifiers.remove(mod)
        return
    mod = mod or obj.modifiers.new(key, types[key])
    if key == "bevel":
        mod.width = positive(value, key) * scale
        mod.segments = 4
        mod.harden_normals = True
    elif key == "subdivision":
        mod.levels = mod.render_levels = count(value, 0, 4, key)
    elif key == "thickness":
        mod.thickness = number(value, key) * scale
    elif key == "twist":
        mod.deform_method = "TWIST"
        mod.deform_axis = "Z"
        mod.angle = math.radians(number(value, key))
    elif key == "array":
        mod.count, offset, step = repetition(value, scale)
        mod.use_relative_offset = False
        mod.use_constant_offset = offset is not None
        mod.use_object_offset = step is not None
        if offset is not None:
            clear_step(obj)
            mod.constant_offset_displace = offset
        else:
            guide = mod.offset_object
            if not guide:
                guide = bpy.data.objects.new(obj.name + " · Step", None)
                bpy.context.scene.collection.objects.link(guide)
                guide.parent = obj
                guide.hide_render = True
                guide.hide_set(True)
                mod.offset_object = guide
            guide.matrix_basis = step


def finish(obj, recipe, scale):
    for key in ("bevel", "shell", "subdivision", "twist", "array"):
        if key in recipe:
            modifier(obj, "thickness" if key == "shell" else key, recipe[key], scale)


def build(obj, recipe, scale):
    base = recipe["base"]
    if base["kind"] == "box" and recipe.get("bevel", 0) * 2 > min(base["size"]):
        raise ValueError("Bevel must fit inside the box")
    # The cutter follows its parent through animation, but never appears in a render.
    for i, tool in enumerate(recipe["tools"]):
        name = tool.get("name", f"{obj.name} {tool['operation']} {i + 1}")
        mesh = primitive(name, tool["shape"], scale)
        operand = bpy.data.objects.new(name, mesh)
        bpy.context.scene.collection.objects.link(operand)
        operand.parent = obj
        operand["lichtkernTool"] = name
        operand.location = BASIS @ vector([tool.get(k, 0) for k in "xyz"], "position") * scale
        rotation = Euler([math.radians(number(tool.get("r" + k, 0), "rotation")) for k in "xyz"])
        operand.rotation_euler = (BASIS @ rotation.to_matrix() @ BASIS.transposed()).to_euler()
        finish(operand, tool, scale)
        operand.display_type = "WIRE"
        operand.hide_render = True
        operand.hide_set(True)
        boolean = obj.modifiers.new("Boolean · " + name, "BOOLEAN")
        boolean.operation = OPS[tool["operation"]]
        boolean.solver = "EXACT"
        boolean.object = operand
    finish(obj, recipe, scale)
    if base["kind"] == "box" and recipe.get("bevel") and len(obj.modifiers) == 1:
        # Keep the six faces flat without cutting normal seams through a rounded shell.
        for face in obj.data.polygons:
            face.use_smooth = True
        edge = obj.modifiers["bevel"]
        edge.segments = 8
        edge.harden_normals = False
        edge.face_strength_mode = "FSTR_AFFECTED"
        obj.modifiers.new("Face normals", "WEIGHTED_NORMAL").use_face_influence = True


def restore(obj, recipe, scale):
    """Replace the transport mesh with its unbaked authoring stack."""
    mat = obj.active_material
    previous = obj.data
    obj.data = primitive(obj.name, recipe["base"], scale)
    if mat:
        obj.data.materials.append(mat)
    if not previous.users:
        bpy.data.meshes.remove(previous)
    build(obj, recipe, scale)


def buffer(values):
    return base64.b64encode(np.ascontiguousarray(values)).decode("ascii")


def attribute(collection, prop, width, dtype=np.float32):
    data = np.empty((len(collection), width), dtype=dtype)
    collection.foreach_get(prop, data.ravel())
    return data


def evaluated(obj, scale, graph):
    """Split corners at UV and normal seams, in glTF coordinates."""
    mesh = obj.evaluated_get(graph).data
    mesh.calc_loop_triangles()
    if not mesh.loop_triangles:
        raise ValueError("Solid has no faces after modifiers")
    vertex = attribute(mesh.loops, "vertex_index", 1, np.int32).ravel()
    positions = attribute(mesh.vertices, "co", 3)[vertex][:, [0, 2, 1]]
    positions[:, 2] *= -1
    positions /= scale
    normals = attribute(mesh.corner_normals, "vector", 3)[:, [0, 2, 1]]
    normals[:, 2] *= -1
    layer = mesh.uv_layers.active
    uv = attribute(layer.data, "uv", 2) if layer else np.zeros((len(vertex), 2), dtype=np.float32)
    uv[:, 1] = 1 - uv[:, 1]
    loops = attribute(mesh.loop_triangles, "loops", 3, np.int32)
    # Share vertices with exactly matching attributes without disturbing triangle order.
    keys = np.column_stack((positions, normals, uv))
    _, unique, inverse = np.unique(keys.view("V32").ravel(), return_index=True, return_inverse=True)
    triangles = inverse[loops].astype(np.uint32)
    return {
        "kind": "mesh",
        "positions": buffer(positions[unique]),
        "indices": buffer(triangles),
        "normals": buffer(normals[unique]),
        "uv": buffer(uv[unique]),
    }


@contextmanager
def temporary_objects():
    objects, meshes = set(bpy.data.objects), set(bpy.data.meshes)
    try:
        yield
    finally:
        for obj in set(bpy.data.objects) - objects:
            bpy.data.objects.remove(obj, do_unlink=True)
        for mesh in set(bpy.data.meshes) - meshes:
            bpy.data.meshes.remove(mesh)


def solve(jobs):
    """Batch independent modeling jobs into a single dependency graph update."""
    with temporary_objects():
        parts = []
        for job in jobs:
            try:
                shape = job["solid"]
                mesh = primitive("Solid", shape["base"], job["scale"])
                obj = bpy.data.objects.new("Solid", mesh)
                bpy.context.scene.collection.objects.link(obj)
                build(obj, shape, job["scale"])
                parts.append(obj)
            except Exception as error:
                raise ValueError(f"{job['label']}: {error}") from error
        graph = bpy.context.evaluated_depsgraph_get()
        results = []
        for job, part in zip(jobs, parts, strict=True):
            try:
                mesh = evaluated(part, job["scale"], graph)
                # Outlines carry a deliberate face and perimeter layout. Blender's
                # primitive UVs only need to travel when a texture uses them.
                mesh["generatedUv"] = job["solid"]["base"]["kind"] != "polygon"
                results.append(mesh)
            except Exception as error:
                raise ValueError(f"{job['label']}: {error}") from error
        return results
