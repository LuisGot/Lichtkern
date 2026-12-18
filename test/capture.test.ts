import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { api, pixels, run, workspace } from "./fixture.ts"

function assertTile(path: string) {
  const offset = (40 * 128 + 64) * 4
  const [red, green, blue] = pixels(path).subarray(offset, offset + 3)
  assert.ok(red > 150 && green > 150 && blue < 110, "the yellow tile is visible behind the HUD")
}

test(
  "browser film keeps the HUD, consumes the first input once and seeks through earlier frames",
  { skip: !process.env.LICHTKERN_CHROME, timeout: 90000 },
  t => {
    const dir = workspace(t)
    const source = join(dir, "game.ts"),
      take = join(dir, "keys.json")
    const file = join(dir, "game.html"),
      shot = join(dir, "shot.png"),
      movie = join(dir, "film.mp4")
    writeFileSync(
      source,
      `
    import { model } from "${api}"
    export default model({size:[128,80],duration:.25,fps:4,background:"#000000"})
      .box([1,1,1],{name:"Tile",unlit:true,color:"#ffff00"})
    export const play=({canvas})=>{
      const hud=document.createElement("div")
      hud.style.cssText="position:fixed;left:0;top:0;width:24px;height:24px"
      document.body.append(hud)
      let n=0
      return ({down,time})=>{
        n+=down("Space")?2:1
        hud.style.background=n===4&&time===.5?"#00ff00":"#ff0000"
      }
    }
  `
    )
    writeFileSync(take, JSON.stringify({ fps: 4, frames: [{ keys: ["Space"] }, {}, {}, {}] }))
    run("web", source, "-o", file)
    const result = JSON.parse(run("render", file, "--take", take, "--frames", "1:4", "-o", movie, "--json"))
    assert.equal(result.renderer, "babylon")
    assert.ok(["WebGPU", "WebGL"].includes(result.backend))
    assert.equal(result.frames, 3)
    assert.equal(result.fps, 4)
    const rgba = pixels(movie)
    const stride = 128 * 80 * 4
    assert.equal(rgba.length, 3 * stride)
    const color = (k: number) => rgba.subarray(k * stride + 8 * 128 * 4 + 32, k * stride + 8 * 128 * 4 + 35)
    assert.ok(color(0)[0] > 230 && color(1)[1] > 230 && color(2)[0] > 230)
    run("render", source, "--renderer", "babylon", "--take", take, "--frame", "2", "-o", shot)
    assert.equal(pixels(shot).readUInt32BE(8 * 128 * 4 + 32), 0x00ff00ff)
    const still = readFileSync(shot)
    assertTile(shot)
    writeFileSync(take, JSON.stringify({ fps: 4, frames: [null] }))
    assert.throws(() => run("render", file, "--take", take, "-o", shot), /Invalid input at frame 0/)
    assert.deepEqual(readFileSync(shot), still)
  }
)

test("a backend only applies to a browser recording", () => {
  for (const flags of [
    ["--backend", "webgl"],
    ["--renderer", "babylon", "--backend", "gpu"],
  ])
    assert.throws(() => run("render", "scene.ts", "-o", "shot.png", ...flags), /Use --backend/)
})

test(
  "an explicit WebGPU recording refuses a fallback before the first input",
  { skip: !process.env.LICHTKERN_CHROME },
  async t => {
    const { capture } = await import("lichtkern/capture")
    const dir = workspace(t)
    const source = join(dir, "page.html")
    writeFileSync(
      source,
      `<script>window.lichtkern = {
      engine: { name: "WebGL" }, options: { size: [80,80], fps: 24, frames: 1 },
      step() { throw Error("Controller advanced") }
    }</script>`
    )
    await assert.rejects(capture(source, join(dir, "shot.png"), { backend: "webgpu" }), /webgpu.*WebGL/)
  }
)

test(
  "Node can switch an authored model to Babylon without a second scene",
  {
    skip: !process.env.LICHTKERN_CHROME,
    timeout: 60000,
  },
  async t => {
    const { model } = await import("lichtkern")
    const dir = workspace(t)
    const scene = model({ size: [128, 80] }).box([1, 1, 1], { name: "Tile", unlit: true, color: "#ffff00" })
    const png = join(dir, "card.png")
    const result = await scene.render(png, { renderer: "babylon", backend: "webgl", pick: [64, 40] })
    assert.equal(result.backend, "WebGL")
    assert.equal(result.renderer, "babylon")
    assert.equal(result.pick?.part?.path, "Tile")
    assert.deepEqual(result.pick?.rgba, [...pixels(png).subarray((40 * 128 + 64) * 4, (40 * 128 + 65) * 4)])
    assertTile(png)
    await assert.rejects(
      scene.render(png, { renderer: "babylon", take: { fps: 1, frames: [{}] } }),
      /controller or a recorded camera/
    )
    assertTile(png)
  }
)

