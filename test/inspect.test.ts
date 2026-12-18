import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { api, run as runCLI, workspace } from "./fixture.ts"

function install(dir: string) {
  writeFileSync(join(dir, "package.json"), '{"type":"module"}')
  const local = join(dir, "node_modules", "lichtkern")
  cpSync("dist", join(local, "dist"), { recursive: true })
  cpSync("package.json", join(local, "package.json"))
  return local
}

test("inspect resolves hierarchical transforms and motion at a requested frame", () => {
  const view = (frame: number) =>
    JSON.parse(runCLI("inspect", "test/slider.ts", "--frame", String(frame), "--json"))
  const initial = view(0)
  assert.equal(initial.unit, "mm")
  assert.match(initial.parts[1].source, /test[\\/]slider\.ts:6:\d+$/)
  assert.equal(initial.frames, 60)
  assert.deepEqual(
    initial.parts.map((p: any) => p.path),
    ["Control/Base", "Control/Knob"]
  )
  assert.deepEqual(initial.parts[1].min, [-3, -17, 2])
  assert.deepEqual(view(15).parts[1].min, [-3, -2, 2])
  assert.deepEqual(view(30).parts[1].max, [7, 17, 6])
})

test("a loose scene can use the CLI's library without its own installation", t => {
  const dir = workspace(t)
  const file = join(dir, "card.ts")
  writeFileSync(
    join(dir, "mark.ts"),
    `import { graphic } from "lichtkern"
export const mark=graphic({size:[128,128]}).rect([30,30],{name:"Tile"})`
  )
  writeFileSync(
    file,
    `import {mark} from "./mark.ts"
import {cornerPin} from "lichtkern/track"
import {capture} from "lichtkern/capture"
if(typeof cornerPin!=="function" || typeof capture!=="function") throw Error("missing subpath")
export default mark`
  )
  const run = (...args: string[]) => JSON.parse(runCLI(args[0], file, ...args.slice(1), "--json"))
  const part = run("inspect").parts[0]
  assert.equal(part.path, "Tile")
  assert.match(part.source, /mark\.ts:2:/)
  writeFileSync(
    file,
    `import {mark} from "./mark.ts"
export default mark
export const play=({set})=>({time})=>set("Tile",{x:Math.sin(time)})`
  )
  const web = join(dir, "card.html")
  run("web", "-o", web)
  assert.match(readFileSync(web, "utf8"), /globalThis\.lichtkernPlay/)
})

test("inspect finds source lines in a separate project installation", t => {
  const dir = workspace(t)
  const local = install(dir)
  const source = join(dir, "local.ts")
  writeFileSync(join(local, "dist/index.js"), '\nexport const label="Installed"\n', { flag: "a" })
  writeFileSync(
    source,
    `import { graphic, label } from "lichtkern"
export default graphic().rect([10,10],{name:label})
`
  )
  const view = JSON.parse(runCLI("inspect", source, "--json"))
  assert.equal(view.parts[0].path, "Installed")
  assert.match(view.parts[0].source, /local\.ts:2:\d+$/)
  rmSync(join(local, "dist/index.js"))
  const broken = spawnSync(process.execPath, ["dist/cli.js", "inspect", source, "--json"], {
    encoding: "utf8",
  })
  assert.notEqual(broken.status, 0)
  assert.match(JSON.parse(broken.stdout).message, /Cannot find module .*index\.js/)
})

test("inspect addresses a pixel on a review sheet without rendering the other tiles", () => {
  const inspect = (...args: string[]) =>
    JSON.parse(runCLI("inspect", "examples/fader.ts", "--json", "--size", "96x128", ...args))
  const frames = inspect("--frames", "0,24,42", "--pick", "48,192")
  assert.equal(frames.frame, 42)
  assert.deepEqual(frames.tile, { index: 2, frame: 42, view: "camera", at: [48, 64] })
  assert.deepEqual(frames.parts, inspect("--frame", "42", "--pick", "48,64").parts)
  assert.equal(frames.parts[0].path, "Knob")
  const back = inspect("--views", "camera,front,back", "--frame", "42", "--pick", "48,192")
  assert.equal(back.tile.view, "back")
  assert.equal(back.parts[0].path, "Body")
  assert.ok(back.camera.ortho > 0)
  const blank = inspect("--frames", "0,24,42", "--pick", "144,192")
  assert.equal(blank.tile, null)
  assert.deepEqual(blank.parts, [])
  assert.throws(() => inspect("--frames", "0,24,42", "--pick", "192,192"))
  assert.throws(() => inspect("--views", "camera,front,back"))
})

