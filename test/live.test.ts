import { reply, type Runtime } from "./fixture.ts"
import type { PBRMaterial } from "@babylonjs/core/Materials/PBR/pbrMaterial.js"
import test from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createInterface } from "node:readline"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { chromium } from "playwright-core"
import { blenderTest } from "./blender.ts"

const executablePath = process.env.LICHTKERN_CHROME
test(
  "saving a Boolean or finish edits the running Babylon game without replacing the player",
  { skip: !executablePath || !blenderTest(), timeout: 45000 },
  async t => {
    const dir = mkdtempSync(join(tmpdir(), "lichtkern-"))
    const source = join(dir, "plate.ts")
    const write = (x: number, color = "#bc7332") =>
      writeFileSync(
        source,
        `
      import {model} from "lichtkern"
      export {play} from "./input.ts"
      export default model({size:[256,256],camera:{from:[0,6,.01],to:[0,0,0],ortho:5}})
        .box([4,.25,3],{name:"Deck",color:"${color}",cut:t=>t.cylinder(.5,1,{x:${x}})})
        .box([.4,.4,.4],{name:"Pawn",z:2,ormMap:{width:1,height:1,rgba:new Uint8ClampedArray([255,127,56,255])}})
    `
      )
    writeFileSync(
      join(dir, "input.ts"),
      `
      export function play({set}) {
        let turns=0
        return ({down})=>{if(down("Space"))set("Pawn",{x:++turns})}
      }
    `
    )
    write(-1)
    const child = spawn(process.execPath, ["dist/cli.js", "preview", source, "--json"], {
      stdio: ["pipe", "pipe", "inherit"],
    })
    const done = once(child, "exit")
    t.after(async () => {
      child.stdin.end()
      await done
      rmSync(dir, { recursive: true, force: true })
    })
    const stream = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    async function next() {
      const row = await reply(stream)
      assert.equal(row.event, "ready", row.message)
      return row
    }
    async function query(data: object) {
      child.stdin.write(JSON.stringify(data) + "\n")
      return await reply(stream)
    }
    const { url } = await next()
    const disconnected = await query({ inspect: "Pawn" })
    assert.equal(disconnected.event, "error")
    assert.match(disconnected.message, /open.*browser/i)
    const browser = await chromium.launch({ executablePath, args: process.env.LICHTKERN_FLAGS?.split(" ") })
    t.after(() => browser.close())
    const page = await browser.newPage()
    await page.goto(url + "#paused", { waitUntil: "domcontentloaded" })
    const app = await page.evaluateHandle(async () => (await window.lichtkern) as Runtime)
    const step = () =>
      app.evaluate(a => {
        a.step(1 / 60, { keys: ["Space"] })
        return a.scene.getMeshByName("Pawn")!.position.x
      })
    const hit = () => app.evaluate(a => a.pick(128, 128)?.path)
    assert.equal(await step(), 1)
    assert.equal(await hit(), "Deck")
    const pose = await query({ id: "active", inspect: "Pawn", fields: ["path", "local"] })
    assert.equal(pose.id, "active")
    assert.deepEqual(pose.parts, [{ path: "Pawn", local: { x: 1, y: 0, z: 2 } }])
    const pixel = await query({ inspect: [128, 128] })
    assert.equal(pixel.pick.part.path, "Deck")
    assert.equal((await query({ inspect: "Deck" })).parts[0].material.color, "#bc7332")
    assert.match(pixel.pick.part.source, /plate\.ts:\d+/)
    const blue = { parts: { Deck: { color: "#1749d3" } } }
    const before = await app.evaluate(a => a.scene.getFrameId())
    const checked = await query({ id: "verify", shot: blue, pick: [128, 128], fields: ["path"] })
    assert.equal(checked.event, "ready", checked.message)
    assert.equal(checked.id, "verify")
    assert.equal(checked.revision, pixel.revision + 1)
    assert.deepEqual(checked.updated, ["Deck"])
    assert.deepEqual(checked.pick.part, { path: "Deck" })
    assert.ok(checked.pick.rgba[2] > checked.pick.rgba[0])
    assert.equal(await app.evaluate(a => a.scene.getFrameId()), before + 1)
    const invalid = await query({ shot: {}, pick: [-1, 128] })
    assert.match(invalid.message, /pixel/)
    const unchanged = await query({ inspect: [128, 128] })
    assert.deepEqual(unchanged.pick.rgba, checked.pick.rgba)
    assert.equal(unchanged.revision, checked.revision)
    assert.equal((await query({ shot: {}, pick: "Deck" })).event, "error")
    const restore = await query({ shot: {}, pick: [128, 128] })
    assert.equal(restore.revision, checked.revision + 1)
    assert.deepEqual(restore.pick.rgba, pixel.pick.rgba)
    const finish = async () => (await query({ inspect: "Pawn" })).parts[0].material
    const base = await finish()
    assert.equal(base.roughness, 1)
    assert.equal(base.metallic, 1)
    assert.deepEqual(
      (await query({ shot: { parts: { Pawn: { roughness: 0.7, metallic: 0.4 } } } })).updated,
      ["Pawn"]
    )
    assert.equal((await finish()).metallic, 0.4)
    assert.deepEqual((await query({ shot: {} })).updated, ["Pawn"])
    assert.deepEqual(await finish(), base)
    const image = join(dir, "live.png")
    assert.equal((await query({ output: image })).output, image)
    const { loadImage, createCanvas } = await import("@napi-rs/canvas")
    const ctx = createCanvas(256, 256).getContext("2d")
    ctx.drawImage(await loadImage(image), 0, 0)
    assert.deepEqual(Array.from(ctx.getImageData(128, 128, 1, 1).data), pixel.pick.rgba)
    assert.match((await query({ inspect: [300, 300] })).message, /pixel/)
    write(0)
    assert.deepEqual((await next()).updated, ["Deck"])
    assert.equal((await query({ inspect: [128, 128] })).pick.part, null)
    await page.waitForFunction(a => !a.pick(128, 128), app)
    assert.equal(await step(), 2)
    write(0, "#0000ff")
    assert.deepEqual((await next()).updated, ["Deck"])
    await page.waitForFunction(
      a => (a.scene.getMeshByName("Deck")!.material as PBRMaterial).albedoColor.b > 0.9,
      app
    )
    assert.equal(await step(), 3)
    write(0, "#broken")
    const error = await reply(stream)
    assert.equal(error.event, "error")
    assert.match(error.message, /color|#RGB/)
    assert.equal(await step(), 4)
    await page.reload({ waitUntil: "domcontentloaded" })
    const fresh = await page.evaluate(async () => {
      const app = await window.lichtkern
      return [app.pick(128, 128)?.path ?? null, app.find("Deck")[0].material.color]
    })
    assert.deepEqual(fresh, [null, "#0000ff"])
    child.stdin.write(JSON.stringify({ id: 42, shot: { parts: { Deck: { color: "#f00" } } } }) + "\n")
    const change = await next()
    assert.equal(change.id, 42)
    assert.deepEqual(change.updated, ["Deck"])
    await page.waitForFunction(
      async () => (await window.lichtkern).find("Deck")[0].material.color === "#ff0000"
    )
    child.stdin.write('{"shot":{}}\n')
    assert.deepEqual((await next()).updated, ["Deck"])
    await page.waitForFunction(
      async () => (await window.lichtkern).find("Deck")[0].material.color === "#0000ff"
    )

    write(0, "#0000ff")
    assert.deepEqual((await next()).updated, [])
    const reload = page.waitForEvent("domcontentloaded")
    writeFileSync(join(dir, "input.ts"), 'export function play({set}) {return () => set("Pawn", {x:-2})}')
    assert.equal((await next()).updated, undefined)
    await reload
    const position = await page.evaluate(async () => {
      const current = await window.lichtkern
      current.step(1 / 60)
      return current.find("Pawn")[0].local.x
    })
    assert.equal(position, -2)
  }
)
