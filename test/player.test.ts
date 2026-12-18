import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { chromium } from "playwright-core"
import type { GlowLayer } from "@babylonjs/core/Layers/glowLayer.js"
import type { PBRMaterial } from "@babylonjs/core/Materials/PBR/pbrMaterial.js"
import { api as library, run, workspace, type Runtime } from "./fixture.ts"

const executablePath = process.env.LICHTKERN_CHROME

async function offline(t: TestContext) {
  // A lost GPU process must not take the remaining tests down with it.
  const browser = await chromium.launch({ executablePath, args: process.env.LICHTKERN_FLAGS?.split(" ") })
  const errors: string[] = []
  t.after(async () => {
    await browser.close()
    assert.deepEqual(errors, [])
  })
  const page = await browser.newPage({ offline: true })
  page.on("pageerror", e => errors.push(e.message))
  page.on("console", m => {
    if (m.type() === "error") errors.push(m.text())
  })
  page.on("request", r => {
    if (/^https?:/.test(r.url())) errors.push(r.url())
  })
  return { page, errors }
}

test(
  "Babylon keeps frame numbers, source hits and pixel colors on WebGPU and WebGL",
  { skip: !executablePath, timeout: 90000 },
  async t => {
    const dir = workspace(t)
    const html = join(dir, "fader.html")
    run("web", "examples/fader.ts", "-o", html, "--renderer", "babylon", "--frame", "42")
    assert.ok(!readFileSync(html, "utf8").includes(process.cwd()))
    const { page } = await offline(t)
    for (const api of ["WebGPU", "WebGL"]) {
      await page.goto("about:blank")
      await page.goto(pathToFileURL(html).href + "#paused," + api.toLowerCase())
      const data = await page.evaluate(async () => {
        const a = (await window.lichtkern) as Runtime
        const knob = a.scene.getMeshByName("Knob")!
        const [u, v] = a.project([0, 0, 10])!
        const pixel = [Math.round(u), Math.round(v)] as const
        const before = await a.inspect(...pixel)
        a.render(0)
        const low = knob.position.y
        a.render(60)
        const high = knob.position.y
        a.render(42)
        a.set("Knob", { color: "#dd1416" })
        const after = await a.inspect(...pixel)
        const ready = a.finish()
        await ready
        const bitmap = await createImageBitmap(await a.capture())
        const ctx = new OffscreenCanvas(1, 1).getContext("2d")!
        ctx.drawImage(bitmap, ...pixel, 1, 1, 0, 0, 1, 1)
        bitmap.close()
        return {
          api: a.engine.name,
          promise: ready instanceof Promise,
          before,
          low,
          high,
          after,
          captured: [...ctx.getImageData(0, 0, 1, 1).data],
        }
      })
      assert.equal(data.api, api)
      assert.equal(data.promise, true)
      assert.ok(Math.abs(data.low + 0.029) < 1e-6 && Math.abs(data.high - 0.029) < 1e-6)
      assert.equal(data.before.part?.path, "Knob")
      assert.match(data.before.part?.source ?? "", /^fader\.ts:\d+:\d+$/)
      assert.deepEqual(data.after.part, data.before.part)
      assert.ok(data.after.rgba[0] > data.after.rgba[2] + 64)
      assert.deepEqual(data.captured, data.after.rgba)
      assert.notDeepEqual(data.after.rgba, data.before.rgba)
    }
  }
)

