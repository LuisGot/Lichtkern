import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { blenderTest } from "./blender.ts"
import { glbJSON, run, pixels, workspace } from "./fixture.ts"

const cli = (...args: string[]) => JSON.parse(run(...args, "--json"))

test(
  "the editable project reopens with the same lighting, lens, shutter and glow as the film",
  { skip: !blenderTest() },
  async t => {
    const { model } = await import("lichtkern")
    const dir = workspace(t)
    const blend = join(dir, "lamp.blend")
    const scene = model({
      unit: "cm",
      fps: 24,
      size: [160, 120],
      shutter: 0.45,
      bloom: 0.25,
      exposure: -0.8,
      background: { studio: "#876552", y: -0.5 },
      camera: { from: [0, 1.3, 5], to: [0, 0, 0], aperture: 0.01 },
    })
      .sphere(0.5, { name: "Glow", emission: 10 })
      .light([1, 0, 2], { power: 200, radius: 0.4 })
    const modelPath = join(dir, "lamp.glb")
    const session = await scene.blender()
    try {
      for (const result of [await scene.export(join(dir, "portable.glb")), await session.save(modelPath)]) {
        const notes = result.warnings.join(" ")
        assert.match(notes, /bloom/i)
        assert.match(notes, /shutter/i)
      }
      const proof = await session.render(join(dir, "lamp.png"))
      assert.deepEqual(proof.size, [160, 120])
      assert.equal(proof.renderer, "cycles")
      assert.doesNotMatch((await session.save(blend)).warnings.join(" "), /bloom|shutter/i)
    } finally {
      await session.close()
    }
    const bytes = readFileSync(modelPath)
    const { nodes }: { nodes: { mesh?: number; name: string }[] } = glbJSON(bytes)
    assert.deepEqual(
      nodes.filter(n => n.mesh !== undefined).map(n => n.name),
      ["Glow"]
    )
    blenderTest()!(
      `
import bpy, sys, math
bpy.ops.wm.open_mainfile(filepath=sys.argv[1])
s=bpy.context.scene
assert s.world and s.camera.data.dof.use_dof
assert s.render.engine == "CYCLES"
assert abs(s.view_settings.exposure + .8) < .00001
assert s.render.use_motion_blur and abs(s.render.motion_blur_shutter - .45)<1e-5
assert abs(bpy.data.lights["Light 1"].energy - .02*4*math.pi)<1e-5
assert abs(bpy.data.lights["Light 1"].shadow_soft_size - .004)<1e-6
assert abs(s.objects["Studio Floor"].location.z+.005)<1e-6
tree = s.compositing_node_group if hasattr(s, "compositing_node_group") else s.node_tree
assert any(n.type=="GLARE" for n in tree.nodes)
`,
      blend
    )
  }
)

test(
  "a prepared Blender project renders the same pixels and keeps its input untouched",
  { skip: !blenderTest() },
  t => {
    const dir = workspace(t)
    const blend = join(dir, "fader.blend"),
      a = join(dir, "a.png"),
      b = join(dir, "b.png")
    const source = "examples/fader.ts"
    cli("export", source, "-o", blend)
    const saved = readFileSync(blend)
    const options = ["--frame", "45", "--size", "96x72", "--samples", "2"]
    assert.equal(cli("render", source, "-o", a, ...options).renderer, "cycles")
    const result = cli("render", blend, "-o", b, ...options)
    assert.equal(result.frames, 1)
    assert.deepEqual(result.size, [96, 72])
    assert.ok(pixels(a).equals(pixels(b)))
    assert.ok(saved.equals(readFileSync(blend)))
    assert.throws(
      () => cli("render", blend, "-o", b, "--frame", "120"),
      (e: { stdout: string }) => /within/.test(JSON.parse(e.stdout).message)
    )
  }
)

test(
  "build keeps the complete animation in the model and renders the selected interval",
  { skip: !blenderTest() },
  t => {
    const dir = workspace(t)
    const paths = ["film.mp4", "still.png", "page.html", "part.glb", "part.blend"].map(name =>
      join(dir, name)
    )
    const files = cli(
      "build",
      "examples/fader.ts",
      ...paths,
      "--frame",
      "32",
      "--frames",
      "31:34",
      "--size",
      "128x72",
      "--renderer",
      "eevee",
      "--samples",
      "1",
      "--still-size",
      "192x108",
      "--still-renderer",
      "cycles",
      "--still-samples",
      "2"
    )
    assert.deepEqual(
      files.map((f: { output: string }) => f.output),
      paths
    )
    assert.deepEqual(
      files.map((f: { frames: number }) => f.frames),
      [3, 1, 120, 120, 120]
    )
    assert.deepEqual(files[0].size, [128, 72])
    assert.deepEqual(files[1].size, [192, 108])
    assert.equal(files[0].renderer, "eevee")
    assert.equal(files[1].renderer, "cycles")
    assert.equal(files[1].samples, 2)
    assert.match(readFileSync(paths[2], "utf8"), /Babylon\.js/)
    assert.equal(files[2].meshes, 3)
    assert.equal(files[3].meshes, 3)
    const proof = join(dir, "proof.png")
    cli("render", paths[4], "--frame", "32", "--samples", "2", "--size", "192x108", "-o", proof)
    assert.equal(cli("diff", paths[1], proof).changed, 0)
  }
)

