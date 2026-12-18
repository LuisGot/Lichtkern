"""Import the portable scene and restore Blender-specific controls."""

import json
import math
import struct

import bpy
from edits import rgba
from layers import composite
from model import restore


def load(source, fps, frames, size, settings, recipes):
    width, height = size
    # This process is private to one session. Retain the already initialized
    # importers and replace just the startup scene.
    old = list(bpy.data.scenes)
    scene = bpy.data.scenes.new("Scene")
    for window in bpy.context.window_manager.windows:
        window.scene = scene
    bpy.data.batch_remove(ids=old)
    bpy.data.orphans_purge(do_recursive=True)
    scene.name = "Scene"
    rate = float(fps)
    scene.render.fps = max(1, round(rate))
    scene.render.resolution_x = int(width)
    scene.render.resolution_y = int(height)
    scene.render.resolution_percentage = 100
    bpy.ops.import_scene.gltf(filepath=source, export_import_convert_lighting_mode="COMPAT")
    scene.camera = next((o for o in scene.objects if o.type == "CAMERA"), None)

    # Blender 4.3 stores curves directly on the action. Newer imports use slots.
    def curves(action, track=None):
        if not hasattr(action, "layers"):
            return action.fcurves
        if track is not None:
            return action.layers[0].strips[0].channelbag(track.action_slot).fcurves
        return (
            curve
            for layer in action.layers
            for strip in layer.strips
            for bag in strip.channelbags
            for curve in bag.fcurves
        )

    # Animated point lights and orthographic cameras can disagree with their
    # static equivalents. Restore their physical units from the GLB samples.
    extent = "xmag" if int(width) >= int(height) else "ymag"
    with open(source, "rb") as file:
        file.seek(12)
        length, _ = struct.unpack("<II", file.read(8))
        doc = json.loads(file.read(length))
        base = file.tell() + 8
        for animation in doc.get("animations", []):
            for channel in animation["channels"]:
                extensions = channel["target"].get("extensions", {})
                path = extensions.get("KHR_animation_pointer", {}).get("pointer", "")
                if path.endswith("/intensity"):
                    index = int(path.split("/")[-2])
                    name = doc["extensions"]["KHR_lights_punctual"]["lights"][index]["name"]
                    track = bpy.data.lights[name].animation_data
                    prop, scale = "energy", 4 * math.pi
                elif path == "/cameras/0/orthographic/" + extent:
                    track = bpy.data.cameras[doc["cameras"][0]["name"]].animation_data
                    prop, scale = "ortho_scale", 2
                else:
                    continue
                if not track or not track.action:
                    raise RuntimeError(
                        f"Cannot import {prop} animation. Check the Blender glTF importer's animation support."
                    )
                sampler = animation["samplers"][channel["sampler"]]
                samples = doc["accessors"][sampler["output"]]
                view = doc["bufferViews"][samples["bufferView"]]
                file.seek(base + view["byteOffset"])
                values = struct.iter_unpack("<f", file.read(view["byteLength"]))
                curve = next(c for c in curves(track.action, track) if c.data_path == prop)
                for key, (value,) in zip(curve.keyframe_points, values, strict=True):
                    key.co_ui.y = value * scale
                curve.update()

    # glTF import uses the integer FPS field. Retain the source frame numbers
    # and set the playback rate separately for fractional clocks.
    scene.render.fps_base = scene.render.fps / rate
    if rate != scene.render.fps:
        for action in bpy.data.actions:
            for curve in curves(action):
                for key in curve.keyframe_points:
                    key.co_ui.x *= rate / scene.render.fps
                curve.update()

    # The entrance pupil is a physical diameter. Keep it independent of the
    # sensor size and re-evaluate the f-number when the focal length changes.
    if scene.camera:
        lens = doc["cameras"][0].get("extras", {}).get("lichtkern")
        if lens:
            camera = scene.camera.data
            dof = camera.dof
            track = camera.animation_data
            zoom = None
            if track and track.action:
                zoom = next((c for c in curves(track.action, track) if c.data_path == "lens"), None)

            def set_optic(prop, values):
                samples = values if isinstance(values, list) else [values]
                for i, value in enumerate(samples):
                    setattr(dof, prop, value)
                    if len(samples) > 1:
                        camera.keyframe_insert(data_path="dof." + prop, frame=i)

            set_optic("focus_distance", lens["focus"])
            diameter = lens["aperture"]
            variable = isinstance(diameter, list)
            if variable or zoom:
                stops, enabled = [], []
                for i in range(int(frames) + 1):
                    size = diameter[i] if variable else diameter
                    length = zoom.evaluate(i) if zoom else camera.lens
                    enabled.append(size > 0)
                    stops.append(length / (1000 * size) if size else 128)
                set_optic("use_dof", enabled if any(enabled) and not all(enabled) else enabled[0])
                set_optic("aperture_fstop", stops)
            elif diameter:
                dof.use_dof = True
                dof.aperture_fstop = camera.lens / (1000 * diameter)

    scene.frame_start = 0
    scene.frame_end = int(frames) - 1
    scene.frame_set(0)
    objects = {o["lichtkernPath"]: o for o in scene.objects if "lichtkernPath" in o}
    for path, recipe in recipes.items():
        if path in objects:
            restore(objects[path], recipe, settings["meters"])
    studio(scene, objects, settings)
    if settings.get("shutter"):
        scene.render.use_motion_blur = True
        scene.render.motion_blur_shutter = settings["shutter"]
    if settings.get("bloom") or settings.get("fog"):
        composite(scene, settings)
    return scene, objects