test(
  "WebGPU can fall back before a game starts, then reports failures without replaying input",
  { skip: !executablePath, timeout: 30000 },
  async t => {
    const dir = workspace(t)
    const source = join(dir, "error.ts"),
      html = join(dir, "error.html")
    writeFileSync(
      source,
      `
      import { model } from "lichtkern"
      export default model({size:[128,96]}).box([1,1,1])
      export const play=()=>{
        const signal=()=>window.dispatchEvent(new Event("pressure"))
        if(location.search==="?frame") return signal
        signal()
        return ()=>{}
      }
    `
    )
    run("web", source, "-o", html)
    const { page } = await offline(t)
    await page.addInitScript(() => {
      if (location.search === "?unavailable") {
        navigator.gpu.requestAdapter = async () => null
        return
      }
      // Exercise the browser's real error channel without exhausting GPU memory.
      const request = GPUAdapter.prototype.requestDevice
      GPUAdapter.prototype.requestDevice = async function (options) {
        const device = await request.call(this, options)
        const pressure = () => {
          device.dispatchEvent(
            new GPUUncapturedErrorEvent("uncapturederror", {
              error: new GPUOutOfMemoryError("mapping a buffer"),
            })
          )
        }
        if (location.search === "?startup") {
          device.queue.onSubmittedWorkDone = async () => pressure()
        } else addEventListener("pressure", pressure)
        return device
      }
    })
    const url = pathToFileURL(html).href
    for (const reason of ["unavailable", "startup"]) {
      await page.goto(url + "?" + reason + "#paused")
      const engine = await page.evaluate(async () => ((await window.lichtkern) as Runtime).engine.name)
      assert.equal(engine, "WebGL")
    }
    await page.goto(url + "#paused")
    await assert.rejects(
      page.evaluate(async () => {
        await window.lichtkern
      }),
      /WebGPU.*mapping a buffer/
    )
    await page.goto(url + "?frame#paused,capture")
    const app = await page.evaluateHandle(async () => await window.lichtkern)
    await assert.rejects(
      app.evaluate(async player => {
        player.step(1 / 60, {})
        await player.finish()
      }),
      /WebGPU.*mapping a buffer/
    )
  }
)

test(
  "Babylon preserves game controls and isolates a finish on a repeated mesh",
  { skip: !executablePath, timeout: 60000 },
  async t => {
    const dir = workspace(t)
    const source = join(dir, "tiles.ts"),
      html = join(dir, "tiles.html")
    writeFileSync(
      source,
      `
    import {model} from "${library}"
    export default model({size:[320,180],camera:{from:[0,0,5],to:[0,0,0]}})
      .box([1,1,1],{name:"Left",x:-1}).box([1,1,1],{name:"Right",x:1})
    export const play=({set})=>({down})=>set("Left",{y:down("Space")?.4:0})
  `
    )
    run("web", source, "-o", html, "--renderer", "babylon")
    const { page } = await offline(t)
    await page.goto(pathToFileURL(html).href + "#paused")
    const data = await page.evaluate(async () => {
      const a = (await window.lichtkern) as Runtime
      const read = (x: number) => {
        const [u, v] = a.project([x, 0, 0.5])!
        return a.inspect(Math.round(u), Math.round(v))
      }
      const right = await read(1)
      a.set("Left", { color: "#ff0000" })
      await a.scene.whenReadyAsync()
      const changed = await read(-1)
      const after = await read(1)
      a.step(1 / 60, { keys: ["Space"] })
      return { changed, right, after, y: a.scene.getMeshByName("Left")!.position.y }
    })
    assert.deepEqual(data.right, data.after)
    assert.equal(data.changed.part?.path, "Left")
    assert.ok(data.changed.rgba[0] > data.changed.rgba[1] + 64)
    assert.equal(data.y, 0.4)
    await page.goto(pathToFileURL(html).href + "#record")
    await page.getByText("Record input").click()
    const active = await page.evaluateHandle(async () => (await window.lichtkern) as Runtime)
    await page.keyboard.down("Space")
    await page.waitForFunction(app => app.scene.getMeshByName("Left")!.position.y === 0.4, active)
    await page.keyboard.up("Space")
    const saved = page.waitForEvent("download")
    await page.getByText("Save input").click()
    const take = join(dir, "input.json")
    await (await saved).saveAs(take)
    const { frames } = JSON.parse(readFileSync(take, "utf8"))
    assert.deepEqual(frames[0], {})
    const frame = frames.findIndex((p: import("lichtkern").Pad) => p.keys?.includes("Space"))
    assert.ok(frame > 0)
    const result = JSON.parse(run("inspect", source, "--take", take, "--frame", String(frame), "--json"))
    assert.ok(Math.abs(result.parts.find((p: { path: string }) => p.path === "Left").max[1] - 0.9) < 1e-5)
  }
)