test("picking honors the covered side of a shared edge", t => {
  const dir = workspace(t)
  const scene = join(dir, "edge.ts")
  writeFileSync(
    scene,
    `
    import { graphic } from "${api}"
    export default graphic({size:[128,64]})
      .rect([32,32],{name:"Left",x:-15.499})
      .rect([32,32],{name:"Right",x:16.501})
  `
  )
  const inspect = (...args: string[]) => JSON.parse(runCLI("inspect", scene, "--json", ...args))
  const { unit, parts } = inspect("--pick", "64,31")
  assert.equal(unit, "px")
  assert.deepEqual(
    parts.map((p: any) => p.path),
    ["Right"]
  )
  assert.equal(inspect("--size", "256x128").unit, "px")
  assert.equal(inspect("--frames", "0,0,0", "--pick", "192,96").unit, "px")
})

test("a translated perspective camera picks within a hundredth of a pixel", t => {
  const dir = workspace(t)
  const scene = join(dir, "meter.ts")
  writeFileSync(
    scene,
    `
    import { model } from "${api}"
    export default model({size:[1600,1200],camera:{from:[1400,300,1200],to:[1400,300,0],fov:18}})
      .box([400,400,2],{name:"Face",x:1400,y:300,z:-1})
  `
  )
  const { parts } = JSON.parse(runCLI("inspect", scene, "--pick", "927,834", "--json"))
  const [x, y, z] = parts[0].hit
  const pixels = 600 / (1200 * Math.tan(Math.PI / 20))
  assert.ok(Math.abs((x - 1400) * pixels - 127.5) < 0.01)
  assert.ok(Math.abs((300 - y) * pixels - 234.5) < 0.01)
  assert.ok(Math.abs(z) < 0.001)
})

test("inspect maps pixels back to geometry and reports the edges of a crop", t => {
  const root = workspace(t)
  const file = join(root, "scene.ts")
  writeFileSync(
    file,
    `
    import { graphic } from "${api}"
    export default graphic({size:[200,100]})
      .rect([200,100], {name:"Paper"})
      .circle(20, { name:"Ink", x:90, y:10 })
      .rect([10,10], {name:"Hidden", x:180})`
  )
  const inspect = (...args: string[]) => JSON.parse(runCLI("inspect", file, "--json", ...args))
  const { parts } = inspect()
  assert.deepEqual(
    parts.map((p: any) => p.framing),
    ["inside", "cropped", "outside"]
  )
  assert.deepEqual(parts[1].pixels, [170, 20, 210, 60])
  assert.deepEqual(
    inspect("--pick", "190,40").parts.map((p: any) => p.path),
    ["Ink", "Paper"]
  )
  assert.deepEqual(
    inspect("--pick", "170,20").parts.map((p: any) => p.path),
    ["Paper"]
  )
  assert.deepEqual(inspect("--size", "400x200").parts[1].pixels, [340, 40, 420, 120])
})

test("picking a perspective scene returns surfaces in depth order", t => {
  const root = workspace(t)
  const file = join(root, "scene.ts")
  writeFileSync(
    file,
    `
    import { model } from "${api}"
    const s = model({size:[101,101],camera:{from:[0,0,10],to:[0,0,0]}})
    s.group("Focus").box([1,1,1],{ name:"Near", z:3, color:"#1749d3", material:{metallic:.75} }).box([2,2,2],{name:"Far"})
    s.box([2,2,2],{name:"Behind camera", z:20})
    export default s`
  )
  const { parts } = JSON.parse(runCLI("inspect", file, "--json", "--pick", "50,50"))
  assert.deepEqual(
    parts.map((p: any) => p.path),
    ["Focus/Near", "Focus/Far"]
  )
  assert.ok(Math.abs(parts[0].hit[2] - 3.5) < 0.0001)
  assert.equal(parts[0].material.color, "#1749d3")
  assert.equal(parts[0].material.metallic, 0.75)
  assert.ok(parts[0].normal[2] > 0.9999)
  assert.ok(parts[0].uv.every((v: number) => Math.abs(v - 0.5) < 1e-5))
  assert.ok(parts[0].source.startsWith(realpathSync(file) + ":4:"))
})

test("JSON commands isolate logs and identify the source of invalid geometry", t => {
  const root = workspace(t)
  const file = join(root, "broken.ts")
  const input = (edge: number) =>
    writeFileSync(
      file,
      `
    import {model} from "${api}"
    console.log("assembling")
    export default model().box([2,4,8],{name:"Shoe",bevel:${edge}})`
    )
  const run = () => runCLI("inspect", file, "--json")
  input(0.2)
  assert.equal(JSON.parse(run()).parts[0].path, "Shoe")
  input(1.5)
  assert.throws(run, (e: any) => {
    const event = JSON.parse(e.stdout)
    assert.equal(event.event, "error")
    assert.match(event.message, /Shoe/)
    assert.match(event.message, /broken\.ts:4:/)
    assert.match(event.message, /bevel/i)
    return true
  })
})

