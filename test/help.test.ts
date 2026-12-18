import { run } from "./fixture.ts"
import test from "node:test"
import assert from "node:assert/strict"

function help(...topics: string[]) {
  return run("help", ...topics)
}

test("local help finds overloads, primitive options and tracking without loading a scene", () => {
  const names = JSON.parse(help("--json"))
  for (const name of [
    "model",
    "Group.box",
    "Mesh.surface",
    "Group.surface",
    "trackPlane",
    "keys",
    "Player.step",
  ]) {
    assert.ok(names.includes(name), name)
  }
  assert.ok(!names.includes("controls"))
  assert.match(help("build"), /--still-size/)
  assert.match(help("Tools.rect"), /radius\?: number/)
  const docs = JSON.parse(help("box", "keys", "trackPlane", "--json"))
  assert.match(docs["Group.box"], /bevel\?: number/)
  assert.equal(docs.keys.match(/function keys\(/g).length, 2)
  assert.match(docs.trackPlane, /lichtkern\/track/)
  assert.doesNotMatch(help("model"), /Player|player/)
  const surfaces = JSON.parse(help("surface", "--json"))
  assert.deepEqual(Object.keys(surfaces).sort(), ["Group.surface", "Mesh.surface"])
  for (const [name, signature] of Object.entries(surfaces)) assert.ok(String(signature).includes(name))
  assert.equal(
    help("Scene.light", "Scene.sequence", "scene.box"),
    help("Group.light", "Group.sequence", "Group.box")
  )
  assert.throws(() => help("trakplane"), /trackPlane/i)
})

test("a player lookup gives the exact input and output contracts, including the controller clock", () => {
  const section = help("step", "Pad", "Player.capture")
  assert.match(section, /Player\.step/)
  assert.match(section, /seconds/)
  assert.match(section, /keys\?: readonly string\[\]/)
  assert.match(section, /Promise<Blob>/)
  assert.doesNotMatch(section, /Material|fracture/)
  assert.ok(section.length < 1300)
  assert.match(help("Play", "World", "Input"), /deform[\s\S]*released/)
})

test("each option includes the internal definitions needed to use it", () => {
  assert.match(help("sphere"), /type Round = Part/)
  assert.match(help("light"), /parent\?: string/)
  assert.match(help("Change"), /"emission".*"visible"/)
  assert.match(help("shot"), /parts\?:/)
  assert.match(help("Hit"), /type Override =[\s\S]*fields: string\[\]/)
  assert.match(help("Inspection"), /type View = "camera"/)
  assert.match(help("particles"), /type Surface =[\s\S]*indices: Uint32Array/)
  assert.match(help("cut"), /cut\?: \(tools: Tools\)/)
  assert.doesNotMatch(help("Tools"), /add|private/)
  assert.match(help("ripples"), /damping\?:/)
  assert.match(help("sculpt"), /type Stroke[\s\S]*radius: number/)
  assert.doesNotMatch(help("sculpt"), /type Point = readonly \[Value/)
})

test("CLI usage and player controls with the same name stay distinct", () => {
  assert.match(help("render"), /lichtkern render[\s\S]*--over/)
  assert.match(help("Player.render"), /Player\.render\(frame: number/)
  assert.doesNotMatch(help("render"), /Player\.render/)
  assert.match(help("capture"), /from "lichtkern\/capture"/)
  assert.match(help("CaptureOptions"), /take\?: Take/)
  assert.doesNotMatch(help("capture"), /Player\.capture/)
  assert.equal(help("shot").match(/type Changes/g)?.length, 1)
})

test("the offline guide opens just the requested topics alongside API signatures", () => {
  const docs = JSON.parse(help("browser", "interaction", "Player.pick", "--json"))
  assert.deepEqual(Object.keys(docs), ["Guide.browser", "Guide.interaction", "Player.pick"])
  assert.match(docs["Guide.browser"], /await window\.lichtkern/)
  assert.match(docs["Guide.interaction"], /--take/)
  assert.match(docs["Player.pick"], /Player\.pick/)
  assert.doesNotMatch(help("Guide.tracking"), /\.step\(|Player\.pick|sculpt\(/)
  assert.ok(help("--json").includes("Guide.simulation"))
})