test(
  "a free walk records the camera and focus at the film clock",
  { skip: !executablePath, timeout: 90000 },
  async t => {
    const dir = workspace(t)
    const scene = join(dir, "room.ts"),
      html = join(dir, "room.html"),
      take = join(dir, "walk.json")
    writeFileSync(
      scene,
      `
    import {model} from "${library}"
    export default model({size:[160,100],sun:{intensity:0},fps:10,duration:.1,
      camera:{from:[0,0,4],to:[0,0,0],fov:48,aperture:.125,focus:5}})
      .box([30,30,1],{name:"Tile",unlit:true,color:"#bc3831"})
      .box([30,.01,30],{name:"Floor",y:-1.475})
  `
    )
    const web = (...args: string[]) => run("web", scene, "-o", html, ...args)
    web("--walk")
    const url = pathToFileURL(html).href
    const { page } = await offline(t)
    await page.goto(url + "#record")
    const player = await page.evaluateHandle(() => window.lichtkern)
    const record = page.locator("[data-take]")
    assert.equal(await record.count(), 1)
    await record.click()
    await page.keyboard.down("d")
    await page.waitForFunction(app => app.camera().from[0] > 0.3, player)
    await page.keyboard.up("d")
    await page.locator("canvas").click({ modifiers: ["Shift"] })
    await page.waitForFunction(app => app.camera().focus < 4, player)
    const saved = page.waitForEvent("download")
    await record.click()
    await (await saved).saveAs(take)
    const { frames, fps } = JSON.parse(readFileSync(take, "utf8"))
    assert.equal(fps, 10)
    assert.ok(frames.length > 2)
    assert.equal(frames[0].camera.from[0], 0)
    assert.ok(frames.at(-1).camera.from[0] > 0.3)
    assert.equal(frames[0].camera.focus, 5)
    for (const { camera } of frames) assert.ok(Math.abs(camera.from[1]) < 1e-5)
    assert.ok(Math.abs(frames.at(-1).camera.focus - 3.5) < 1e-5)
    const pixel = () =>
      page.evaluate(async () => {
        const app = (await window.lichtkern) as Runtime
        return [app.camera(), (await app.inspect(80, 50)).rgba] as const
      })
    const original = await pixel()
    await page.goto("about:blank")
    web("--take", take)
    await page.goto(url + "#paused")
    await page.evaluate(async n => (await window.lichtkern).render(n), frames.length - 1)
    const replay = await pixel()
    assert.deepEqual(replay[1], original[1])
    for (const axis of ["from", "to"] as const)
      for (let i = 0; i < 3; i++) assert.ok(Math.abs(replay[0][axis][i] - original[0][axis][i]) < 1e-5)
    assert.ok(Math.abs(replay[0].focus - original[0].focus) < 1e-5)
  }
)

import { blenderTest } from "./blender.ts"
import { model } from "lichtkern"

test(
  "Babylon applies a Blender cut to one repeated part without restarting the game",
  {
    skip: !executablePath || !blenderTest(),
    timeout: 60000,
  },
  async t => {
    const part = model({ unit: "mm" }).box([42, 48, 6], {
      name: "Cover",
      bevel: 1,
      cut: tool => tool.cylinder(7, 16, { name: "Hole", rx: 90 }),
    })
    const scene = model({
      unit: "mm",
      size: [384, 256],
      camera: { from: [0, 0, 180], to: [0, 0, 0], ortho: 110 },
    })
      .place(part, { name: "A", x: -25 })
      .place(part, { name: "B", x: 25 })
      .sphere(3, { name: "Player", y: 40 })
    const dir = workspace(t)
    const html = join(dir, "live.html")
    await scene.export(html, { renderer: "babylon" })
    const b = await scene.blender()
    t.after(() => b.close())
    const { page } = await offline(t)
    await page.goto(pathToFileURL(html).href + "#paused")
    const read = () =>
      page.evaluate(async () => {
        const a = (await window.lichtkern) as Runtime
        const points = [-25, -15, 25, 35].map(x => {
          const [u, v] = a.project([x, 0, 3])!
          return [Math.round(u), Math.round(v)] as const
        })
        return {
          hits: points.map(p => a.pick(...p)?.path ?? null),
          b: (await a.inspect(...points[3])).rgba,
          a: (await a.inspect(...points[0])).rgba,
          player: a.scene.getMeshByName("Player")!.position.x,
        }
      })
    const first = await read()
    assert.deepEqual(first.hits, [null, "A/Cover", null, "B/Cover"])
    await page.evaluate(async () => (await window.lichtkern).set("Player", { x: 12 }))
    await b.edit({ "A/Cover": { color: "#ef2020", tools: { Hole: { x: 10 } } } })
    await page.evaluate(async patch => (await window.lichtkern).edit(patch), await b.sync())
    const moved = await read()
    assert.deepEqual(moved.hits, ["A/Cover", null, null, "B/Cover"])
    assert.deepEqual(moved.b, first.b)
    assert.ok(moved.a[0] > moved.a[2] + 70)
    assert.equal(moved.player, 0.012)
    await b.edit({ "A/Cover": { tools: { Hole: { x: 0 } } } })
    await page.evaluate(async patch => (await window.lichtkern).edit(patch), await b.sync())
    assert.deepEqual((await read()).hits, first.hits)
  }
)

