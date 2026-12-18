import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { blenderTest } from "./blender.ts"
import { api, run, workspace } from "./fixture.ts"

test("an unavailable Blender leaves existing projects and inputs untouched", t => {
  const dir = workspace(t)
  const file = join(dir, "untouched.blend")
  writeFileSync(file, "original")
  assert.throws(
    () =>
      execFileSync(process.execPath, ["dist/cli.js", "export", "test/slider.ts", "-o", file], {
        env: { ...process.env, LICHTKERN_BLENDER: join(dir, "missing") },
        stdio: "pipe",
      }),
    /Blender executable/
  )
  assert.equal(readFileSync(file, "utf8"), "original")
})

test("Blender sessions isolate edits, preserve units and render a named frame", async t => {
  const check = blenderTest()
  if (!check) return t.skip("Set LICHTKERN_BLENDER or install bpy to test Blender rendering")
  const { model } = await import("../dist/index.js")
  const dir = workspace(t)
  const file = join(dir, "edited.blend"),
    glb = join(dir, "edited.glb"),
    out = join(dir, "image.png")
  const s = model({ unit: "mm", fps: 24, duration: 1 })
    .light([0, 5, 20], { radius: 3, power: t => 1e6 * (1 + t), shadow: true })
    .box([20, 20, 20], { name: "Left", x: -15 })
    .box([20, 20, 20], { name: "Right", x: 15 })
  const b = await s.blender()
  try {
    await assert.rejects(b.edit({ Right: { bevel: 3 }, Missing: { color: "#ff2200" } }), /Missing/)
    await b.edit({ Left: { color: "#ff0000", bevel: 1, twist: 30 } })
    await assert.rejects(b.render(out, { renderer: "cycles", frame: 24 }), /0:24/)
    const options = { renderer: "cycles", size: [128, 80], samples: 2, frame: 7 } as const
    const result = await b.render(out, { ...options, edit: { Left: { bevel: 2, twist: 0 } } })
    assert.equal(result.frames, 1)
    assert.ok(result.renderMs > 0)
    assert.deepEqual([...readFileSync(out).subarray(16, 24)], [0, 0, 0, 128, 0, 0, 0, 80])
    const previous = readFileSync(out)
    await assert.rejects(b.render(out, { ...options, edit: { Missing: { twist: 2 } } }), /Missing/)
    assert.ok(previous.equals(readFileSync(out)))
    await b.render(out, { ...options, edit: { Left: { color: "#00f" } } })
    assert.ok(!previous.equals(readFileSync(out)))
    await b.edit({ Left: { color: "#f00" } })
    const movie = join(dir, "clip.mp4")
    await b.render(movie, { renderer: "cycles", samples: 1, size: [128, 80], frames: [5, 9] })
    const probe = JSON.parse(
      execFileSync(
        "ffprobe",
        ["-v", "error", "-show_entries", "stream=codec_name,nb_frames,r_frame_rate", "-of", "json", movie],
        { encoding: "utf8" }
      )
    )
    assert.deepEqual(
      probe.streams.map((s: { codec_name: string; nb_frames: string; r_frame_rate: string }) => [
        s.codec_name,
        s.nb_frames,
        s.r_frame_rate,
      ]),
      [["h264", "4", "24/1"]]
    )
    await b.render(out, options)
    assert.equal(readFileSync(out).toString("ascii", 1, 4), "PNG")
    await b.save(glb)
    await b.save(file)
  } finally {
    await b.close()
  }
  await assert.rejects(b.edit({ Left: { bevel: 0 } }), /closed/)
  assert.equal(readFileSync(glb).toString("ascii", 0, 4), "glTF")
  check(
    `
import bpy,sys
bpy.ops.wm.open_mainfile(filepath=sys.argv[1])
s=bpy.context.scene
l,r=s.objects["Left"],s.objects["Right"]
assert len(l.modifiers)==1 and abs(l.modifiers["bevel"].width-.002)<1e-7
assert len(r.modifiers)==0 and l.active_material!=r.active_material
assert list(l.active_material.node_tree.nodes["Principled BSDF"].inputs["Base Color"].default_value)==[1,0,0,1]
assert s.camera and (s.frame_start,s.frame_end,s.render.fps)==(0,23,24)
light=bpy.data.lights["Light 1"]
assert abs(light.shadow_soft_size-.003)<1e-7 and light.use_shadow
s.frame_set(12)
assert abs(light.energy-6*3.14159265)<1e-4
`,
    file
  )
})

