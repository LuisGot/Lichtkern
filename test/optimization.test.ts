import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import validator from "gltf-validator"
import { Mesh, model, texture } from "lichtkern"
import { encode } from "../dist/loader.js"
import { kernel } from "../dist/kernel.js"
import { run as runCLI, workspace } from "./fixture.ts"

function folder(t: TestContext) {
  const dir = workspace(t)
  return dir
}

// Decode every stream independently of index width, shared offsets and interleaving.
async function decode(file: string) {
  const bytes = readFileSync(file)
  const { issues } = await validator.validateBytes(new Uint8Array(bytes))
  assert.equal(issues.numErrors + issues.numWarnings, 0, JSON.stringify(issues.messages))
  const end = 20 + bytes.readUInt32LE(12)
  const { accessors, bufferViews, buffers, ...scene } = JSON.parse(bytes.toString("utf8", 20, end))
  const streams = accessors.map((a: any) => {
    const view = bufferViews[a.bufferView]
    const start = end + 8 + view.byteOffset + (a.byteOffset ?? 0)
    const width = a.componentType === 5121 ? 1 : a.componentType === 5123 ? 2 : 4
    const n = ["", "SCALAR", "VEC2", "VEC3", "VEC4"].indexOf(a.type)
    assert.ok(n > 0)
    return Array.from({ length: a.count * n }, (_, i) => {
      const offset = start + Math.floor(i / n) * (view.byteStride ?? n * width) + (i % n) * width
      return a.componentType === 5126 ? bytes.readFloatLE(offset) : bytes.readUIntLE(offset, width)
    })
  })
  return { scene, streams }
}

test("exact profiles preserve indexed geometry, UVs, poses, animation and materials", async t => {
  const dir = folder(t)
  const scene = model({ unit: "mm", fps: 8 })
  const poses = [0, 1].map(z => new Mesh().surface([20, 16], (u, v) => [u, v, z * u * v]))
  scene
    .mesh(
      {
        positions: [
          [0, 0, 0],
          [1, 0, 0],
          [0, 1, 0],
        ],
        indices: [0, 1, 2],
      },
      { name: "Flag" }
    )
    .mesh(poses[1], { name: "Frame", ry: t => t * 90, color: "#bf4146" })
    .morph(poses, { name: "Fabric", morph: t => t, ry: t => t * 90 })
  const reference = join(dir, "reference.glb")
  kernel().compile("export", encode({ scene, frame: 0, output: reference }, dir))
  const original = await decode(reference)
  for (const optimize of ["export", "size", "auto", "realtime"] as const) {
    const output = join(dir, optimize + ".glb")
    const { optimization, bytes } = await scene.export(output, { optimize })
    assert.equal(optimization.fidelity, "exact")
    assert.equal(optimization.trianglesBefore, 1281)
    assert.equal(optimization.triangles, 1281)
    assert.equal(optimization.boundMeters, 0)
    assert.equal(bytes, readFileSync(output).length)
    assert.deepEqual(await decode(output), original)
  }
})

test("size keeps the exact model when fewer faces would break shared streams and cost more", async t => {
  const dir = folder(t)
  const scene = model()
    .torus(9, 0.29, { segments: 96 })
    .torus(10, 0.29, { segments: 96 })
    .box([1, 1, 1], { map: texture(3, (u, v) => [u, v, 1]) })
  const exact = join(dir, "exact.glb")
  const result = await scene.export(exact, { optimize: "size" })
  const output = join(dir, "small.glb")
  const { optimization } = await scene.export(output, {
    optimize: "size",
    fidelity: "perceptual",
    maxSize: result.bytes + "B",
  })
  assert.equal(optimization.simplified, 0)
  assert.equal(optimization.estimatedMeshes, 0)
  assert.equal(optimization.boundMeters, 0)
  assert.equal(optimization.triangles, result.optimization.triangles)
  assert.deepEqual(readFileSync(output), readFileSync(exact))
  assert.equal((await decode(output)).scene.images.length, 1)
  const info = JSON.parse(
    kernel().compile(
      "inspect",
      encode({ scene, frame: 0, optimize: { goal: "size", fidelity: "perceptual" } }, dir)
    )
  )
  assert.deepEqual(info.optimization, optimization)
})

test("the strict world-space limit accounts for animated ancestors and every copy", async t => {
  const path = join(folder(t), "surface.glb")
  const mesh = new Mesh().surface([20, 16], (u, v) => [100 * u, 100 * v, 0.01 * Math.sin(6 * u)])
  const s = model({ unit: "mm", fps: 10 }).mesh(mesh, { name: "Small" })
  const run = async (maxDeviation: string) =>
    (await s.export(path, { optimize: "size", fidelity: "perceptual", maxDeviation })).optimization
  const fine = await run("0.001mm")
  assert.equal(fine.triangles, 160)
  assert.ok(fine.boundMeters! > 0 && fine.boundMeters! <= 1e-6)
  s.group("Parent", { scale: [1, 1, t => 1 + 3 * t] }).mesh(mesh, { name: "Large", scale: 2 })
  const strict = await run("0.001mm")
  assert.equal(strict.simplified, 0)
  assert.equal(strict.boundMeters, 0)
  const relaxed = await run("0.0008cm")
  assert.equal(relaxed.triangles, 160)
  assert.equal(relaxed.boundMeters, fine.boundMeters! * 8)
  assert.equal((await run("0m")).simplified, 0)
  await decode(path)
})

