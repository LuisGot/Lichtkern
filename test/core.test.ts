import test from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { readFileSync } from "node:fs"
import * as wasm from "../dist/wasm/core.js"

const native: typeof wasm = createRequire(import.meta.url)("../dist/core.node")
wasm.initSync({ module: readFileSync(new URL("../dist/wasm/core_bg.wasm", import.meta.url)) })

test("a water impulse evolves identically in native and browser memory", () => {
  function run(core: typeof wasm) {
    const tank = core.water(48, 32, 3, 2, 1.75, 1.2)
    core.drop(tank, 0.25, 0, 0.2, 0.08)
    assert.ok(core.height(tank, 0.25, 0) > 0.079)
    core.waves(tank, 0.33)
    const out = new Float32Array(49 * 33 * 3)
    core.heights(tank, out)
    assert.equal(out.length, 49 * 33 * 3)
    assert.ok(out.some(y => y !== 0))
    return out
  }
  assert.deepEqual(run(native), run(wasm))
})

test("the same pinned cloth folds and releases in both hosts", () => {
  function run(core: typeof wasm) {
    const sheet = core.fabric(
      new Float64Array([0, 2, 0, 1, 2, 0, 0, 1, 0, 1, 1, 0]),
      new Uint32Array([0, 2, 1, 1, 2, 3]),
      0.08,
      0
    )
    assert.ok(sheet)
    core.pin(sheet, 0, true)
    core.kick(sheet, 3, 0.18, 0, 1.9)
    core.cloth(sheet, 0.25, 0, -9.81, 0)
    const p = new Float32Array(12)
    core.vertices(sheet, p)
    assert.deepEqual([...p.slice(0, 3)], [0, 2, 0])
    assert.ok(p[11] > 0)
    core.pin(sheet, 0, false)
    core.cloth(sheet, 0.12, 0, -9.81, 0)
    core.vertices(sheet, p)
    assert.ok(p[1] < 2)
    return p
  }
  assert.deepEqual(run(native), run(wasm))
})

test("an off-centre fluid impact has one trajectory in native and WebAssembly", () => {
  function run(core: typeof wasm) {
    const pool = core.pool(3, true, new Float64Array([-2, 0, -2]), new Float64Array([2, 4, 2]), 0.24)
    const points = new Float64Array([
      0, 1.3, 0, 0.8, 0, 0, 0.12, 3, 0.12, 1.2, 0, -0.8, 0, 0, 0.12, 3, 0.18, 1.25, 0, -0.6, 0, 0, 0.12, 3,
    ])
    core.advance(pool, points, 80 / 120, 0, -9.81, 0)
    assert.ok(points[1] >= 0.12 && points[1] < 1.3)
    assert.ok(points[0] < points[16])
    return points
  }
  assert.deepEqual(run(native), run(wasm))
})

test("a liquid skin has the same vertices, normals and topology in both hosts", () => {
  function run(core: typeof wasm) {
    const drops = new Float64Array([0.1, 0, 0, 0.18, -0.07, 0, 0.06, 0.15])
    const mesh = core.skin(drops, 0.03, 0.032)
    const p = core.points(mesh),
      n = core.normals(mesh),
      i = core.triangles(mesh)
    assert.equal(p.length, n.length)
    assert.ok(p.length > 0 && i.every(id => id * 3 < p.length))
    assert.throws(() => core.skin(drops, 0.03, 5000), /volume/)
    return { p, n, i }
  }
  assert.deepEqual(run(native), run(wasm))
})

test("a blended brush with a subtractive bore exports the same surface on each host", () => {
  function run(core: typeof wasm) {
    const points = new Float64Array([0, 0, 0, 0.5, 0.1, -1, 0, 0.2, 0.1, 1, 0, 0.1])
    const mesh = core.sculpt(0.06, new Float64Array([1, 0, -2, 0.05]), points)
    const p = core.points(mesh)
    assert.ok(p.length > 0 && p.every(Number.isFinite))
    return [p, core.normals(mesh), core.triangles(mesh)]
  }
  assert.deepEqual(run(native), run(wasm))
})

test("a wrapped patch has a single pole, a UV seam and no degenerate triangles", () => {
  function run(core: typeof wasm) {
    const p = new Float32Array(24),
      n = new Float32Array(24),
      uv = new Float32Array(16),
      indices = new Uint32Array(18)
    const size = core.patch(
      new Float64Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 1, 1, 0, -1, -1, 0, -1]),
      new Uint32Array([3, 1, 3, 2, 7]),
      p,
      n,
      uv,
      indices
    )
    assert.equal(size, 9)
    assert.deepEqual([...p.slice(12, 15)], [...p.slice(21, 24)])
    assert.equal(uv[0], 0)
    assert.equal(uv[6], 1)
    assert.ok(indices.slice(0, size).every(i => i >= 7 && i < 15))
    return [p, n, uv, indices]
  }
  assert.deepEqual(run(native), run(wasm))
})