test("generated particles link back to the scene that mounted them", t => {
  const dir = workspace(t)
  const file = join(dir, "spray.ts")
  writeFileSync(
    file,
    `import { model, particles } from "${api}"
const scene = model()
particles(2).mount(scene, "Spray", {})
export default scene`
  )
  const { parts } = JSON.parse(runCLI("inspect", file, "--json"))
  assert.equal(parts.length, 2)
  for (const part of parts) assert.ok(part.source.startsWith(realpathSync(file) + ":3:"), part.source)
})

test("find reads local controls and the original frame without reframing a part", () => {
  function inspect(...args: string[]) {
    return JSON.parse(runCLI("inspect", "test/slider.ts", "--json", "--frame", "30", ...args))
  }
  const whole = inspect()
  const filtered = inspect("--find", "rol/kN")
  assert.equal(filtered.parts.length, 1)
  const { local, material, unit, ...knob } = filtered.parts[0]
  assert.equal(unit, "mm")
  assert.equal(local.unit, "mm")
  assert.deepEqual(knob, whole.parts[1])
  assert.deepEqual(filtered.camera, whole.camera)
  assert.equal(filtered.triangles, knob.triangles)
  assert.equal(local.x, 0)
  assert.equal(local.y, 15)
  assert.equal(local.z, 4)
  assert.deepEqual(local.scale, [1, 1, 1])
  assert.equal(material.metallic, 0)
  assert.equal(inspect("--find", "BASE").parts[0].material.metallic, 1)
  assert.deepEqual(inspect("--find", "Missing").parts, [])
  const brief = inspect("--find", "knob", "--fields", "path,local")
  assert.deepEqual(brief.parts, [{ path: knob.path, local }])
  assert.deepEqual(inspect("--fields", "path,local,material").parts[1], { path: knob.path, local, material })
  assert.deepEqual(brief.camera, whole.camera)
  assert.deepEqual(
    inspect("--fields", "path").parts,
    whole.parts.map(({ path }: { path: string }) => ({ path }))
  )
  for (const field of ["", "colro", "path,,local", "constructor", "__proto__"])
    assert.throws(
      () => inspect("--fields", field),
      (e: any) => /fields/.test(JSON.parse(e.stdout).message)
    )
  assert.throws(
    () => inspect("--find", "  "),
    (e: any) => /--find/.test(JSON.parse(e.stdout).message)
  )
})

test("a pick traces only the shot declarations that still set the finish", t => {
  const dir = workspace(t)
  install(dir)
  const file = join(dir, "cover.ts")
  writeFileSync(
    join(dir, "form.ts"),
    `import {model} from "lichtkern"
const s=model({size:[64,64],camera:{from:[0,0,4],to:[0,0,0],ortho:2}})
s.group("Rack").box([1,1,1],{name:"Tile"})
s.sphere(.1,{name:"Dot",x:.8})
export default s
`
  )
  writeFileSync(
    join(dir, "finish.ts"),
    `import {shot} from "lichtkern"
import s from "./form.ts"
export default shot(s,{parts:{Rack:{color:"#178cae",roughness:.18}}})
`
  )
  writeFileSync(
    file,
    `import {shot} from "lichtkern"
export default shot("finish.ts",{parts:{"Rack/Tile":{x:.05,color:"#bd4517"}}})
`
  )
  const inspect = (...args: string[]) => JSON.parse(runCLI("inspect", file, "--json", ...args)).parts[0]
  const tile = inspect("--pick", "32,32")
  assert.match(tile.source, /form\.ts:3:\d+$/)
  assert.equal(tile.material.color, "#bd4517")
  const [base, last] = tile.overrides
  assert.match(base.source, /finish\.ts:3:\d+$/)
  assert.deepEqual(base.fields, ["roughness"])
  assert.match(last.source, /cover\.ts:2:\d+$/)
  assert.deepEqual(last.fields.slice().sort(), ["color", "x"])
  assert.deepEqual(inspect("--find", "Tile").overrides, tile.overrides)
  assert.equal(inspect("--find", "Dot").overrides, undefined)
  assert.match(runCLI("inspect", file, "--find", "Tile"), /cover\.ts:2:\d+/)
  const glb = join(dir, "cover.glb")
  runCLI("export", file, "-o", glb)
  assert.equal(readFileSync(glb).includes("cover.ts"), false)
  for (const [field, bad] of [
    ["shader", "color = brokenPaint;"],
    ["color", "nevergreen"],
  ]) {
    writeFileSync(
      file,
      `import {shot} from "lichtkern"
export default shot("form.ts",{parts:{Rack:{${field}:${JSON.stringify(bad)}}}})
`
    )
    const result = spawnSync(process.execPath, ["dist/cli.js", "render", file, "-o", join(dir, "view.png")], {
      encoding: "utf8",
    })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /Rack\/Tile.*cover\.ts:2:\d+/)
  }
})
