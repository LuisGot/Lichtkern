"""One private stdin/stdout channel per Blender process."""

import json
import os
import sys
import time

# Reserve stdout for replies before Blender or its extensions can log to it.
# ruff: noqa: E402
reply = os.fdopen(os.dup(1), "w")
os.dup2(2, 1)
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import bpy
from layers import layers
from render import configure, render, video_maps, viewpoint


class Session:
    def __init__(self):
        self.current = None

    def request(self, job):
        op = job["op"]
        start = time.perf_counter_ns()
        if op == "solve":
            from model import solve

            return {"meshes": solve(job["jobs"])}
        if op == "open":
            from edits import Edits
            from scene import load

            self.settings = job["settings"]
            self.frames = job["frames"]
            self.size = job["size"]
            self.scene, self.objects = load(
                job["source"], job["fps"], self.frames, job["size"], self.settings, job["recipes"]
            )
            self.edits = Edits(self.objects, self.settings["meters"])
            self.current = None
            return {"nativeMovie": bpy.app.version >= (5, 0, 0)}
        elif op == "project":
            bpy.ops.wm.open_mainfile(filepath=job["source"], load_ui=False, use_scripts=False)
            self.scene = bpy.context.scene
            if not self.scene.camera:
                raise ValueError("The Blender project has no active camera")
            self.objects, self.settings = {}, {}
            self.frames = self.scene.frame_end - self.scene.frame_start + 1
            r = self.scene.render
            size = [
                round(v * r.resolution_percentage / 100) for v in (r.resolution_x, r.resolution_y)
            ]
            # Rendering an existing file must not run other deliveries saved in the node graph.
            tree = getattr(self.scene, "compositing_node_group", None) or getattr(
                self.scene, "node_tree", None
            )
            for group in [tree, *bpy.data.node_groups]:
                if group:
                    for node in group.nodes:
                        if node.type == "OUTPUT_FILE":
                            node.mute = True
            return {
                "nativeMovie": bpy.app.version >= (5, 0, 0),
                "size": size,
                "frames": self.frames,
                "fps": r.fps / r.fps_base,
                "renderer": "eevee" if "EEVEE" in r.engine else "cycles",
            }
        elif op == "remodel":
            return self.edits.remodel(job["solids"])
        elif op == "edit":
            self.edits.edit(job["parts"])
        elif op == "sync":
            return self.edits.sync()
        elif op == "save":
            target = job["target"]
            if target.endswith(".blend"):
                if self.current is None:
                    configure(self.scene, "cycles", 32, self.size, False)
                bpy.ops.file.pack_all()
                bpy.ops.wm.save_as_mainfile(filepath=target, compress=True, copy=True)
            else:
                from scene import export_glb

                export_glb(self.scene, target)
        elif op == "render":
            movie = job["target"].endswith(".mp4")
            options = (job["renderer"], job["samples"], job["size"], movie)
            if options != self.current:
                self.current = None
                configure(self.scene, *options)
                self.current = options
            if "edit" in job:
                self.edits.edit(job["edit"], update=False)
            with (
                viewpoint(self.scene, self.settings, job),
                video_maps(self.objects, job),
                layers(self.scene, self.objects, self.settings, job),
            ):
                result = {"ms": render(self.scene, job, movie)}
            if job["renderer"] == "cycles" and not self.scene.cycles.use_denoising:
                result["warning"] = (
                    "This Blender build has no OpenImageDenoise. Cycles rendered without denoising."
                )
            return result
        else:
            raise ValueError(f"Unknown operation {op}")
        return {"ms": (time.perf_counter_ns() - start) / 1e6}


session = Session()
for line in sys.stdin:
    try:
        data = session.request(json.loads(line))
    except Exception as error:
        data = {"error": str(error)}
    print("LK:" + json.dumps(data, separators=(",", ":")), file=reply, flush=True)
