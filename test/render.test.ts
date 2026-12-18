import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { registerHooks } from "node:module"
import { join } from "node:path"
import { api, pixels as decodePixels, run as runCLI, workspace } from "./fixture.ts"

test("rendering directly in Blender keeps Skia and browser automation unloaded", async t => {
  const root = workspace(t)
  const hook = registerHooks({
    resolve(id, context, next) {
      assert.notEqual(id, "@napi-rs/canvas")
      assert.notEqual(id, "playwright-core")
      return next(id, context)
    },
  })
  t.after(() => hook.deregister())
  const { model } = await import("lichtkern")
  const scene = model({ size: [64, 64] }).box([1, 1, 1])
  const image = await scene.render(join(root, "scene.png"), { renderer: "cycles", samples: 1 })
  assert.equal(image.renderer, "cycles")
})

test("the same frame renders identically, even with unaligned rows", t => {
  const root = workspace(t)
  const file = join(root, "scene.png")
  function render(frame: number) {
    runCLI("render", "examples/fader.ts", "--size", "301x333", "--frame", String(frame), "-o", file)
    return decodePixels(file)
  }
  const first = render(0)
  // Cycles writes variable wall times into PNG metadata. Compare actual RGBA.
  assert.equal(first.length, 301 * 333 * 4)
  assert.equal(readFileSync(file).readUInt32BE(16), 301)
  assert.ok(first.equals(render(0)))
  assert.ok(!first.equals(render(60)))
})

test("a single PNG reports the rendered pixel and its closest part", t => {
  const dir = workspace(t)
  const file = join(dir, "detail.png")
  function render(...flags: string[]) {
    return JSON.parse(
      runCLI(
        "render",
        "examples/fader.ts",
        "--size",
        "480x270",
        "--frame",
        "42",
        "--pass",
        "normal",
        "--json",
        "-o",
        file,
        ...flags
      )
    )
  }
  const { pick } = render("--pick", "240,135")
  assert.equal(pick.part.path, "Knob")
  assert.deepEqual(pick.at, [240, 135])
  const pixels = decodePixels(file)
  const i = 4 * (135 * 480 + 240)
  assert.deepEqual(pick.rgba, Array.from(pixels.subarray(i, i + 4)))
  const image = readFileSync(file)
  assert.throws(() => render("--pick", "480,135"))
  assert.throws(() => render("--pick", "480,135", "--views", "top"))
  assert.ok(image.equals(readFileSync(file)))
})

test("one ID image locates the visible parts even when the middle is occluded", t => {
  const dir = workspace(t)
  const scene = join(dir, "mask.ts"),
    file = join(dir, "mask.png")
  writeFileSync(
    scene,
    `
    import { graphic } from "${api}"
    const s=graphic({size:[64,32]})
    const panel=s.group("Panel")
    panel.rect([4,4],{name:"Hidden"})
    panel.rect([48,24],{name:"Back"})
    panel.rect([8,24],{name:"Band",opacity:.25})
    panel.rect([48,24],{name:"Clear",opacity:0})
    export default s
  `
  )
  const run = (...args: string[]) => JSON.parse(runCLI(...args, "--json"))
  const { visible } = run("render", scene, "--pass", "id", "--samples", "1", "-o", file)
  const pixels = decodePixels(file)
  const colors = new Set(new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.length / 4))
  assert.equal(colors.size, 3, "One flat RGB code per part plus a transparent background")
  assert.equal(visible.length, 2)
  const ids = run("render", scene, "--pass", "id", "--fields", "path,at", "-o", file)
  assert.deepEqual(
    ids.visible,
    visible.map(({ path, at }: { path: string; at: number[] }) => ({ path, at }))
  )
  const [back, band] = visible
  assert.deepEqual([back.path, back.area, back.pixels], ["Panel/Back", 960, [8, 4, 56, 28]])
  assert.deepEqual([band.path, band.area, band.pixels], ["Panel/Band", 192, [28, 4, 36, 28]])
  assert.deepEqual(band.at, [31, 15], "Pick the middle of a long visible strip")
  for (const part of visible) {
    const coord = part.at.join(",")
    const hit = run("inspect", scene, "--pick", coord).parts[0]
    assert.equal(hit.path, part.path)
    assert.deepEqual(hit.idRgb, part.idRgb)
    assert.match(part.source, /mask\.ts:/)
    const i = 4 * (64 * part.at[1] + part.at[0])
    assert.deepEqual([...pixels.subarray(i, i + 4)], [...part.idRgb, 255])
  }
})