test("clipped solids keep the same centers of mass, volume and closed caps on each host", () => {
  function run(core: typeof wasm) {
    const parts = core.fracture(
      new Float64Array([2, 1.3, 1]),
      new Uint32Array(),
      new Float64Array(),
      new Float64Array([-0.52, 0.4, 0.26, 0.3, -0.24, 0.1, 0.2, 0.16, -0.28]),
      0,
      0
    )
    const result = []
    let volume = 0
    for (let i = 0; i < 3; i++) {
      const info = new Float64Array(5)
      const mesh = core.shard(parts, info)
      assert.ok(mesh)
      assert.equal(info[4], i)
      volume += info[3]
      result.push([info, core.points(mesh), core.normals(mesh), core.triangles(mesh)])
    }
    assert.ok(Math.abs(volume - 2.6) < 1e-10)
    assert.ok(!core.shard(parts, new Float64Array(5)))
    return result
  }
  assert.deepEqual(run(native), run(wasm))
})

test("tiling heights become identical normal maps with a wrapped central difference", () => {
  function run(core: typeof wasm) {
    const out = core.relief(new Float32Array([0, 1, 0, 0, 1, 0]), 3, 0.5)
    assert.deepEqual([...out.slice(4, 8)], [128, 128, 255, 255])
    assert.ok(out[0] < 128 && out[8] > 128)
    return out
  }
  assert.deepEqual(run(native), run(wasm))
})

test("transparent ink leaves the plate untouched and both hosts blend in linear light", () => {
  function run(core: typeof wasm) {
    const src = new Uint8Array([0, 40, 255, 0, 255, 255, 0, 128])
    const plate = new Uint8Array([20, 30, 40, 255, 0, 0, 0, 255])
    const quad = new Float64Array([2, 4, 4, 4, 4, 5, 2, 5])
    const area = new Uint32Array([2, 2, 2, 4])
    core.imprint(src, plate, quad, area, 1, "", 0)
    assert.deepEqual([...plate], [20, 30, 40, 255, 188, 188, 0, 255])
    core.imprint(src, plate, quad, area, 1, "", 270)
    assert.deepEqual([...plate.slice(4)], [14, 1, 0, 255])
    return plate
  }
  assert.deepEqual(run(native), run(wasm))
})

test("a planar tracker follows a translating print without drift in either host", () => {
  function run(core: typeof wasm) {
    const first = new Float64Array([18, 16, 85, 16, 85, 60, 18, 60])
    const tracker = core.tracker(108, 80, first)
    const track = []
    for (let f = 0; f <= 8; f++) {
      const pixels = Uint8Array.from({ length: 108 * 80 }, (_, i) => {
        const x = (i % 108) - f,
          y = Math.floor(i / 108)
        return (
          125 +
          45 * Math.cos(0.32 * x + 0.16 * y) +
          24 * Math.sin(0.31 * y - 0.1 * x) +
          30 * Math.cos(0.5 * x - 0.22 * y)
        )
      })
      const quad = core.observe(tracker, pixels)
      for (let i = 0; i < 8; i++) assert.ok(Math.abs(quad[i] - first[i] - (i % 2 === 0 ? f : 0)) < 0.1)
      track.push(quad)
    }
    return track
  }
  assert.deepEqual(run(native), run(wasm))
})

test("subframe keys, reversals and plateaus follow one clock on both hosts", () => {
  const keys = new Float64Array([0, 2, 0.15, 4, 0.5, 4, 0.75, -2, 2, 1])
  for (const ease of ["linear", "step", "smooth", "cubic"]) {
    const series = (core: typeof wasm) => core.curve(keys, ease, 0, 60, 127)
    const values = series(native)
    assert.deepEqual(values, series(wasm))
    assert.equal(values[0], 2)
    assert.equal(values[9], 4)
    assert.equal(values[27], 4)
    assert.equal(values[45], -2)
    assert.equal(values[126], 1)
    assert.ok(values.every(x => x >= -2 && x <= 4))
    assert.deepEqual(native.curve(keys, ease, 23, 60, 27), values.slice(23, 50))
  }
  for (const core of [native, wasm]) {
    assert.throws(() => core.curve(keys, "linear", 10, 0, 30), /frame rate/)
  }
  assert.throws(() => native.curve(new Float64Array([0, 1, 0, 2]), "linear", 0, 30, 4), /keyframe/)
})

