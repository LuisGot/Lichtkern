import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import validator from "gltf-validator"
import { metal, model } from "lichtkern"
import { blenderTest } from "./blender.ts"
import { workspace } from "./fixture.ts"

const check = blenderTest()
const options = { skip: !check && "Set LICHTKERN_BLENDER or install bpy" }

function slottedPlate() {
  return model({ unit: "mm" }).box([100, 8, 40], {
    name: "Plate",
    material: metal(),
    bevel: 0.6,
    cut: tool => tool.cylinder(6, 12, { name: "Bore", x: -30, array: { count: 3, offset: [30, 0, 0] } }),
  })
}

test(
  "a machined part keeps its editable cutters in Blender and only the finished shape in GLB",
  options,
  async t => {
    const dir = workspace(t)
    const scene = slottedPlate()
    const blend = join(dir, "part.blend")
    const glb = join(dir, "part.glb")
    const files = await scene.build([glb, blend])
    assert.deepEqual(
      files.map(f => f.output),
      [glb, blend]
    )
    const report = await validator.validateBytes(new Uint8Array(readFileSync(glb)))
    assert.equal(report.issues.numErrors, 0, JSON.stringify(report.issues.messages.slice(0, 4)))
    check!(
      `
import bpy, sys
from mathutils import Vector

def hit(x):
    scene = bpy.context.scene
    depsgraph = bpy.context.evaluated_depsgraph_get()
    return scene.ray_cast(depsgraph, Vector((x/1000, 0, .1)), Vector((0, 0, -1)))[0]

bpy.ops.wm.open_mainfile(filepath=sys.argv[1])
p = bpy.data.objects["Plate"]
assert [m.type for m in p.modifiers] == ["BOOLEAN", "BEVEL"]
tool = p.modifiers[0].object
assert tool.name == "Bore" and tool.hide_render
assert tool.modifiers[0].count == 3 and abs(p.modifiers[1].width - .0006) < 1e-8
assert not any(map(hit, [-30, 0, 30])) and hit(15)
tool.modifiers[0].count = 2
assert hit(30) and not hit(0)
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=sys.argv[2])
assert len(bpy.context.scene.objects) == 1
assert not any(map(hit, [-30, 0, 30])) and hit(15)
`,
      blend,
      glb
    )
  }
)

test("edits send just the changes to one copy and reject a partial batch", options, async t => {
  const part = slottedPlate()
  const scene = model({ unit: "cm" })
    .place(part, { name: "Top", y: 3 })
    .place(part, { name: "Bottom", y: -3 })
  const b = await scene.blender()
  t.after(() => b.close())
  const path = "Top/Plate"
  const unchanged = { parts: {}, geometry: {} }
  assert.deepEqual(await b.sync(), unchanged)
  await assert.rejects(
    b.edit({ [path]: { bevel: 0 }, "Bottom/Plate": { tools: { Missing: { x: 1 } } } }),
    /Missing/
  )
  assert.deepEqual(await b.sync(), unchanged)
  await b.edit({ [path]: { color: "#c48a3d", y: 3 } })
  assert.deepEqual(await b.sync(), { parts: { [path]: { color: "#c48a3d", y: 3 } }, geometry: {} })
  await b.edit({ [path]: { tools: { Bore: { array: { count: 2, offset: [30, 0, 0] } } } } })
  const patch = await b.sync()
  assert.deepEqual(Object.keys(patch.geometry), [path])
  assert.ok(patch.geometry[path].positions.length > 10)
  assert.deepEqual(await b.sync(), unchanged)
  const dir = workspace(t)
  const file = join(dir, "edited.blend")
  await b.save(file)
  check!(
    `
import bpy,sys
bpy.ops.wm.open_mainfile(filepath=sys.argv[1])
parts = {o.get("lichtkernPath"):o for o in bpy.data.objects}
a,b = parts["Top/Plate"],parts["Bottom/Plate"]
assert abs(a.matrix_world.translation.z-.033)<1e-6
assert abs(b.matrix_world.translation.z+.03)<1e-6
assert abs(a.modifiers["bevel"].width-.006)<1e-6
assert [o.modifiers[0].object.modifiers["array"].count for o in (a,b)] == [2,3]
assert a.active_material != b.active_material
`,
    file
  )
})