def studio(scene, objects, settings):
    world = bpy.data.worlds.new("Studio")
    scene.world = world
    world.use_nodes = True
    nodes, links = world.node_tree.nodes, world.node_tree.links
    fill = nodes.get("Background")
    fill.inputs["Strength"].default_value = settings["ambient"] * 0.45
    gradient = nodes.new("ShaderNodeTexGradient")
    gradient.gradient_type = "SPHERICAL"
    mapping = nodes.new("ShaderNodeMapping")
    mapping.inputs["Location"].default_value = (-0.5, 0.15, -0.7)
    links.new(nodes.new("ShaderNodeTexCoord").outputs["Normal"], mapping.inputs[0])
    links.new(mapping.outputs[0], gradient.inputs[0])
    ramp = nodes.new("ShaderNodeValToRGB")
    ramp.color_ramp.elements[0].color = (0.32, 0.36, 0.44, 1)
    ramp.color_ramp.elements[1].position = 0.55
    ramp.color_ramp.elements[1].color = (7, 6.7, 6, 1)
    links.new(gradient.outputs[0], ramp.inputs[0])
    links.new(ramp.outputs[0], fill.inputs[0])
    bg = settings.get("background", "#222630")
    scene.render.film_transparent = bg == "transparent"
    backdrop = nodes.new("ShaderNodeBackground")
    if bg == "sky":
        sky = nodes.new("ShaderNodeTexSky")
        if bpy.app.version < (5, 0, 0):
            sky.sky_type = "NISHITA"
        sky.sun_disc = False
        sky.sun_elevation = math.radians(22)
        backdrop.inputs["Strength"].default_value = 0.18
        links.new(sky.outputs[0], backdrop.inputs["Color"])
    else:
        backdrop.inputs["Color"].default_value = rgba("#222630" if bg == "transparent" else bg)
    mix = nodes.new("ShaderNodeMixShader")
    links.new(nodes.new("ShaderNodeLightPath").outputs["Is Camera Ray"], mix.inputs[0])
    links.new(fill.outputs[0], mix.inputs[1])
    links.new(backdrop.outputs[0], mix.inputs[2])
    links.new(mix.outputs[0], nodes.get("World Output").inputs["Surface"])
    scene.view_settings.exposure = settings["exposure"]
    if contrast := settings.get("contrast"):
        scene.view_settings.view_transform = "AgX"
        scene.view_settings.look = f"AgX - {contrast.title()} Contrast"
    sun = bpy.data.lights.get("Sun")
    if sun and settings.get("angle") is not None:
        sun.angle = math.radians(settings["angle"])
    for i, source_light in enumerate(settings["lights"], start=1):
        light = bpy.data.lights.get(f"Light {i}")
        if light:
            # Keep the direction and animation imported with the portable spot.
            if area := source_light.get("area"):
                light.type = "AREA"
                light = bpy.data.lights[light.name]
                light.shape = "RECTANGLE"
                light.size, light.size_y = (side * settings["meters"] for side in area)
            else:
                light.shadow_soft_size = source_light["radius"] * settings["meters"]
            light.use_shadow = source_light["shadow"]
    for path, obj in objects.items():
        if settings["parts"].get(path, {}).get("castShadow") is False:
            obj.visible_shadow = False
    mirror = settings.get("reflection")
    if mirror and mirror.get("strength", 1) <= 0:
        mirror = None
    if "studio" in settings or mirror:
        surfaces(scene, objects, settings, mirror)