test("build checks destinations before replacing an earlier delivery", async t => {
  const { graphic } = await import("lichtkern")
  const dir = workspace(t)
  const art = graphic({ size: [64, 64] }).circle(3)
  const file = join(dir, "out.png")
  await assert.rejects(art.build([file, join(dir, "bad.xyz")]), /type/)
  await assert.rejects(art.build([file, file]), /overwrite/)
  await assert.rejects(art.build([join(dir, "loop.mp4")], { still: { samples: 2 } }), /PNG/)
  assert.throws(() => readFileSync(file), /ENOENT/)
  const [image] = await art.build([file], { still: { size: [128, 128] } })
  assert.deepEqual(image.size, [128, 128])
})

test(
  "a rectangular key light keeps its physical size in Blender and a portable spot elsewhere",
  { skip: !blenderTest() },
  async t => {
    const { model } = await import("lichtkern")
    const dir = workspace(t)
    const stage = model({ unit: "cm", contrast: "high" })
      .sphere(4, { name: "Enamel", coat: 0.75, coatRoughness: 0.125 })
      .light([-6, 12, 8], { to: [0, 0, 0], area: [18, 7], power: 800 })
    const outputs = ["stage.blend", "stage.glb", "page.html"].map(name => join(dir, name))
    const results = await stage.build(outputs)
    assert.ok(results.slice(1).every(r => r.warnings.some(w => w.includes("area"))))
    const bytes = readFileSync(outputs[1])
    const doc = glbJSON(bytes)
    assert.equal(doc.extensions.KHR_lights_punctual.lights.at(-1).type, "spot")
    blenderTest()!(
      `
import bpy,sys
bpy.ops.wm.open_mainfile(filepath=sys.argv[1])
assert bpy.context.scene.view_settings.look == "AgX - High Contrast"
surface=bpy.data.objects["Enamel"].active_material.node_tree.nodes["Principled BSDF"]
assert abs(surface.inputs["Coat Weight"].default_value-.75)<1e-6
assert abs(surface.inputs["Coat Roughness"].default_value-.125)<1e-6
obj=bpy.data.objects["Light 1"]
light=obj.data
assert light.type=="AREA" and light.shape=="RECTANGLE"
assert abs(light.size-.18)<1e-6 and abs(light.size_y-.07)<1e-6
assert light.use_shadow
assert obj.matrix_world.to_3x3().col[2].normalized().dot(obj.location.normalized()) > .999
`,
      outputs[0]
    )
    assert.throws(() => model().light([1, 1, 1], { area: [2, 3] }), /target/)
    assert.throws(() => model().light([1, 1, 1], { to: [0, 0, 0], area: [2, 0] }), /positive/)
  }
)

test(
  "a planar reflection stays on its surface in EEVEE and outside the portable model",
  { skip: !blenderTest() },
  async t => {
    const { model } = await import("lichtkern")
    const dir = workspace(t)
    const project = join(dir, "wet.blend")
    const mesh = join(dir, "wet.glb")
    const tile = model({ unit: "cm", reflection: { y: 12, strength: 0.8 } }).box([100, 2, 160], {
      name: "Tile",
      x: 300,
      y: 11,
      z: 120,
      metallic: 0.95,
      roughness: 0.08,
    })
    await using session = await tile.blender()
    await session.save(project)
    await session.save(mesh)
    blenderTest()!(
      `
import bpy,sys
bpy.ops.wm.open_mainfile(filepath=sys.argv[1])
scene=bpy.context.scene
assert scene.eevee.use_raytracing
probe,=[o for o in scene.objects if o.type=="LIGHT_PROBE"]
assert probe.data.type=="PLANE"
assert max(abs(u-v) for u,v in zip(probe.location,(3,-1.2,.12)))<1e-5
assert probe.scale.x>=.5 and probe.scale.y>=.8
assert 0 < probe.data.clip_start < probe.data.influence_distance
`,
      project
    )
    const bytes = readFileSync(mesh)
    const doc = glbJSON(bytes)
    const names = doc.nodes.map((n: { name: string }) => n.name)
    assert.ok(names.includes("Tile"))
    assert.ok(!names.includes("Reflection"))
  }
)
