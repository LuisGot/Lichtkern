import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, sep } from "node:path"
import { gunzipSync } from "node:zlib"
import { glbJSON, api, run, workspace } from "./fixture.ts"

test("release binaries and the embedded player omit the builder's home directory", () => {
  const local = homedir() + sep
  for (const path of [`dist/${process.platform}-${process.arch}.node`, "dist/wasm/core_bg.wasm"]) {
    assert.equal(readFileSync(path).includes(local), false, path)
  }
  for (const page of ["dist/babylon.html", "dist/babylon.js", "dist/compact.js"])
    assert.equal(readFileSync(page).includes(local), false)
})

test("the web scene contains GPU-ready geometry, outlines and image maps without host paths", t => {
  const dir = workspace(t)
  const tile = join(dir, "paint.png")
  run("render", "examples/fader.ts", "-o", tile, "--size", "64x64")
  const file = join(dir, "ball.ts")
  writeFileSync(
    file,
    `
    import { model, metal, shot } from "${api}"
    const ball = model({unit:"mm"}).sphere(18,{name:"Bee", material:{...metal(),map:"paint.png"}})
    const view = model().place(ball,{name:"Mark"}).text("Sun",{size:.03,depth:.002})
    export default shot(view,{parts:{Mark:{roughness:.36}}})
  `
  )
  const output = join(dir, "game.html")
  run("web", file, "-o", output)
  const html = readFileSync(output, "utf8")
  assert.match(html, /<canvas/)
  assert.match(html, /WebGPU/)
  assert.doesNotMatch(html, /<script[^>]*\ssrc=/)
  assert.ok(!html.includes(dir))
  const scene = html.match(/<script id="scene"[^>]*>([^<]+)<\/script>/)![1]
  assert.ok(!gunzipSync(Buffer.from(scene, "base64")).includes("ball.ts"))
})

test("a recorded controller moves just its named part and can drive the camera", t => {
  const dir = workspace(t)
  const file = join(dir, "play.ts")
  writeFileSync(
    file,
    `
    import { model, replay, type Play } from "${api}"
    const s = model({fps:10,duration:1})
      .box([1,1,1],{name:"Cart"}).sphere(.1,{name:"Stone",x:-2})
    export const play: Play = ({set,look})=>{
      let x=0,glow=0
      return ({down,pressed,dt})=>{
        if (down("KeyD")) x+=dt*2
        if (pressed("KeyD")) glow++
        set("Cart",{x,emission:glow})
        look([x,0,4],[x,0,0])
      }
    }
    export default replay(s,play,t=>({keys:t>=.2&&t<.6 ? ["KeyD"] : []}))
    if(s.children[0].transform.x!==undefined) throw Error("Source model changed")
  `
  )
  const result = JSON.parse(run("inspect", file, "--frame", "8", "--pick", "640,360", "--json"))
  assert.equal(result.parts.length, 1)
  assert.ok(Math.abs((result.parts[0].min[0] + result.parts[0].max[0]) / 2 - 0.8) < 1e-5)
  assert.equal(result.parts[0].material.emission, 1)
  {
    const output = join(dir, "cart.html")
    run("web", file, "-o", output)
    const html = readFileSync(output, "utf8")
    assert.ok(!html.includes(dir))
    assert.ok(html.includes("KeyD") && html.includes("lichtkernPlay"))
    assert.ok(!html.includes("__CONTROL__"))
  }
})