test(
  "graphic controllers respect layer order, input and atomic edits",
  { skip: !executablePath, timeout: 30000 },
  async t => {
    const dir = workspace(t)
    const file = join(dir, "card.ts"),
      html = join(dir, "card.html")
    writeFileSync(
      file,
      `
    import {graphic} from "lichtkern"
    export default graphic({size:[200,120],fps:10})
      .rect([180,100],{name:"Card",color:"#cf2514"})
      .circle(12,{name:"Key",x:-60,color:"#2048dd"})
    export const play=({set})=>({down})=>set("Key",{x:down("Space")?60:-60})
  `
    )
    run("web", file, "-o", html)
    const { page } = await offline(t)
    for (const api of ["webgpu", "webgl"]) {
      await page.goto("about:blank")
      await page.goto(pathToFileURL(html).href + "#paused," + api)
      const result = await page.evaluate(async () => {
        const app = (await window.lichtkern) as Runtime
        const a = await app.inspect(40, 60)
        app.step(0.1, { keys: ["Space"] })
        const b = await app.inspect(40, 60)
        const c = await app.inspect(160, 60)
        const bg = await app.inspect(4, 4)
        let error = ""
        try {
          app.edit({ parts: { Key: { x: 0 }, Missing: { color: "#f00" } } })
        } catch (e) {
          error = (e as Error).message
        }
        return { a, b, c, bg, error, found: app.find("ke") }
      })
      assert.deepEqual(
        [result.a.part?.path, result.b.part?.path, result.c.part?.path],
        ["Key", "Card", "Key"]
      )
      assert.equal(result.a.part?.unit, "px")
      assert.equal(result.bg.rgba[3], 0)
      assert.ok(result.b.rgba[0] > 180 && result.c.rgba[2] > 190)
      assert.equal(result.found[0].local.x, 60)
      assert.match(result.error, /Missing/)
    }
  }
)

test(
  "the browser studio has a shadow receiver and a glowing object, and the camera resets after zoom",
  { skip: !executablePath, timeout: 60000 },
  async t => {
    const dir = workspace(t)
    const source = join(dir, "stage.ts"),
      html = join(dir, "stage.html")
    writeFileSync(
      source,
      `
    import {model} from "${library}"
    export default model({size:[192,120],unit:"cm",contrast:"low",bloom:.35,background:{studio:"#575049",y:-.75},
      camera:{from:[0,1.3,4],to:[0,0,0],ortho:2}})
      .sphere(.5,{name:"Glow",emission:10,coat:.75,coatRoughness:.125})
  `
    )
    run("web", source, "-o", html)
    const { page } = await offline(t)
    for (const api of ["webgpu", "webgl"]) {
      await page.goto("about:blank")
      await page.goto(pathToFileURL(html).href + "#paused," + api)
      const result = await page.evaluate(async () => {
        const a = (await window.lichtkern) as Runtime
        const floor = a.scene.getMeshByName("Studio Floor")
        const enamel = (a.scene.getMeshByName("Glow")!.material as PBRMaterial).clearCoat
        const before = a.camera().ortho
        a.canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: 150 }))
        const zoom = a.camera().ortho
        a.reset()
        return {
          before,
          zoom,
          after: a.camera().ortho,
          level: floor?.position.y,
          receive: floor?.receiveShadows,
          contrast: a.scene.imageProcessingConfiguration.contrast,
          light: (a.scene.effectLayers?.[0] as GlowLayer)?.intensity,
          coat: enamel.intensity,
          finish: enamel.roughness,
          pick: a.pick(96, 60)?.path,
        }
      })
      assert.equal(result.pick, "Glow")
      assert.equal(result.level, -0.0075)
      assert.equal(result.receive, true)
      assert.equal(result.light, 0.35)
      assert.ok(result.contrast < 1)
      assert.equal(result.coat, 0.75)
      assert.equal(result.finish, 0.125)
      assert.ok(result.zoom !== undefined && result.before !== undefined && result.zoom > result.before)
      assert.equal(result.before, result.after)
    }
  }
)

