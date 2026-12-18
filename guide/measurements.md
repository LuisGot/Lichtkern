# Code and file size

## Drilled plate

Model a 100 × 40 × 8 mm plate with three 12 mm holes and a 0.6 mm bevel. Count nonblank lines including imports, excluding export commands. The [TypeScript example](../examples/plate.ts) takes 7 lines. This Blender Python version takes 20. Both use an editable array, Boolean and bevel. Counts depend on formatting and on the chosen implementations.

```python
import bpy

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.mesh.primitive_cube_add(size=1, scale=(.1, .04, .008))
plate = bpy.context.object
plate.name = "Plate"

bpy.ops.mesh.primitive_cylinder_add(vertices=64, radius=.006, depth=.012, location=(-.03, 0, 0))
bore = bpy.context.object
bore.name = "Bore"
array = bore.modifiers.new("Repeat", "ARRAY")
array.count = 3
array.use_relative_offset = False
array.use_constant_offset = True
array.constant_offset_displace = (.03, 0, 0)
plate.modifiers.new("Cut", "BOOLEAN").object = bore
bore.hide_render = True
bore.hide_set(True)

edge = plate.modifiers.new("Edge", "BEVEL")
edge.width = .0006
edge.segments = 4
edge.harden_normals = True
```

Both workflows use Blender. In Blender 5.3.1 the two projects and their GLB exports matched in dimensions and triangle count (4,232). The meshes differ slightly. For each format we measured the distance from each vertex, edge midpoint and triangle center to the other surface in both directions (12,692 distinct samples per direction). The largest sampled gap was 0.021 mm at an outer corner. Lichtkern also smooths the bore walls.

## Paddle game

```sh
node dist/cli.js web examples/catch.ts -o auto.html
node dist/cli.js web examples/catch.ts --optimize size -o size.html
wc -c auto.html size.html
```

The two offline pages measured 3,472,558 and 1,107,420 bytes on macOS with Node 26.13.0. Both include Babylon.js and the controller. The size profile compresses the scripts for unpacking at startup.

In Chromium 160 we stepped each page at 60 Hz with the pointer at (1, 0.5) for 90 steps and (0, 0.5) for 90 more. Decoded RGBA pixels matched between profiles after steps 0, 37, 85 and 155 on each backend, WebGPU and WebGL 2. This measures file size only.