test("the default ID pass picks the glass itself and leaves a hole open", t => {
  const dir = workspace(t)
  const scene = join(dir, "rings.ts"),
    file = join(dir, "id.png")
  writeFileSync(
    scene,
    `
    import { model, glass } from "${api}"
    export default model({size:[192,192],camera:{from:[0,0,6],to:[0,0,0],fov:36}})
      .box([2.9,2.9,.2],{name:"Tile"})
      .torus(1,.24,{name:"Ring",rx:90,z:.45,material:glass()})
  `
  )
  const run = (...args: string[]) => JSON.parse(runCLI(...args, "--json"))
  const { visible } = run("render", scene, "--pass", "id", "-o", file)
  const raw = decodePixels(file)
  const colors = new Set(new Uint32Array(raw.buffer, raw.byteOffset, raw.length / 4))
  assert.equal(colors.size, 3)
  assert.equal(visible.length, 2)
  assert.equal(run("inspect", scene, "--pick", "96,96").parts[0].path, "Tile")
  for (const entry of visible) {
    assert.equal(run("inspect", scene, "--pick", entry.at.join(",")).parts[0].path, entry.path)
  }
})

test("video range is half-open and uses the scene clock", t => {
  const root = workspace(t)
  const file = join(root, "scene.mp4")
  runCLI(
    "render",
    "examples/fader.ts",
    "--size",
    "320x200",
    "--frames",
    "24:33",
    "--samples",
    "1",
    "-o",
    file
  )
  const meta = JSON.parse(
    execFileSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", file], { encoding: "utf8" })
  )
  const stream = meta.streams[0]
  assert.equal(stream.nb_frames, "9")
  assert.equal(stream.r_frame_rate, "60/1")
  assert.equal(stream.color_space, "bt709")
  assert.equal(stream.width, 320)
})

test("flat art has a centered canvas, transparent background and painter's order", t => {
  const root = workspace(t)
  const file = join(root, "scene.ts")
  const output = join(root, "still.png")
  writeFileSync(
    file,
    `
    import { graphic } from "${api}"
    const art = graphic({ size: [80,60] })
    art.rect([19,20], { x: -8, color: "#ffeecd" })
    art.circle(12, { color: "#39A" })
    art.rect([20,20], { x: 8, color: "#00d4ab" })
    export default art`
  )
  runCLI("render", file, "-o", output)
  const pixels = decodePixels(output)
  const pixel = (x: number, y: number) => Array.from(pixels.subarray((y * 80 + x) * 4, (y * 80 + x) * 4 + 4))
  assert.equal(pixel(0, 0)[3], 0)
  assert.deepEqual(pixel(40, 30), [0, 212, 171, 255])
  assert.deepEqual(pixel(30, 30), [51, 153, 170, 255])
  assert.deepEqual(pixel(24, 30), [255, 238, 205, 255])
  // Half-pixel coverage is rounded when the canvas unpremultiplies RGB.
  assert.ok(pixel(22, 30).every((v, i) => Math.abs(v - [255, 238, 205, 128][i]) <= 1))
})