test(
  "one browser build keeps a playable page and captures a poster outside the movie interval",
  {
    skip: !process.env.LICHTKERN_CHROME,
    timeout: 90000,
  },
  t => {
    const dir = workspace(t)
    const source = join(dir, "input.ts"),
      variation = join(dir, "finish.ts"),
      take = join(dir, "input.json"),
      page = join(dir, "play.html")
    const frame = join(dir, "poster.png"),
      movie = join(dir, "play.mp4")
    writeFileSync(
      source,
      `
    import {model} from "${api}"
    export default model({size:[128,80],duration:.25,fps:4}).box([1,1,1],{name:"Tile"})
    export const play=({set})=>{
      const overlay=document.createElement("div")
      overlay.style.cssText="position:fixed;inset:0;"
      document.body.append(overlay)
      // Both outputs depend on the input before the in-point.
      let downAtStart=false
      return ({down,time})=>{
        if(!time)downAtStart=down("KeyA")
        set("Tile",{x:time===.75?0:3})
        overlay.style.background=downAtStart?(time===.75?"#00ff00":"#ff0000"):"#0000ff"
      }
    }
  `
    )
    writeFileSync(
      variation,
      `
      import {shot} from "${api}"
      export default shot("input.ts",{parts:{Tile:{color:"#ffd134"}}})
    `
    )
    writeFileSync(take, JSON.stringify({ fps: 4, frames: [{ keys: ["KeyA"] }, {}, {}, {}] }))
    const results = JSON.parse(
      run(
        "build",
        variation,
        frame,
        page,
        movie,
        "--renderer",
        "babylon",
        "--backend",
        "webgl",
        "--take",
        take,
        "--frames",
        "1:3",
        "--frame",
        "3",
        "--pick",
        "64,40",
        "--fields",
        "path,source,overrides",
        "--json"
      )
    )
    assert.deepEqual(
      results.map((r: { output: string }) => r.output),
      [frame, page, movie]
    )
    assert.equal(results[2].frames, 2)
    assert.equal(results[0].frames, 1)
    assert.equal(results[2].renderer, "babylon")
    assert.equal(results[2].backend, "WebGL")
    assert.equal(results[0].backend, "WebGL")
    assert.equal(results[2].pick, undefined)
    assert.equal(results[0].pick.part.path, "Tile")
    assert.match(results[0].pick.part.source, /^input\.ts:\d+:\d+$/)
    assert.deepEqual(Object.keys(results[0].pick.part).sort(), ["overrides", "path", "source"])
    const [paint] = results[0].pick.part.overrides
    assert.match(paint.source, /^finish\.ts:\d+:\d+$/)
    assert.deepEqual(paint.fields, ["color"])
    assert.ok(!readFileSync(page, "utf8").includes(dir))
    // Report the visible overlay and the geometry behind it from the very same frame.
    assert.deepEqual(results[0].pick.rgba, [0, 255, 0, 255])
    assert.equal(pixels(frame).readUInt32BE(), 0x00ff00ff)
    assert.ok(pixels(movie)[0] > 230)
    const still = JSON.parse(run("render", page, "--frame", "0", "-o", frame, "--pick", "64,40", "--json"))
    assert.deepEqual(still.pick, { at: [64, 40], part: null, rgba: [0, 0, 255, 255] })
    assert.equal(pixels(frame).readUInt32BE(), 0x0000ffff)
    const previous = readFileSync(frame)
    assert.throws(() => run("render", page, "--pick", "128,0", "-o", frame), /outside/)
    assert.deepEqual(readFileSync(frame), previous)
    assert.throws(
      () => run("build", source, frame, join(dir, "second.png"), "--renderer", "babylon"),
      /at most one PNG/
    )
    assert.deepEqual(readFileSync(frame), previous)
  }
)

test(
  "every video frame pairs the current 3D pose with the current overlay",
  {
    skip: !process.env.LICHTKERN_CHROME,
    timeout: 90000,
  },
  t => {
    const dir = workspace(t)
    const source = join(dir, "counter.ts"),
      movie = join(dir, "counter.mp4")
    writeFileSync(
      source,
      `
    import {model} from "${api}"
    export default model({size:[96,54],duration:1,fps:30,background:"#000"})
       .box([1,1,1],{name:"Signal",color:"#ffff00",unlit:true})
    export const play=({set})=>{
      const flag=document.createElement("div")
      flag.style.cssText="position:fixed;left:0;top:0;width:20px;height:20px"
      document.body.append(flag)
      return ({time})=>{
        const on=Math.round(30*time)%2===0
        set("Signal",{visible:on})
        flag.style.background=on?"yellow":"black"
      }
    }
  `
    )
    run("render", source, "--renderer", "babylon", "-o", movie)
    const data = pixels(movie)
    assert.equal(data.length, 30 * 96 * 54 * 4)
    for (let i = 0; i < 30; i++) {
      for (const at of [8 * 96 + 8, 27 * 96 + 48]) {
        const channel = data[(i * 54 * 96 + at) * 4]
        assert.ok(i % 2 ? channel < 40 : channel > 150, `Frame ${i} at ${at} has red ${channel}`)
      }
    }
  }
)