test("oversized editable projects leave the destination untouched", options, async t => {
  const dir = workspace(t)
  const file = join(dir, "part.blend")
  const scene = slottedPlate()
  await scene.export(file)
  const original = readFileSync(file)
  await assert.rejects(scene.export(file, { maxSize: "1KB" }), /above maxSize/)
  assert.ok(original.equals(readFileSync(file)))
})

test("an extruded outline supports real cutouts and editable tools in either winding", options, async t => {
  const dir = workspace(t)
  const outline = [
    [-36, -30],
    [-20, 30],
    [20, 30],
    [36, -30],
    [-36, -30],
  ] as const
  const scene = model({ unit: "mm" }).polygon(outline, {
    depth: 12,
    bevel: 0.65,
    name: "Shell",
    cut: t =>
      t.polygon(
        [
          [-3, -2],
          [3, -2],
          [2, 2],
          [-2, 2],
        ],
        {
          name: "Slot",
          depth: 16,
          x: -12,
          y: -15,
          array: { count: 3, offset: [12, 0, 0] },
        }
      ),
  })
  const paths = ["case.blend", "case.glb"].map(file => join(dir, file))
  await scene.build(paths)
  check!(
    `
import bpy,sys
from mathutils import Vector

def solid():
    o=bpy.data.objects["Shell"]
    m=o.evaluated_get(bpy.context.evaluated_depsgraph_get())
    def hit(x):
        return m.ray_cast(Vector((x/1000,-.02,-.015)),Vector((0,1,0)))[0]
    assert [hit(x) for x in (-12,-6,0,6,12)]==[False,True,False,True,False]
    assert m.data.uv_layers.active
    return o

bpy.ops.wm.open_mainfile(filepath=sys.argv[1])
shell=solid()
assert [m.type for m in shell.modifiers]==["BOOLEAN","BEVEL"]
assert shell.modifiers[0].object.modifiers[0].count==3
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=sys.argv[2])
solid()
`,
    ...paths
  )
})

test("an invalid solid outline explains the missing dimension or corner", options, async () => {
  const triangle = [
    [0, 0],
    [1, 0],
    [0, 1],
  ] as const
  await assert.rejects(
    model().polygon(triangle, { bevel: 0.1 }).inspect(),
    /extrusion depth must be positive/
  )
  await assert.rejects(
    model()
      .polygon([...triangle, triangle[1]], { depth: 1, bevel: 0.1 })
      .inspect(),
    /repeated corners/
  )
})

test("rounded outlines keep circular corners on panels and cutters", options, async t => {
  const panel = [
    [-30, -12],
    [30, -12],
    [30, 12],
    [-30, 12],
  ] as const
  const part = model({ unit: "mm" }).rect([60, 24], {
    name: "Vent",
    depth: 4,
    radius: 12,
    bevel: 0.25,
    cut: t => t.rect([10, 6], { name: "Opening", depth: 8, radius: 3 }),
  })
  const dir = workspace(t)
  part.rect([12, 12], { name: "Round", depth: 3, radius: 5, x: 45 })
  part.rect([12, 12], { name: "Sharp", depth: 3, x: 70 })
  const path = join(dir, "vent.blend")
  await part.export(path)
  check!(
    `
import bpy,sys
bpy.ops.wm.open_mainfile(filepath=sys.argv[1])
m=bpy.data.objects["Vent"].evaluated_get(bpy.context.evaluated_depsgraph_get())
def hit(x,y):
    return m.ray_cast((x/1000,-.02,y/1000),(0,1,0))[0]
assert not hit(29,10) and hit(23,9)
assert not hit(0,0) and hit(4.75,2.7)
# Round walls keep one continuous highlight. Flat caps and square corners stay sharp.
for name in ["Vent","Opening"]:
    mesh=bpy.data.objects[name].data
    assert all(f.use_smooth == (f.index>=2) for f in mesh.polygons),name
for name,expected in [("Round",1),("Sharp",2)]:
    mesh=bpy.data.objects[name].data
    wall={}
    for loop,n in zip(mesh.loops,mesh.corner_normals):
        if abs(n.vector.y)>.01:continue
        point=mesh.vertices[loop.vertex_index].co.to_tuple(6)
        wall.setdefault(point,set()).add(n.vector.to_tuple(4))
    assert wall and all(len(normals)==expected for normals in wall.values()),name
`,
    path
  )
  assert.throws(() => model().polygon(panel, { radius: 13 }), /radius/i)
  const shape = (points: readonly (readonly [number, number])[]) =>
    model().polygon(points, { radius: 12, depth: 4 }).inspect()
  const [a, b] = await Promise.all([shape(panel), shape(panel.toReversed())])
  assert.deepEqual(a.parts[0].min, b.parts[0].min)
  assert.deepEqual(a.parts[0].max, b.parts[0].max)
})