test("contact sheets use the same frames and show orthographic views", t => {
  const root = workspace(t)
  const file = join(root, "sheet.png")
  const render = (...args: string[]) =>
    JSON.parse(
      runCLI(
        "render",
        "examples/fader.ts",
        "-o",
        file,
        "--size",
        "96x128",
        "--samples",
        "1",
        "--json",
        ...args
      )
    )
  const pixels = () => decodePixels(file)
  const frames = render("--frames", "0,24,42,60", "--pick", "48,192")
  assert.equal(frames.frames, 4)
  assert.deepEqual(frames.size, [192, 256])
  const sheet = pixels()
  const { pick } = render("--frame", "42", "--pick", "48,64")
  assert.equal(pick.part.path, "Knob")
  assert.equal(pick.part.unit, "mm")
  assert.equal(pick.part.local.unit, "mm")
  assert.ok(Math.abs(pick.part.local.y) < 1e-5)
  assert.deepEqual(frames.pick, {
    ...pick,
    at: [48, 192],
    tile: { index: 2, frame: 42, view: "camera", at: [48, 64] },
  })
  const single = pixels()
  for (let y = 0; y < 128; y++)
    assert.deepEqual(
      sheet.subarray((y + 128) * 768, (y + 128) * 768 + 384),
      single.subarray(y * 384, (y + 1) * 384)
    )
  const back = render("--views", "camera,front,back,top", "--frame", "42", "--pick", "48,192", "--pass", "id")
  const views = pixels()
  assert.equal(back.pick.part.path, "Body")
  assert.deepEqual(back.pick.tile, { index: 2, frame: 42, view: "back", at: [48, 64] })
  const at = (192 * 192 + 48) * 4
  assert.deepEqual(back.pick.rgba, [...views.subarray(at, at + 4)])
  assert.deepEqual(back.pick.rgba, [...back.pick.part.idRgb, 255])
  assert.equal(views.length, sheet.length)
  assert.ok(!views.equals(sheet))
  assert.throws(() => render("--views", "wrong"))
  const blank = render("--frames", "0,24,42", "--pick", "144,192")
  assert.deepEqual(blank.pick, { at: [144, 192], tile: null, part: null, rgba: [0, 0, 0, 0] })
})

test("a finite lens spreads the background while keeping the focal plane sharp", t => {
  const root = workspace(t)
  const file = join(root, "scene.ts"),
    out = join(root, "image.png")
  writeFileSync(
    file,
    `
    import {model} from "${api}"
    const s = model({size:[128,64],background:"transparent",bloom:0,
      camera:{from:[0,0,4],to:[0,0,0],aperture:1}})
    s.rect([.2,.7],{x:-1,material:{unlit:true}})
    s.rect([.4,1.4],{x:2,z:-4,material:{unlit:true}})
    export default s`
  )
  runCLI("render", file, "-o", out, "--samples", "24")
  const rgba = decodePixels(out)
  const edges = (x: number) =>
    Array.from({ length: 64 }, (_, i) => rgba[4 * (128 * 32 + x + i) + 3]).filter(a => a > 0 && a < 255)
      .length
  // The reconstruction filter covers two pixels at each in-focus edge.
  assert.ok(edges(0) <= 4)
  assert.ok(edges(64) > 2 * edges(0) && edges(64) > 7)
})

test("a lens can zoom without changing the model or the camera position", t => {
  const root = workspace(t)
  const file = join(root, "zoom.ts"),
    output = join(root, "zoom.png")
  for (const lens of ["fov:smooth(58,26),aperture:t=>.08*t", "ortho:smooth(5,2.5)"]) {
    writeFileSync(
      file,
      `
      import {model,smooth} from "${api}"
      export default model({size:[128,64],fps:1,duration:2,bloom:0,background:"#000000",
        camera:{from:[0,0,5],to:[0,0,0],${lens}}})
        .rect([1,1],{color:"#ffffff",material:{unlit:true}})`
    )
    function area(i: number) {
      runCLI("render", file, "-o", output, "--frame", String(i))
      const gray = execFileSync("ffmpeg", [
        "-v",
        "error",
        "-i",
        output,
        "-f",
        "rawvideo",
        "-pix_fmt",
        "gray",
        "-",
      ])
      return gray.filter(v => v > 127).length
    }
    assert.ok(area(1) > 3 * area(0))
    const result = runCLI("export", file, "-o", join(root, "zoom.glb"), "--json")
    assert.ok(JSON.parse(result).warnings.some((v: string) => v.includes("projection")))
  }
})