test("a bounded reduction keeps the sphere closed and faces outward at both poles", async t => {
  const path = join(folder(t), "ball.glb")
  const s = model({ unit: "mm" }).sphere(100, { segments: 256 })
  const options = { optimize: "size", fidelity: "perceptual" } as const
  const { optimization: o } = await s.export(path, { ...options, maxDeviation: "0.1mm" })
  assert.ok(o.triangles < o.trianglesBefore / 4 && o.boundMeters! > 0 && o.boundMeters! <= 0.0001)
  const { scene, streams } = await decode(path)
  const { attributes, indices } = scene.meshes[0].primitives[0]
  const p = streams[attributes.POSITION],
    ids = streams[indices]
  const edges = new Set<string>()
  for (let i = 0; i < ids.length; i += 3) {
    const [a, b, c] = ids.slice(i, i + 3)
    const [x, y, z, u, v, w, l, m, n] = [a, b, c].flatMap(id => p.slice(id * 3, id * 3 + 3))
    assert.ok(x * (v * n - w * m) + y * (w * l - u * n) + z * (u * m - v * l) > 0)
    for (const [j, k] of [
      [a, b],
      [b, c],
      [c, a],
    ]) {
      if (!edges.delete(k + ":" + j)) edges.add(j + ":" + k)
    }
  }
  assert.equal(edges.size, 0)
  const tight = await s.export(path, { ...options, maxDeviation: "0.01mm" })
  assert.equal(tight.optimization.simplified, 0)
})

test("unbounded simplification is reported and never used with a hard limit", async t => {
  const path = join(folder(t), "round.glb")
  const s = model().sphere(1, { name: "Globe", segments: 96 })
  const options = { optimize: "size", fidelity: "perceptual" } as const
  const loose = await s.export(path, options)
  assert.equal(loose.optimization.estimatedMeshes, 1)
  assert.equal(loose.optimization.boundMeters, null)
  const strict = await s.export(path, { ...options, maxDeviation: "1mm" })
  assert.equal(strict.optimization.simplified, 0)
  assert.equal(strict.optimization.boundMeters, 0)
})

test("compare freezes the source once and measures the same profiles as export", async t => {
  const dir = folder(t),
    source = join(dir, "test.ts")
  writeFileSync(
    source,
    `
    import {model} from "lichtkern"
    let samples=0
    export default model({fps:4}).box([1,1,1],{y:t=>{
      if(++samples>5) throw Error("resampled")
      return t
    }})
  `
  )
  const cli = (...args: string[]) => JSON.parse(runCLI(args[0], source, ...args.slice(1), "--json"))
  const { variants, runs, smallest, fastest } = cli("optimize", "--compare", "--max-size", "1KB")
  assert.equal(smallest, null)
  assert.equal(fastest, null)
  assert.deepEqual(readdirSync(dir), ["test.ts"])
  assert.equal(runs, 5)
  assert.deepEqual(
    variants.map((v: any) => v.goal),
    ["reference", "auto", "size", "realtime", "export"]
  )
  const output = join(dir, "test.glb")
  const reference = variants[0],
    size = variants[2]
  assert.ok(variants.every((v: any) => v.ms > 0 && !v.fits && v.triangles === reference.triangles))
  assert.ok(size.bytes < reference.bytes)
  const capped = cli("export", "-o", output, "--max-size", size.bytes + "B")
  assert.equal(capped.bytes, size.bytes)
  assert.equal(capped.optimization.goal, "size")
  assert.equal(variants[1].effectiveGoal, "size")
  assert.equal(variants[1].bytes, size.bytes)
  const report = cli("optimize", "--compare", "--max-size", size.bytes + "B")
  assert.equal(report.smallest, "size")
  assert.ok(
    report.variants.some(
      (v: { fits: boolean; effectiveGoal: string; goal: string }) =>
        v.fits && v.effectiveGoal === report.fastest && v.goal !== "reference"
    )
  )
  const small = await decode(output)
  cli("export", "-o", output, "--optimize", "export")
  assert.deepEqual(await decode(output), small)
})

test("snapshot reports exclude hidden geometry without changing later exports", async t => {
  const dir = folder(t)
  const scene = model().box([1, 1, 1], { visible: false }).sphere(1, { name: "Visible", segments: 16 })
  const snapshot = await scene.export(join(dir, "frame.glb"), { frame: 0 })
  assert.equal(snapshot.frames, 1)
  assert.equal(snapshot.optimization.triangles, 224)
  const all = await scene.export(join(dir, "motion.glb"))
  assert.equal(all.optimization.triangles, 236)
})

test("invalid options and oversized final artifacts preserve earlier deliveries", async t => {
  const dir = folder(t)
  const scene = model().box([1, 1, 1])
  for (const ext of ["glb", "html"]) {
    const path = join(dir, "previous." + ext)
    writeFileSync(path, "previous")
    const maxSize = ext === "glb" ? "1B" : "10KiB"
    await assert.rejects(scene.export(path, { maxSize }), /above maxSize/)
    for (const options of [
      { maxSize: "0B" },
      { maxSize: "-1KB" },
      { maxDeviation: "Infinitymm" },
      { maxDeviation: "0.1" },
      { maxSize: "0.25B" },
    ])
      await assert.rejects(scene.export(path, options), /maxSize|maxDeviation/)
    assert.equal(readFileSync(path, "utf8"), "previous")
  }
  assert.deepEqual(readdirSync(dir).sort(), ["previous.glb", "previous.html"])
})

test("a size budget can shrink the whole offline player without dropping the scene", async t => {
  const dir = folder(t)
  const scene = model().box([1, 1, 1])
  const file = join(dir, "view.html")
  await scene.export(file)
  const original = readFileSync(file).length
  const result = await scene.export(file, { maxSize: "2MB" })
  assert.equal(result.optimization.triangles, 12)
  assert.ok(readFileSync(file).length < original / 2)
})
