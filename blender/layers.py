"""Request diagnostic images from the same Cycles render as the beauty pass."""

from contextlib import contextmanager
from pathlib import Path

import bpy

# Only enable the passes actually requested. Names of some sockets changed in 5.0.
PASSES = {
    "albedo": ("diffuse_color", "Diffuse Color", "DiffCol"),
    "normal": ("normal", "Normal"),
    "depth": ("z", "Depth"),
    "emission": ("emit", "Emission", "Emit"),
    "occlusion": ("ambient_occlusion", "Ambient Occlusion", "AO"),
    "reflection": ("glossy_indirect", "Glossy Indirect", "GlossInd"),
    "id": ("object_index", "Object Index", "IndexOB"),
}


def connect(tree, value, socket):
    if isinstance(value, (int, float)):
        socket.default_value = value
    else:
        tree.links.new(value, socket)


def calculate(tree, operation, a, b=0):
    kind = "ShaderNodeMath" if bpy.app.version >= (5, 0, 0) else "CompositorNodeMath"
    node = tree.nodes.new(kind)
    node.operation = operation
    connect(tree, a, node.inputs[0])
    connect(tree, b, node.inputs[1])
    return node.outputs[0]


def prepare(tree, name, source):
    def combine(*values):
        node = tree.nodes.new("CompositorNodeCombineColor")
        for value, socket in zip(values, node.inputs):
            connect(tree, value, socket)
        return node.outputs[0]

    if name == "id":
        # The object index is a 15-bit integer. Store its bytes in two raw
        # channels to avoid palette interpolation or color-management errors.
        high = calculate(tree, "FLOOR", calculate(tree, "DIVIDE", source, 256))
        low = calculate(tree, "SUBTRACT", source, calculate(tree, "MULTIPLY", high, 256))
        return combine(
            calculate(tree, "DIVIDE", low, 255), calculate(tree, "DIVIDE", high, 255), 0, 1
        )
    if name == "normal":
        split = tree.nodes.new("CompositorNodeSeparateColor")
        tree.links.new(source, split.inputs[0])
        return combine(
            *(
                calculate(tree, "ADD", calculate(tree, "MULTIPLY", axis, 0.5), 0.5)
                for axis in list(split.outputs)[:3]
            )
        )
    if name == "depth":
        # Encode metric distance as d / (d + 1 m), preserving the full range.
        return calculate(tree, "DIVIDE", source, calculate(tree, "ADD", source, 1))
    return source


def save(tree, name, socket, directory):
    node = tree.nodes.new("CompositorNodeOutputFile")
    if hasattr(node, "file_output_items"):
        node.directory = str(directory)
        node.file_name = ""
        node.format.media_type = "IMAGE"
        node.file_output_items.new("RGBA", name).save_as_render = True
    else:
        node.base_path = str(directory)
        node.file_slots[0].path = name
    fmt = node.format
    fmt.file_format = "PNG"
    fmt.color_mode = "RGBA"
    fmt.color_depth = "16" if name == "id" else "8"
    fmt.color_management = "OVERRIDE"
    fmt.view_settings.view_transform = (
        "Raw" if name in ("id", "normal", "depth", "occlusion") else "Standard"
    )
    tree.links.new(socket, node.inputs[0])


def composite(scene, settings):
    modern = bpy.app.version >= (5, 0, 0)
    if modern:
        tree = bpy.data.node_groups.new("Finish", "CompositorNodeTree")
        scene.compositing_node_group = tree
        tree.interface.new_socket(name="Image", in_out="OUTPUT", socket_type="NodeSocketColor")
        output = tree.nodes.new("NodeGroupOutput")
    else:
        scene.use_nodes = True
        tree = scene.node_tree
        tree.nodes.clear()
        output = tree.nodes.new("CompositorNodeComposite")
    fog = settings.get("fog")
    if fog:
        scene.view_layers[0].use_pass_z = True
    layer = tree.nodes.new("CompositorNodeRLayers")
    image = layer.outputs["Image"]
    if fog:
        from edits import rgba

        depth = layer.outputs["Depth"]
        density = fog["density"] / settings["meters"]
        transmittance = calculate(tree, "EXPONENT", calculate(tree, "MULTIPLY", depth, -density))
        color = rgba(fog.get("color", "#c6d6e4"))
        if modern:
            mix = tree.nodes.new("ShaderNodeMix")
            mix.data_type = "RGBA"
            mix.inputs[6].default_value = color
            tree.links.new(image, mix.inputs[7])
            image = mix.outputs[2]
        else:
            mix = tree.nodes.new("CompositorNodeMixRGB")
            mix.inputs[1].default_value = color
            tree.links.new(image, mix.inputs[2])
            image = mix.outputs[0]
        tree.links.new(transmittance, mix.inputs[0])
    strength = settings.get("bloom")
    if strength:
        glow = tree.nodes.new("CompositorNodeGlare")
        if glow.inputs.get("Type"):
            glow.inputs["Type"].default_value = "Fog Glow"
        else:
            glow.glare_type = "FOG_GLOW"
        if glow.inputs.get("Strength"):
            glow.inputs["Strength"].default_value = strength
            glow.inputs["Size"].default_value = 0.31
        else:
            glow.mix = min(1, strength) - 1
        tree.links.new(image, glow.inputs[0])
        image = glow.outputs[0]
    tree.links.new(image, output.inputs[0])
    for i, node in enumerate([layer, *[n for n in tree.nodes if n not in (layer, output)], output]):
        node.location.x = 280 * i
    return tree


@contextmanager
def layers(scene, objects, settings, job):
    names = job.get("layers")
    if not names:
        yield
        return
    if job["renderer"] != "cycles":
        raise ValueError("Use Cycles for render passes")
    layer = scene.view_layers[0]
    directory = Path(job["target"]).parent
    modern = bpy.app.version >= (5, 0, 0)
    permanent = settings.get("bloom") or settings.get("fog")
    if permanent:
        tree = scene.compositing_node_group if modern else scene.node_tree
    else:
        tree = composite(scene, settings)
    initial = set(tree.nodes)
    flags = {}
    try:
        if "id" in names:
            for index, path in enumerate(settings["parts"], 1):
                if index > 32767:
                    raise ValueError(
                        "Isolate a branch to render an ID mask for more than 32767 nodes"
                    )
                if path in objects:
                    objects[path].pass_index = index
        for name in names:
            prop = "use_pass_" + PASSES[name][0]
            flags[prop] = getattr(layer, prop)
            setattr(layer, prop, True)
        node = next(n for n in initial if n.type == "R_LAYERS")
        for name in names:
            aliases = PASSES[name][1:]
            source = next((node.outputs.get(key) for key in aliases if node.outputs.get(key)), None)
            if source is None:
                raise ValueError(f"Blender has no {name} pass for this view layer")
            save(tree, name, prepare(tree, name, source), directory)
        yield
        for name in names:
            files = list(directory.glob(name + "*.png"))
            if len(files) != 1:
                raise ValueError(f"Blender did not produce the {name} pass")
            files[0].rename(directory / (name + ".png"))
    finally:
        if "id" in names:
            for obj in objects.values():
                obj.pass_index = 0
        for prop, flag in flags.items():
            setattr(layer, prop, flag)
        if permanent:
            for node in set(tree.nodes) - initial:
                tree.nodes.remove(node)
        elif modern:
            scene.compositing_node_group = None
            bpy.data.node_groups.remove(tree)
        else:
            tree.nodes.clear()
            scene.use_nodes = False