test("numbered PNGs reuse the scene through a cut and match every requested pass and pick", t => {
  const dir = workspace(t)
  const scene = join(dir, "cut.ts")
  writeFileSync(
    scene,
    `
    import {film, model, graphic} from "${api}"
    const size=[123,85], fps=3
    const a=model({size,fps,duration:1,shutter:.6}).sphere(.55,{name:"Glass",x:t=>.4*t})
    const b=graphic({size,fps,duration:1}).rect([74,35],{name:"Card",color:"#bc1040",rz:t=>120*t})
    export default film({size,fps}).cut(a).cut(b)
  `
  )
  const run = (file: string, ...args: string[]) =>
    JSON.parse(runCLI("render", scene, "-o", join(dir, file), "--json", ...args))
  const names = ["id", "beauty"]
  const args = ["--pick", "61,42"]
  const result = run("{pass}-{frame}.png", "--pass", names.join(","), "--frames", "1:5", ...args)
  assert.equal(result.frames, 4)
  assert.equal(result.renderedFrames, 4)
  for (const [i, name] of names.entries()) {
    const pass = result.passes[i]
    assert.equal(pass.pass, name)
    assert.equal(pass.samples, name === "id" ? 1 : 32)
    for (const n of [1, 2, 3, 4]) {
      const one = run("one.png", "--frame", String(n), "--pass", name, ...args)
      assert.deepEqual(pass.picks[n - 1], one.pick)
      assert.ok(
        readFileSync(join(dir, "one.png")).equals(readFileSync(join(dir, name + "-00000" + n + ".png")))
      )
    }
  }
  assert.equal(run("s-{frame}.png", "--frames", "4,1").frames, 2)
  assert.ok(readFileSync(join(dir, "s-000004.png")).equals(readFileSync(join(dir, "beauty-000004.png"))))
  // The queued path without a pick must match the inspected frames.
  assert.equal(run("all-{pass}-{frame}.png", "--pass", names.join(",")).frames, 6)
  for (const name of names)
    for (const n of [1, 2, 3, 4]) {
      const image = name + "-00000" + n + ".png"
      assert.deepEqual(readFileSync(join(dir, "all-" + image)), readFileSync(join(dir, image)))
    }
})

test("a later frame cannot overwrite an input or leave a partial sequence", t => {
  const dir = workspace(t)
  const scene = join(dir, "image.ts"),
    first = join(dir, "000000.png"),
    second = join(dir, "000001.png")
  const run = (...args: string[]) => runCLI("render", scene, "-o", join(dir, "{frame}.png"), ...args)
  writeFileSync(first, "keep")
  writeFileSync(second, "source")
  const author = (shape: string) =>
    writeFileSync(
      scene,
      `
    import {graphic} from "${api}"
    export default graphic({size:[64,64],fps:2,duration:1}).${shape}
  `
    )
  author('image("000001.png",[20,20])')
  assert.throws(() => run("--frames", "0:2"), /overwrite an input/)
  assert.equal(readFileSync(second, "utf8"), "source")
  rmSync(second)
  mkdirSync(second)
  author("circle(5)")
  assert.throws(() => run("--frames", "0:2"), /directory/)
  assert.throws(() => run("--frames", "0,0"), /once|duplicate/i)
  assert.throws(() => run("--frames", "0:3"), /range|0:2|outside/i)
  assert.equal(readFileSync(first, "utf8"), "keep")
})

test("a pass set shares a scene and matches single renders, including the ID mask", t => {
  const dir = workspace(t)
  const cli = (...args: string[]) =>
    JSON.parse(
      runCLI(
        "render",
        "examples/fader.ts",
        "--json",
        "--frame",
        "56",
        "--size",
        "175x215",
        "--pick",
        "87,107",
        ...args
      )
    )
  const names = ["beauty", "normal", "depth", "id", "occlusion", "albedo", "emission", "reflection"]
  const paths = names.map(pass => join(dir, pass + ".png"))
  const result = cli("--pass", names.join(","), "-o", join(dir, "{pass}.png"))
  assert.equal(result.passes.length, names.length)
  for (const [i, name] of names.entries()) {
    const single = join(dir, "one.png")
    const expected = cli("--pass", name, "-o", single)
    const actual = result.passes[i]
    assert.equal(actual.pass, name)
    assert.equal(actual.output, paths[i])
    assert.equal(actual.samples, name === "id" ? 1 : 32)
    assert.deepEqual(actual.pick, expected.pick)
    assert.deepEqual(actual.visible, expected.visible)
    assert.ok(readFileSync(single).equals(readFileSync(paths[i])), name)
  }
  assert.ok(result.passes[3].visible.length > 0)
  assert.equal(result.frames, 1)
  assert.deepEqual(result.size, [175, 215])
})