test("rounded boxes keep a live bevel even without a cutter", options, async t => {
  const dir = workspace(t)
  const scene = model({ unit: "mm" }).box([70, 124, 10], { name: "Body", bevel: 3, material: metal() })
  const b = await scene.blender()
  t.after(() => b.close())
  const path = join(dir, "body.blend")
  await b.save(path)
  await b.edit({ Body: { bevel: 2 } })
  const before = (await b.sync()).geometry.Body
  await b.edit({ Body: { bevel: 0 } })
  const flat = (await b.sync()).geometry.Body
  assert.equal(Buffer.from(flat.indices, "base64").length, 12 * 3 * 4)
  await b.edit({ Body: { bevel: 2 } })
  const curved = (await b.sync()).geometry.Body
  assert.ok(curved.indices.length > flat.indices.length)
  assert.ok(curved.positions === before.positions && curved.normals === before.normals)
  check!(
    `
import bpy,sys
bpy.ops.wm.open_mainfile(filepath=sys.argv[1])
obj=bpy.data.objects["Body"]
assert len(obj.data.vertices)==8
assert abs(obj.modifiers["bevel"].width-.003)<1e-6
`,
    path
  )
})

test("a radial array cuts around a local pivot and stays editable in Blender", options, async t => {
  const dir = workspace(t)
  const files = ["wheel.blend", "wheel.glb", "fan.blend", "row.blend"].map(name => join(dir, name))
  const ring = (count: number) => ({ count, rotate: [0, 0, 90] as const, pivot: [-14, 0, 0] as const })
  const scene = model({ unit: "mm" }).box([50, 50, 5], {
    name: "Wheel",
    cut: t => t.rect([3, 5], { name: "Slot", radius: 1, x: 14, depth: 9, array: ring(4) }),
  })
  await scene.build(files.slice(0, 2))
  await using live = await scene.blender()
  const update = (array: import("lichtkern").Repeat) => live.edit({ Wheel: { tools: { Slot: { array } } } })
  await update(ring(3))
  assert.deepEqual(Object.keys((await live.sync()).geometry), ["Wheel"])
  await live.save(files[2])
  await update({ count: 2, offset: [-14, 0, 0] })
  await live.save(files[3])
  check!(
    `
import bpy,sys
def hits():
    o=bpy.data.objects["Wheel"]
    m=o.evaluated_get(bpy.context.evaluated_depsgraph_get())
    return [m.ray_cast((x/1000,-.02,y/1000),(0,1,0))[0] for x,y in
            [(14,0),(0,14),(-14,0),(0,-14),(0,0),(2,14),(14,2)]]
for i,path in enumerate(sys.argv[1:]):
    if path.endswith(".glb"):
        bpy.ops.wm.read_factory_settings(use_empty=True)
        bpy.ops.import_scene.gltf(filepath=path)
    else:
        bpy.ops.wm.open_mainfile(filepath=path)
        mod=bpy.data.objects["Slot"].modifiers["array"]
        assert mod.use_object_offset==(i!=3)
        assert mod.count==[4,None,3,2][i]
        if i==3:assert not any(o.type=="EMPTY" and o.parent==bpy.data.objects["Slot"] for o in bpy.context.scene.objects)
    expected=([False]*4+[True,False,False] if i<2 else
              [False]*3+[True,True,False,False] if i==2 else
              [False,True,True,True,False,True,False])
    assert hits()==expected,(i,hits())
`,
    ...files
  )
})