test("the topmost visible texel owns the pick, even on a translucent edge", () => {
  for (const core of [native, wasm]) {
    const target = new Uint8Array([37, 1, 0, 255, 37, 1, 0, 255])
    core.stamp(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]), target, 1032)
    assert.deepEqual([...target], [37, 1, 0, 255, 8, 4, 0, 255])
    assert.throws(() => core.stamp(new Uint8Array(4), target, 1), /mask/i)
    assert.throws(() => core.relief(new Float32Array(2), 0, 1), /width/i)
    assert.throws(
      () => core.imprint(new Uint8Array(4), target, new Float64Array(8), new Uint32Array(1), 1, "", 1),
      /size/i
    )
  }
})

test("ID analysis picks a real texel nearest the center of each visible region", async () => {
  const { kernel } = await import("../dist/kernel.js")
  const data = new Uint8Array(5 * 3 * 4)
  for (let i = 0; i < 15; i++) data.set([1, 0, 0, 255], 4 * i)
  data.set([2, 0, 0, 255], 4 * 7)
  data.set([3, 0, 0, 255], 4 * 14)
  data[3] = 127
  const hits = kernel().mask(data, 5, 2)
  assert.deepEqual(
    hits.map(({ index, pixels, area, at }) => ({ index, pixels, area, at })),
    [
      { index: 0, pixels: [0, 0, 5, 3], area: 12, at: [2, 0] },
      { index: 1, pixels: [2, 1, 3, 2], area: 1, at: [2, 1] },
    ]
  )
  assert.deepEqual([...data.slice(4, 8)], [...hits[0].idRgb, 255])
  assert.deepEqual([...data.slice(-4)], [0, 0, 0, 0])
  assert.deepEqual([...data.slice(0, 4)], [0, 0, 0, 0])
  assert.throws(() => kernel().mask(data, 4, 2), /width/)
})

test("particle frames keep fractional ticks and include only living drops in the bounds", () => {
  for (const core of [native, wasm]) {
    const v = (x: number, y: number, z: number) => new Float64Array([x, y, z])
    const pool = core.pool(2, false, v(-10, -10, -10), v(10, 10, 10), 0)
    const points = new Float64Array([0, 2, 0, 12, 0, 0, 0.2, Infinity, 8, 2, 0, 0, 0, 0, 0.1, 0.001])
    const left = core.advance(pool, points, 1 / 240, 0, 0, 0)
    assert.equal(left, 1 / 240)
    assert.equal(core.advance(pool, points, left + 1 / 240, 0, 0, 0), 0)
    const drops = core.drops(points)
    assert.deepEqual([...drops], [0.1, 2, 0, 0.2])
    const envelope = new Float64Array([5, 1.8, 0, 1, -1, 0.1])
    core.include(drops, 0.01, envelope)
    assert.ok(Math.abs(envelope[0] + 0.534) < 1e-14)
    assert.ok(Math.abs(envelope[4] - 2.634) < 1e-14)
    assert.equal(envelope[3], 1)
    assert.throws(() => core.advance(pool, points, Infinity, 0, 0, 0), /step/)
  }
})

test("capsules, glancing contacts and multiple rebounds agree in native and WebAssembly", () => {
  function run(core: typeof wasm) {
    const v = (...values: number[]) => new Float64Array(values)
    const pool = core.pool(4, false, v(-10, -10, -10), v(10, 10, 10), 1)
    core.barrier(pool, v(0, 0, 0, 0, 1, 0), 0.125, 1)
    core.barrier(pool, v(-1, 0, 0, -1, 1, 0), 0.125, 1)
    core.barrier(pool, v(0, 4, 0), 0.125, 1)
    // The first ball hits two walls. The next two glance off a cap and a
    // standalone sphere at the same angle. The last starts inside the sphere.
    const ball = (x: number, y: number, vx: number) => [x, y, 0, vx, 0, 0, 0.125, 1]
    const bodies = v(
      ...ball(-0.5, 0.5, 120),
      ...ball(-0.5, 1.125, 120),
      ...ball(-0.5, 4.125, 120),
      ...ball(0, 4, 0)
    )
    core.advance(pool, bodies, 1 / 120, 0, 0, 0)
    assert.equal(bodies[0], -0.5)
    assert.equal(bodies[3], 120)
    assert.ok(Math.abs(bodies[11] + 60) < 1e-10)
    assert.ok(bodies[12] > 100)
    assert.deepEqual(bodies.slice(11, 14), bodies.slice(19, 22))
    assert.ok(Math.abs(Math.hypot(bodies[24], bodies[25] - 4, bodies[26]) - 0.25) < 1e-10)
    assert.throws(() => core.barrier(pool, v(0), 0.1, 1), /collider/)
    assert.throws(() => core.barrier(pool, v(0, 0, 0), -0.1, 1), /radius/)
    return bodies
  }
  assert.deepEqual(run(native), run(wasm))
})