test(
  "Babylon reuses the vertex buffers of an animated surface and updates picking bounds",
  { skip: !executablePath, timeout: 60000 },
  async t => {
    const dir = workspace(t)
    const { model } = await import("lichtkern")
    const html = join(dir, "sail.html")
    const sail = model({ size: [128, 128], camera: { from: [0, 0, 4], to: [0, 0, 0], ortho: 4 } })
    sail.mesh(
      {
        positions: [
          [-1, -1, 0],
          [1, -1, 0],
          [0, 1, 0],
        ],
        indices: [0, 1, 2],
        dynamic: true,
      },
      { name: "Sail" }
    )
    await sail.export(html)
    const { page } = await offline(t)
    await page.goto(pathToFileURL(html).href + "#paused")
    const result = await page.evaluate(async () => {
      const app = (await window.lichtkern) as Runtime
      const node = app.scene.getMeshByName("Sail")!
      app.deform("Sail", new Float32Array([3, -1, 0, 5, -1, 0, 4, 1, 0]))
      const moved = app.pick(64, 64)
      const buffers = ["position", "normal"].map(k => node.getVertexBuffer(k)!.getBuffer())
      app.deform("Sail", new Float32Array([-1, -1, 0, 1, -1, 0, 0, 0.8, 0]))
      return [
        moved?.path ?? null,
        app.pick(64, 64)?.path,
        ...["position", "normal"].map((k, i) => node.getVertexBuffer(k)!.getBuffer() === buffers[i]),
      ]
    })
    assert.deepEqual(result, [null, "Sail", true, true])
  }
)

test(
  "a longer input recording holds the authored end pose while normal playback loops",
  { skip: !executablePath, timeout: 60000 },
  async t => {
    const dir = workspace(t)
    const source = join(dir, "step.ts"),
      html = join(dir, "step.html")
    writeFileSync(
      source,
      `
    import {model} from "lichtkern"
    export default model({fps:10,duration:.2,size:[128,96]})
      .box([1,1,1],{name:"Tile",x:t=>t*2})
    export const play=({set})=>({time})=>set("Tile",{y:time})
  `
    )
    run("web", source, "-o", html)
    const { page } = await offline(t)
    for (const [mode, x] of [
      ["paused", 0],
      ["record", 0.4],
    ] as const) {
      await page.goto("about:blank")
      await page.goto(pathToFileURL(html).href + "#" + mode)
      const result = await page.evaluate(async () => {
        const app = (await window.lichtkern) as Runtime
        app.step(0.1, {}, 0.6)
        return app.find("Tile")[0].local
      })
      assert.ok(Math.abs(result.x - x) < 1e-5, mode + " " + result.x)
      assert.equal(result.y, 0.6)
    }
  }
)

test(
  "the sun and local lights cast visible shadows on a millimeter studio floor",
  { skip: !executablePath, timeout: 60000 },
  async t => {
    const dir = workspace(t)
    const source = join(dir, "box.ts")
    const { page } = await offline(t)
    for (const [kind, lamp] of Object.entries({
      sun: "",
      panel: ".light([-100,130,0],{power:35000,to:[0,30,0],area:[15,20]})",
      point: ".light([-100,130,0],{power:120000,shadow:true})",
    })) {
      const html = join(dir, kind + ".html")
      writeFileSync(
        source,
        `
    import {model} from "lichtkern"
    export default model({size:[200,150],unit:"mm",ambient:0,
      sun:{direction:[-1,1,0],intensity:${lamp ? 0 : 3}},
      background:{studio:"#bbbbbb",y:0},
      camera:{from:[0,80,150],to:[0,15,0],fov:36}})
      .box([18,30,18],{y:30})${lamp}
  `
      )
      run("web", source, "-o", html)
      for (const api of ["webgpu", "webgl"]) {
        await page.goto("about:blank")
        await page.goto(pathToFileURL(html).href + "#paused," + api)
        const result = await page.evaluate(async () => {
          const app = (await window.lichtkern) as Runtime
          async function sample(z: number) {
            const [u, v] = app.project([30, 0, z])!
            return (await app.inspect(Math.floor(u), Math.floor(v))).rgba[0]
          }
          return [await sample(28), await sample(0)]
        })
        assert.ok(result[0] - result[1] > 80, api + " " + kind + " lit, shadow " + result)
      }
    }
  }
)