def surfaces(scene, objects, settings, mirror):
    """Size the lighting aids to the visible subject, in Blender's Z-up space."""
    from mathutils import Vector

    corners = [
        obj.matrix_world @ Vector(vertex)
        for obj in objects.values()
        if obj.type == "MESH"
        for vertex in obj.bound_box
    ]
    if not corners:
        return
    lo = Vector(map(min, zip(*corners)))
    hi = Vector(map(max, zip(*corners)))
    center = (lo + hi) / 2
    radius = max(0.0001, (hi - lo).length)
    if mirror:
        scene.eevee.use_raytracing = True
        probe = bpy.data.lightprobes.new("Reflection", "PLANE")
        plane = bpy.data.objects.new("Reflection", probe)
        plane.location = (center.x, center.y, mirror["y"] * settings["meters"])
        plane.scale = (max(0.001, hi.x - lo.x) * 0.55, max(0.001, hi.y - lo.y) * 0.55, 1)
        probe.influence_distance = max(0.0001, radius * 0.0005)
        probe.clip_start = min(0.001, probe.influence_distance * 0.1)
        plane["lichtkernBackdrop"] = True
        scene.collection.objects.link(plane)

    if "studio" not in settings:
        return
    # Sweep a seamless cyclorama behind the subject, facing the lens.
    level = settings["studio"].get("y")
    height = level * settings["meters"] if level is not None else lo.z
    camera = scene.camera.matrix_world.translation - center
    sweep = [(12, 0), (-1, 0)]
    for i in range(1, 33):
        a = i * math.pi / 64
        sweep.append((-1 - math.sin(a), 1 - math.cos(a)))
    sweep.append((-2, 8))
    mesh = bpy.data.meshes.new("Cyclorama")
    vertices = [(x * radius, -d * radius, z * radius) for d, z in sweep for x in (-12, 12)]
    mesh.from_pydata(
        vertices, [], [(i, i + 1, i + 3, i + 2) for i in range(0, len(vertices) - 2, 2)]
    )
    for face in mesh.polygons:
        face.use_smooth = True
    obj = bpy.data.objects.new("Studio Floor", mesh)
    obj.location = (center.x, center.y, height)
    obj.rotation_euler.z = math.atan2(camera.x, -camera.y)
    scene.collection.objects.link(obj)
    mat = bpy.data.materials.new("Backdrop")
    mat.diffuse_color = rgba(settings["background"])
    mat.roughness = 0.83
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes.get("Principled BSDF")
    bsdf.inputs["Base Color"].default_value = mat.diffuse_color
    bsdf.inputs["Roughness"].default_value = 0.83
    mesh.materials.append(mat)
    obj["lichtkernBackdrop"] = True


def export_glb(scene, target):
    # Leave lighting aids out of the model.
    backdrop = [obj for obj in scene.objects if obj.get("lichtkernBackdrop") and not obj.hide_get()]
    try:
        for obj in backdrop:
            obj.hide_set(True)
        bpy.ops.export_scene.gltf(
            filepath=target,
            export_format="GLB",
            export_apply=True,
            export_cameras=True,
            export_lights=True,
            export_frame_range=True,
            use_visible=True,
            export_import_convert_lighting_mode="COMPAT",
        )
    finally:
        for obj in backdrop:
            obj.hide_set(False)