test("a replay animates light pose and power without rewriting the setup", async () => {
  const { model, replay } = await import("../dist/index.js")
  const base = model({ fps: 4, duration: 1 })
    .sphere(1)
    .light([0, 2, 1], { to: [0, 0, 0], power: 1 })
  const s = replay(
    base,
    ({ light }) =>
      ({ time }) =>
        light(0, {
          position: [0, 2, 1 + time],
          to: [time, 0, 0],
          power: 1 + time * 2,
        })
  )
  assert.equal(base.lights[0].power, 1)
  assert.deepEqual(s.lights[0].power, {
    keys: [
      [0, 1],
      [0.25, 1.5],
      [0.5, 2],
      [0.75, 2.5],
      [1, 3],
    ],
    ease: "linear",
  })
  const { position, to } = s.lights[0]
  assert.ok(Array.isArray(position) && Array.isArray(to))
  assert.deepEqual(position.slice(0, 2), [0, 2])
  assert.deepEqual((to[0] as import("../dist/index.js").Track).keys[3], [0.75, 0.75])
})

test("one recorded input stream sets the duration and pose for inspection, film and editable models", t => {
  const dir = workspace(t)
  const file = join(dir, "input.ts"),
    take = join(dir, "take.json")
  writeFileSync(
    file,
    `
    import { model, type Play } from "${api}"
    export default model().box([.25,.25,.25],{name:"Block"})
    export const play:Play=({set})=>{
      let p=0
      return ({down,pressed,released,pointer,text,dt})=>{
        if(pressed("KeyD"))p+=1
        if(down("KeyD"))p+=dt
        if(released("KeyD"))p+=2
        if(text==="ö")p+=3
        if(pointer.down)p+=pointer.x
        set("Block",{x:p})
      }
    }
  `
  )
  const keys = ["KeyD"]
  writeFileSync(
    take,
    JSON.stringify({
      fps: 10,
      frames: [{}, { keys }, { keys, text: "ö" }, { pointer: { x: 0.5, y: 0.25, down: true } }, {}],
    })
  )
  const cli = (cmd: string, ...args: string[]) =>
    JSON.parse(run(cmd, file, "--take", take, "--json", ...args))
  assert.equal(cli("inspect").frames, 5)
  const path = join(dir, "still.glb")
  cli("export", "-o", path, "--frame", "3")
  const data = readFileSync(path)
  const doc = glbJSON(data)
  assert.ok(Math.abs(doc.nodes[0].translation[0] - 6.7) < 1e-5)
  assert.equal(cli("render", "-o", join(dir, "run.mp4"), "--size", "96x54", "--samples", "1").frames, 5)
  writeFileSync(take, JSON.stringify({ fps: 10, frames: [{}, { keys: "KeyD" }] }))
  assert.throws(
    () => cli("inspect"),
    (e: Error & { stdout: string }) => /frame 1/.test(e.stdout)
  )
})

test("replay preserves key order and layout through simultaneous presses and fast retyping", async () => {
  const { model, replay } = await import("../dist/index.js")
  const out: unknown[] = []
  const scene = model().sphere(1)
  const umlaut = { code: "Semicolon", key: "ö" }
  const letter = { code: "KeyY", key: "z" }
  const frames = [
    { presses: [umlaut] },
    { keys: ["Semicolon"], text: "öö" },
    { presses: [umlaut, letter, umlaut] },
    {
      presses: [
        { code: "Backspace", key: "Backspace" },
        { code: "Enter", key: "Enter" },
      ],
    },
    {},
  ]
  replay(
    scene,
    () =>
      ({ text, presses, down, pressed, released }) => {
        out.push([text, presses, down(umlaut.code), pressed(umlaut.code), released(umlaut.code)])
      },
    { fps: 30, frames }
  )
  assert.deepEqual(out, [
    ["ö", [umlaut], true, true, false],
    ["öö", [], true, false, false],
    ["özö", [umlaut, letter, umlaut], true, true, false],
    ["\b\n", frames[3].presses, false, false, true],
    ["", [], false, false, false],
  ])
  assert.throws(
    () => replay(scene, () => () => {}, { fps: 30, frames: [{ presses: [{ code: "KeyA" } as any] }] }),
    /frame 0/
  )
})

