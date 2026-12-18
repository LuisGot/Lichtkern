"""Configure an output and render temporary camera or texture overrides."""

import sys
import time
from contextlib import contextmanager

import bpy


def configure(scene, renderer, samples, size, movie):
    r = scene.render
    cycles = renderer == "cycles"
    r.engine = (
        "CYCLES"
        if cycles
        else ("BLENDER_EEVEE" if bpy.app.version >= (5, 0, 0) else "BLENDER_EEVEE_NEXT")
    )
    if cycles:
        import _cycles

        scene.cycles.samples = samples
        scene.cycles.use_denoising = getattr(_cycles, "with_openimagedenoise", True)
    else:
        scene.eevee.taa_render_samples = samples
    r.resolution_x, r.resolution_y = size
    r.resolution_percentage = 100
    r.use_persistent_data = True
    # Keep exported images reproducible and omit workstation and file metadata.
    for field in dir(r):
        if field.startswith("use_stamp_"):
            setattr(r, field, False)
    if hasattr(r.image_settings, "media_type"):
        r.image_settings.media_type = "VIDEO" if movie else "IMAGE"
    r.image_settings.file_format = "FFMPEG" if movie else "PNG"
    if movie:
        r.ffmpeg.format = "MPEG4"
        r.ffmpeg.codec = "H264"
        r.ffmpeg.constant_rate_factor = "HIGH"
        r.image_settings.color_mode = "RGB"
    else:
        r.image_settings.color_mode = "RGBA"


def render(scene, job, movie):
    r = scene.render
    r.filepath = job["target"]
    first, last = scene.frame_start, scene.frame_end
    frame = first + job["start"]
    if movie:
        scene.frame_start, scene.frame_end = frame, first + job["end"] - 1
    if scene.frame_current != frame:
        scene.frame_set(frame)
    # Blender 4 applies this switch to compositor slots as well.
    r.use_file_extension = bool(job.get("layers"))
    names = []
    try:
        # Blender 5.3.1 on Metal can abort while compiling EEVEE shaders
        # with non-ASCII material names. Only alias them during the draw.
        if sys.platform == "darwin" and "EEVEE" in r.engine:
            names = [
                (m, m.name) for m in bpy.data.materials if not m.name.isascii() and not m.library
            ]
            for index, (material, _) in enumerate(names):
                material.name = f"Material {index}"
        start = time.perf_counter_ns()
        bpy.ops.render.render(write_still=not movie, animation=movie)
        return (time.perf_counter_ns() - start) / 1e6
    finally:
        for material, name in names:
            material.name = name
        if movie:
            scene.frame_start, scene.frame_end = first, last
        r.filepath = "//"
        r.use_file_extension = True


@contextmanager
def video_maps(objects, job):
    """Temporarily attach only the requested frames. Editable projects stay self-contained."""
    if not job.get("images"):
        yield
        return
    original = {}
    loaded = []
    try:
        for feed in job["images"]:
            image = bpy.data.images.load(feed["file"], check_existing=False)
            loaded.append(image)
            count = job["end"] - job["start"]
            if count > 1:
                image.source = "SEQUENCE"
            for path in feed["paths"]:
                obj = objects.get(path)
                if obj is None:
                    continue
                nodes = obj.active_material.node_tree.nodes
                source = next(
                    (
                        node
                        for node in nodes
                        if node.type == "TEX_IMAGE"
                        and node.image
                        and not node.image.colorspace_settings.is_data
                    ),
                    None,
                )
                if not source:
                    raise ValueError(f"No color texture on {path}")
                if source in original:
                    continue
                original[source] = source.image
                source.image = image
                source.image_user.frame_duration = count
                source.image_user.frame_start = job["start"]
                source.image_user.use_auto_refresh = True
        yield
    finally:
        for node, image in original.items():
            node.image = image
        for image in loaded:
            bpy.data.images.remove(image)


@contextmanager
def viewpoint(scene, settings, job):
    """Use a temporary orthographic camera for one view of the existing scene."""
    camera = job.get("camera")
    if not camera:
        yield
        return
    import numpy as np
    from mathutils import Matrix, Vector

    scale = np.float32(settings["meters"])

    def point(x, y, z):
        return Vector((x, -z, y)) * scale

    original = scene.camera
    data = bpy.data.cameras.new("Inspection")
    obj = bpy.data.objects.new("Inspection", data)
    try:
        eye = point(*camera["from"])
        back = (eye - point(*camera["to"])).normalized()
        up = Vector((0, 1, 0) if abs(back.z) > 0.99999 else (0, 0, 1))
        right = up.cross(back)
        rotation = Matrix((right, back.cross(right), back)).transposed()
        obj.rotation_mode = "QUATERNION"
        obj.rotation_quaternion = rotation.to_quaternion()
        obj.location = eye
        data.type = "ORTHO"
        width, height = job["size"]
        data.ortho_scale = np.float32(camera["ortho"]) * scale * np.float32(max(1, width / height))
        distance = np.float32(camera["focus"])
        data.clip_start = distance * np.float32(0.00025) * scale
        data.clip_end = distance * np.float32(2.25) * scale
        scene.collection.objects.link(obj)
        scene.camera = obj
        yield
    finally:
        scene.camera = original
        bpy.data.objects.remove(obj, do_unlink=True)
        bpy.data.cameras.remove(data)