test(
  "the studio floor receives the same lights as the model",
  { skip: !executablePath, timeout: 60000 },
  async t => {
    const dir = workspace(t)
    const source = join(dir, "lights.ts")
    const html = join(dir, "lights.html")
    writeFileSync(
      source,
      `
    import {model} from "lichtkern"
    const scene=model({size:[128,96],ambient:0,sun:{intensity:0},
      background:{studio:"#fff",y:0},camera:{from:[0,2,2],to:[0,0,0]}}).box([1,1,1],{x:2,y:.5})
    for(let i=0;i<5;i++)scene.light([i-4,2,0],{color:i===4?"#ff0000":"#111111",power:i===4?15:.01})
    export default scene
  `
    )
    run("web", source, "-o", html)
    const { page } = await offline(t)
    for (const api of ["webgpu", "webgl"]) {
      await page.goto("about:blank")
      await page.goto(pathToFileURL(html).href + "#paused," + api)
      const rgba = await page.evaluate(async () => (await (await window.lichtkern).inspect(64, 48)).rgba)
      assert.ok(rgba[0] - rgba[1] > 100, api + " red light " + rgba)
    }
  }
)

test(
  "a studio view preserves thin inlays and has no hard horizon",
  { skip: !executablePath, timeout: 60000 },
  async t => {
    const dir = workspace(t)
    const source = join(dir, "inlay.ts"),
      html = join(dir, "inlay.html")
    writeFileSync(
      source,
      `
    import {model} from "lichtkern"
    export default model({unit:"mm",size:[320,240],ambient:.36,background:{studio:"#c2c2bd",y:0},
      sun:{direction:[1,1,.75],intensity:1.1},camera:{from:[161,90,560],to:[0,80,0],fov:21}})
      .box([100,152,10],{name:"Face",y:80,color:"#2021cc",unlit:true})
      .rect([84,132],{name:"Print",y:80,z:5.03,color:"#ff1702",unlit:true})
  `
    )
    run("web", source, "-o", html)
    const { page } = await offline(t)
    for (const api of ["webgpu", "webgl"]) {
      await page.goto("about:blank")
      await page.goto(pathToFileURL(html).href + "#paused," + api)
      const result = await page.evaluate(async () => {
        const app = (await window.lichtkern) as Runtime
        const canvas = new OffscreenCanvas(320, 240)
        const context = canvas.getContext("2d")!
        context.drawImage(await createImageBitmap(await app.capture()), 0, 0)
        const { data } = context.getImageData(0, 0, 320, 240)
        const pixel = (x: number, y: number) => 4 * (Math.floor(y) * 320 + Math.floor(x))
        let hidden = 0,
          edge = 0
        for (let y = 24; y < 139; y += 4)
          for (let x = -32; x < 33; x += 4) {
            const i = pixel(...app.project([x, y, 5.03])!)
            if (data[i] < data[i + 2] + 48) hidden++
          }
        for (let y = 12; y < 216; y++)
          edge = Math.max(edge, Math.abs(data[pixel(302, y)] - data[pixel(302, y - 1)]))
        app.render(0, [0, 80, 5.1, 0, 80, 0])
        const [red, , blue] = (await app.inspect(160, 120)).rgba
        return { hidden, edge, closeUp: red > blue + 48 }
      })
      assert.ok(result.closeUp && !result.hidden && result.edge < 18, api + " " + JSON.stringify(result))
    }
  }
)