test("a camera take turns a free view into a shot without a controller", t => {
  const dir = workspace(t)
  const file = join(dir, "room.ts"),
    take = join(dir, "walk.json")
  writeFileSync(
    file,
    `
    import { model } from "${api}"
    export default model({size:[160,120],fps:10,duration:.2,camera:{fov:48,aperture:.1}})
      .box([1,1,1],{name:"Tile",x:t=>t})
  `
  )
  const pose = (x: number) => ({ from: [x, 1, 6], to: [x, 0, 0], focus: 5 + x })
  const frames = [0, 0, 0.25, 0.5].map(x => ({ camera: pose(x) }))
  writeFileSync(take, JSON.stringify({ fps: 10, frames }))
  const cli = (...args: string[]) => JSON.parse(run("inspect", file, "--take", take, "--json", ...args))
  const view = cli("--frame", "3")
  assert.equal(view.frames, 4)
  assert.deepEqual(view.camera, { ...pose(0.5), fov: 48, aperture: Math.fround(0.1) })
  assert.ok(Math.abs(view.parts[0].min[0] + 0.3) < 1e-6)
  assert.deepEqual(cli("--frame", "1").camera.from, [0, 1, 6])
  writeFileSync(take, JSON.stringify({ fps: 10, frames: [frames[0], { camera: { ...pose(0), to: [1] } }] }))
  assert.throws(
    () => cli(),
    (e: Error & { stdout: string }) => /camera.*frame 1/i.test(e.stdout)
  )
  writeFileSync(take, JSON.stringify({ fps: 10, frames: [{ keys: ["KeyD"] }] }))
  assert.throws(
    () => cli(),
    (e: Error & { stdout: string }) => /play/.test(e.stdout)
  )
})

test("the native scene compiler resolves assets relative to each scene without changing the working directory", async t => {
  const dir = workspace(t)
  const { model } = await import("lichtkern")
  const { encode } = await import("../dist/loader.js")
  const { kernel } = await import("../dist/kernel.js")
  const { createCanvas } = await import("@napi-rs/canvas")
  const here = process.cwd()
  const scene = model().box([1, 1, 1], { material: { map: "local.png" } })
  const src = () => encode({ scene, frame: 0 }, dir)
  assert.throws(() => kernel().compile("inspect", src()), /local.png/)
  writeFileSync(join(dir, "local.png"), createCanvas(2, 2).toBuffer("image/png"))
  assert.equal(JSON.parse(kernel().compile("inspect", src())).parts.length, 1)
  assert.equal(process.cwd(), here)
})

test("a finish variation keeps the base controller for a take, a live game and a baked viewer", t => {
  const dir = workspace(t)
  const base = join(dir, "game.ts"),
    variant = join(dir, "orange.ts")
  const take = join(dir, "take.json")
  writeFileSync(
    base,
    `
    import {model} from "${api}"
    export default model().box([1,1,1],{name:"Tile"})
    export const play=({set})=>({down})=>set("Tile",{x:down("Space")?1:0})
  `
  )
  writeFileSync(
    variant,
    `
    import {shot} from "${api}"
    export default shot("game.ts",{parts:{Tile:{color:"#ffa515"}}})
  `
  )
  writeFileSync(take, JSON.stringify({ fps: 2, frames: [{}, { keys: ["Space"] }] }))
  const { parts } = JSON.parse(
    run("inspect", variant, "--take", take, "--frame", "1", "--find", "Tile", "--json")
  )
  assert.equal(parts[0].local.x, 1)
  assert.equal(parts[0].material.color, "#ffa515")
  assert.match(parts[0].source, /game\.ts:/)
  assert.ok(parts[0].overrides.some((p: { source: string }) => p.source.includes("orange.ts")))
  const html = join(dir, "play.html")
  run("web", variant, "-o", html)
  assert.ok(readFileSync(html, "utf8").includes('"recordable":true'))
  run("web", variant, "--take", take, "-o", html)
  assert.ok(readFileSync(html, "utf8").includes('"recordable":false'))
})