test("pass names are checked before any file is overwritten", t => {
  const dir = workspace(t)
  const destination = join(dir, "{pass}.png")
  const before = join(dir, "beauty.png"),
    source = join(dir, "scene.ts")
  writeFileSync(before, "keep")
  const cli = (passes: string) => runCLI("render", source, "--pass", passes, "-o", destination, "--json")
  const rejects = (pattern: RegExp) => (e: Error & { stdout: string }) =>
    pattern.test(JSON.parse(e.stdout).message)
  const scene = (texture: string) =>
    writeFileSync(
      source,
      `
    import {model} from "${api}"
    export default model().box([1,1,1],${texture})
  `
    )
  scene("{}")
  assert.throws(() => cli("beauty,typo"), rejects(/typo/))
  assert.throws(() => cli("beauty,beauty"), rejects(/duplicate|once/i))
  mkdirSync(join(dir, "depth.png"))
  assert.throws(() => cli("beauty,depth"), rejects(/directory/))
  scene('{map:"normal.png"}')
  writeFileSync(join(dir, "normal.png"), "source")
  assert.throws(() => cli("beauty,normal"), rejects(/overwrite an input/))
  assert.equal(readFileSync(before, "utf8"), "keep")
  assert.equal(readFileSync(join(dir, "normal.png"), "utf8"), "source")
})

test("a bounded sequence samples only the requested mesh and keeps one framing for all poses", t => {
  const dir = workspace(t)
  const file = join(dir, "sequence.ts"),
    out = join(dir, "sheet.png"),
    log = join(dir, "poses")
  writeFileSync(
    file,
    `
    import {model} from "${api}"
    import {appendFileSync} from "node:fs"
    const s=model({size:[128,90],fps:30,duration:1})
    export default s.sequence({
      length:12,bounds:[[-2.1,-1,-1],[2.1,1,1]],
      at(index:number){
        appendFileSync(${JSON.stringify(log)},String(index)+" ")
        const x=index/4-1.32
        return {positions:[[x-.6,-.6,0],[x+.6,-.6,0],[x,.75,0]],indices:[0,1,2]}
      }
    },{fps:12,name:"Sail",color:"#fd7637"})`
  )
  function run(...args: string[]) {
    writeFileSync(log, "")
    const [command, ...flags] = args
    const event = JSON.parse(runCLI(command, file, "--json", ...flags))
    const builds = readFileSync(log, "utf8").trim().split(/\s+/).map(Number)
    return { event, builds }
  }
  const mid = run("inspect", "--frame", "15")
  assert.equal(mid.event.parts[0].path, "Sail/6")
  assert.deepEqual(mid.builds, [6])
  assert.throws(() => run("inspect", "--frame", "99"), /Command failed/)
  const late = run("inspect", "--frame", "29")
  assert.equal(late.event.parts[0].path, "Sail/11")
  assert.deepEqual(late.builds, [11])
  assert.deepEqual(mid.event.camera, late.event.camera)
  const sheet = run("render", "--frames", "0,15,29,15", "--pass", "id", "-o", out)
  assert.deepEqual(sheet.builds, [0, 6, 11])
  const all = run("export", "-o", join(dir, "all.glb"))
  assert.deepEqual(
    all.builds,
    Array.from({ length: 12 }, (_, i) => i)
  )
  const source = readFileSync(file, "utf8")
  writeFileSync(file, source.replace("fps:30", "fps:30,shutter:.9"))
  const blur = run("render", "--frame", "15", "--samples", "2", "-o", out)
  assert.deepEqual(blur.builds, [5, 6])
  writeFileSync(file, source.replace("[2.1,1,1]", "[.1,1,1]"))
  assert.throws(
    () => run("inspect", "--frame", "29"),
    error => {
      assert.match(String((error as any).stdout), /bounds.*Sail\/11/)
      return true
    }
  )
})