test(
  "visibility keeps the authored scale and placements keep their own units",
  { skip: !executablePath, timeout: 45000 },
  async t => {
    const dir = workspace(t)
    const { model, smooth, keys } = await import("lichtkern")
    const part = model({ unit: "mm" })
      .box([100, 100, 100], {
        name: "Cap",
        x: 20,
        scale: [2, 1, 1],
        visible: false,
        unlit: true,
        color: "#ff0000",
      })
      .box([100, 30, 30], { name: "Key", x: -160, scale: smooth(1, 2), visible: t => t >= 0.5 })
      .sphere(10, {
        name: "Flash",
        y: 240,
        visible: keys(
          [
            [0, 0],
            [0.5, 1],
            [1, 0],
          ],
          "smooth"
        ),
      })
    const scene = model({
      unit: "m",
      fps: 20,
      size: [200, 200],
      background: "#000",
      camera: { from: [0, 0, 2], to: [0, 0, 0], ortho: 1 },
    }).place(model({ unit: "cm" }).place(part, { name: "Part", y: 2 }), { name: "Assembly", x: 0.05 })
    const html = join(dir, "nested.html")
    await scene.export(html)
    const { page } = await offline(t)
    for (const api of ["webgpu", "webgl"]) {
      await page.goto("about:blank")
      await page.goto(pathToFileURL(html).href + "#paused," + api)
      const result = await page.evaluate(async () => {
        const a = (await window.lichtkern) as Runtime
        const root = "Assembly/Part",
          path = root + "/Cap"
        const box = () => {
          const node = a.scene.getMeshByName("Cap")!
          node.computeWorldMatrix(true)
          const b = node.getBoundingInfo().boundingBox
          return [b.centerWorld.x, b.centerWorld.y, b.extendSizeWorld.x * 2].map(
            n => Math.round(n * 1e6) / 1e6
          )
        }
        const hidden = a.find("Cap")[0]
        a.set(path, { visible: true })
        const shown = box()
        const hit = a.pick(114, 96)?.path
        a.edit({ parts: { Assembly: { scale: 1 }, [root]: { scale: 1 } } })
        const applied = box()
        a.set(path, { visible: false, scale: 1.5 })
        const off = a.pick(114, 96)?.path
        a.set(path, { visible: true })
        const scaled = box()
        const isOn = () => a.find("Key")[0].visible
        const animated = [isOn()]
        a.render(10)
        animated.push(isOn())
        a.render(3)
        animated.push(isOn())
        a.set(root + "/Key", { visible: true })
        animated.push(isOn())
        const keyScale = a.scene.getMeshByName("Key")!.scaling.x
        const flash = [4, 5, 15, 16, 6].map(frame => {
          a.render(frame)
          return a.find("Flash")[0].visible
        })
        return { hidden, shown, applied, scaled, hit, off, animated, keyScale, flash }
      })
      assert.deepEqual(result.shown, [0.07, 0.02, 0.2])
      assert.equal(result.hidden.visible, false)
      assert.equal(result.hidden.unit, "mm")
      assert.equal(result.hidden.local.x, 20)
      assert.equal(result.hit, "Assembly/Part/Cap")
      assert.equal(result.off, undefined)
      assert.deepEqual(result.applied, result.shown)
      assert.deepEqual(result.scaled, [0.07, 0.02, 0.15])
      assert.deepEqual(result.animated, [false, true, false, true])
      assert.deepEqual(result.flash, [false, true, true, false, true])
      assert.ok(Math.abs(result.keyScale - 1.06075) < 1e-5)
    }
  }
)

test(
  "an offline gesture deforms the same water and cloth vertices as the native controller",
  { skip: !executablePath, timeout: 60000 },
  async t => {
    const { play } = await import("../examples/tide.ts")
    const { controls } = await import("../dist/input.js")
    const html = join(workspace(t), "tide.html")
    run("web", "examples/tide.ts", "-o", html, "--max-size", "2MB")
    const { page } = await offline(t)
    await page.goto(pathToFileURL(html).href + "#paused,webgl")
    assert.ok(await page.evaluate(async () => ((await window.lichtkern) as Runtime).scene.isReady(true)))
    const input = controls()
    const vertices: Record<string, Float32Array> = {}
    const update = play({
      set() {},
      look() {},
      light() {},
      deform(key, positions) {
        vertices[key] = positions
      },
    })
    const pads = Array.from({ length: 6 }, (_, i) => ({ pointer: { x: 0.72, y: 0.38, down: i === 1 } }))
    const dt = 1 / 30
    pads.forEach((pad, i) => update(input((i + 1) * dt, dt, pad)))
    const actual = await page.evaluate(
      async ({ dt, pads }) => {
        const app = (await window.lichtkern) as Runtime
        pads.forEach((pad, i) => app.step(dt, pad, (i + 1) * dt))
        return ["Pool", "Banner"].map(key =>
          Array.from(app.scene.getMeshByName(key)!.getVerticesData("position")!)
        )
      },
      { dt, pads }
    )
    for (const [i, key] of ["Pool", "Banner"].entries()) {
      const expected = vertices[key]
      assert.equal(actual[i].length, expected.length)
      assert.ok(expected.length > 1000)
      for (let j = 0; j < expected.length; j++)
        assert.equal(actual[i][j], expected[j], key + " coordinate " + j)
    }
  }
)