test("Blender reopens a packed project and a frozen frame on a fractional clock", t => {
  const check = blenderTest()
  if (!check) return t.skip("Set LICHTKERN_BLENDER or install bpy to test Blender export")
  const dir = workspace(t)
  const fader = join(dir, "fader.glb")
  run("export", "examples/fader.ts", "-o", fader)
  check(readFileSync("test/blender.py", "utf8"), fader)
  const source = join(dir, "eye.ts")
  writeFileSync(
    source,
    `
    import {model,graphic} from "${api}"
    const dial=graphic({size:[16,16]}).circle(6,{color:"#ffa323"})
    const scene=model({size:[200,100],fps:24000/1001,unit:"cm",duration:1,
      camera:{from:[0,0,9],to:[0,0,0],ortho:t=>4-2*t}})
      .light([1,0,2],{power:t=>t*70000})
      .box([1,2,3],{name:"Case",x:t=>t,material:{map:dial}})
    for (const n of [1,2]) scene.group("Row "+n).sphere(.1,{name:"Glass",emission:t=>1+n*t})
    export default scene
  `
  )
  const files = ["animated", "still"].map((name, i) => {
    const file = join(dir, name + ".blend")
    run("export", source, "-o", file, ...(i ? ["--frame", "12"] : []))
    return file
  })
  check(
    `
import bpy, math, sys
for index, path in enumerate(sys.argv[1:]):
    bpy.ops.wm.open_mainfile(filepath=path)
    scene = bpy.context.scene
    assert (scene.frame_start, scene.frame_end) == (0, 0 if index else 23)
    assert abs(scene.render.fps / scene.render.fps_base - 24000/1001) < .0001
    assert any(image.packed_file for image in bpy.data.images)
    for frame in ([12] if index else range(24)):
        scene.frame_set(0 if index else frame)
        t = frame * 1001/24000
        assert abs(scene.objects["Case"].location.x - t*.01) < .00001
        assert abs(scene.camera.data.ortho_scale - (4-2*t)*.02) < .00001
        assert abs(bpy.data.lights[0].energy/(4*math.pi) - 7*t) < .00001
        for n in (1, 2):
            glass, = scene.objects[f"Row {n}"].children
            bsdf = glass.active_material.node_tree.nodes["Principled BSDF"]
            assert abs(bsdf.inputs["Emission Strength"].default_value - (1+n*t)) < .00001
`,
    ...files
  )
})

test("Blender reopens a focus pull with a physically sized aperture", t => {
  const check = blenderTest()
  if (!check) return t.skip("Set LICHTKERN_BLENDER or install bpy to test Blender export")
  const dir = workspace(t)
  const source = join(dir, "macro.ts"),
    take = join(dir, "focus.json")
  writeFileSync(
    source,
    `
    import {model} from "${api}"
    export default model({size:[200,100],fps:24000/1001,unit:"cm",
      camera:{fov:t=>50+10*t,aperture:t=>.7+.3*t}}).sphere(20)
  `
  )
  writeFileSync(
    take,
    JSON.stringify({
      fps: 24000 / 1001,
      frames: Array.from({ length: 24 }, (_, i) => ({
        camera: { from: [0, 0, 500 - i], to: [0, 0, 0], focus: 220 + i * 6 },
      })),
    })
  )
  const files = ["animated", "still"].map((name, i) => {
    const file = join(dir, name + ".blend")
    run("export", source, "-o", file, "--take", take, ...(i ? ["--frame", "12"] : []))
    return file
  })
  check(
    `
import bpy, math, sys
for index, path in enumerate(sys.argv[1:]):
    bpy.ops.wm.open_mainfile(filepath=path)
    scene = bpy.context.scene
    camera = scene.camera.data
    dof = camera.dof
    assert dof.use_dof
    for frame in ([12] if index else range(24)):
        scene.frame_set(0 if index else frame)
        t = frame * 1001/24000
        assert abs(scene.camera.location.y + (500-frame)*.01) < .00001
        assert abs(dof.focus_distance - (220+frame*6)*.01) < .00001
        assert abs(camera.lens / dof.aperture_fstop - (7+3*t)) < .0001
        deps = bpy.context.evaluated_depsgraph_get()
        proj = scene.camera.calc_matrix_camera(deps, x=200, y=100)
        assert abs(math.degrees(2*math.atan(1/proj[1][1])) - (50+10*t)) < .0001
`,
    ...files
  )
})

test("EEVEE sessions preserve Unicode part and material names through rendering and saving", async t => {
  const check = blenderTest()
  if (!check) return t.skip("Set LICHTKERN_BLENDER or install bpy to test Blender rendering")
  const { model } = await import("lichtkern")
  const dir = workspace(t)
  const scene = model({ size: [80, 60], fps: 4, background: "studio" })
  const stand = scene.group("Standfuß")
  stand.box([2, 0.5, 1], { name: "Stahl", metallic: 1 })
  stand.group("Anzeige").sphere(0.3, { name: "Automatik", y: 0.3, coat: 0.6, emission: t => 3 * t })
  stand.group("Taster").box([0.3, 0.3, 0.3], { name: "Motor", x: 0.7, y: 0.3, emission: t => 1 + t })
  await using live = await scene.blender()
  const file = join(dir, "stand.blend")
  await live.render(join(dir, "out.png"), { renderer: "eevee", frame: 2, samples: 1 })
  await live.save(file)
  check(
    `
import bpy, sys
bpy.ops.wm.open_mainfile(filepath=sys.argv[1])
for path in ["Standfuß/Stahl", "Standfuß/Anzeige/Automatik", "Standfuß/Taster/Motor"]:
    obj = bpy.data.objects[path.split("/")[-1]]
    assert obj["lichtkernPath"] == path and obj.active_material.name == path
`,
    file
  )
})
