import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { particles, model, replay } from "../dist/index.js"

test("droplets follow gravity, collide with the floor, expire and reuse their slots", () => {
  const p = particles(2, { radius: 0.025, floor: 0, bounce: 0.5 })
  const a = p.emit([0, 1, 0], [1, 0, 0], 0.72)
  p.step(0.2)
  assert.ok(Math.abs(a.x - 0.2) < 1e-5 && Math.abs(a.y - 0.804) < 0.003)
  p.step(0.28)
  assert.ok(a.y >= 0.025 && a.vy > 0)
  p.step(0.25)
  assert.equal(a.life, 0)
  assert.equal(p.emit([0, 1, 0], [0, 0, 0], 1).life, 1)
  assert.equal(p.emit([0, 1, 0], [0, 0, 0], 1), a)
})

test("fluid constraints separate a compressed volume symmetrically and stay deterministic", () => {
  function run(steps: number) {
    const p = particles(8, { gravity: [0, 0, 0], radius: 0.12, fluid: true })
    for (const x of [-1, 1])
      for (const y of [-1, 1]) for (const z of [-1, 1]) p.emit([x * 0.095, y * 0.095, z * 0.095])
    for (let i = 0; i < steps; i++) p.step(0.25 / steps)
    return p.bodies
  }
  const a = run(30)
  assert.deepEqual(a, run(15))
  assert.ok(Math.abs(a[0].x - a[4].x) > 0.217 && Math.abs(a[0].x) < 0.35)
  assert.ok(Math.abs(a.reduce((sum, p) => sum + p.x, 0)) < 1e-6)
})

test("fluid neighbours across cell boundaries work even at very large coordinates", () => {
  // A coordinate increment smaller than one ULP used to stall the tick.
  const result = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import {particles} from "./dist/index.js"
    const states=[0,2**55,-(2**55)].map(x=>{
      const pool=particles(3,{radius:.125,gravity:[0,0,0],fluid:true})
      pool.emit([x,-.0625,-.0625])
      pool.emit([x,.0625,.0625])
      pool.emit([x,0,128])
      pool.step(1/120)
      return pool.bodies.map(p=>[p.y,p.vy,p.vz])
    })
    console.log(JSON.stringify(states))
  `,
    ],
    { timeout: 5000, encoding: "utf8" }
  )
  const [near, positive, negative] = JSON.parse(result)
  assert.ok(near[0][1] < 0 && near[1][1] > 0)
  assert.deepEqual(near[2], [0, 0, 0])
  assert.deepEqual(positive, near)
  assert.deepEqual(negative, near)
})

test("a single particle setup can drive live edits and recorded animation", () => {
  const p = particles(3, { radius: 0.05 })
  const scene = model({ duration: 0.2, fps: 30 })
  p.mount(scene, "Mist", { color: "#aaccee" })
  const take = replay(scene, ({ set }) => {
    p.emit([0, 1, 0], [0, 1, 0], 0.15)
    return ({ dt }) => {
      p.step(dt)
      p.draw(set, "Mist")
    }
  })
  const values = take.children[0].children![0].transform
  assert.ok(typeof values.y === "object" && "keys" in values.y && values.y.keys.length >= 4)
  assert.ok(
    typeof values.scale === "object" && "ease" in values.scale && values.scale.keys.at(-1)![1] < 0.001
  )
})

function assertClosed(mesh: import("../dist/index.js").Mesh) {
  const edges = new Map<string, number>()
  const v = (i: number) =>
    Array.from(mesh.positions.subarray(i * 3, i * 3 + 3), x => Math.round(x * 1e5)).join(",")
  for (let i = 0; i < mesh.indices.length; i += 3) {
    const ids = Array.from(mesh.indices.subarray(i, i + 3), v)
    assert.equal(new Set(ids).size, 3)
    for (let j = 0; j < 3; j++) {
      const key = [ids[j], ids[(j + 1) % 3]].sort().join("|")
      edges.set(key, (edges.get(key) ?? 0) + 1)
    }
  }
  assert.ok([...edges.values()].every(n => n === 2))
}

test("a Voronoi fracture conserves volume and leaves every shard closed around a local pivot", async () => {
  const { fracture } = await import("../dist/index.js")
  const sites = [
    [-0.7, 0.1, 0.2],
    [0.44, -0.3, 0.14],
    [0.2, 0.27, -0.11],
    [-0.13, -0.29, -0.06],
  ] as const
  const parts = fracture([2, 1.3, 0.7], sites)
  assert.equal(parts.length, sites.length)
  assert.ok(Math.abs(parts.reduce((v, p) => v + p.volume, 0) - 2 * 1.3 * 0.7) < 1e-6)
  for (const { mesh, volume } of parts) {
    assert.ok(volume > 0)
    assertClosed(mesh)
  }
  assert.throws(
    () =>
      fracture(
        [1, 1, 1],
        [
          [0, 0, 0],
          [0, 0, 0],
        ]
      ),
    /distinct/
  )
})

test("a split sphere keeps smooth outer normals and flat internal caps", async () => {
  const { fracture } = await import("../dist/index.js")
  const parts = fracture(1, [
    [-0.38, 0, 0],
    [0.38, 0, 0],
  ])
  assert.equal(parts.length, 2)
  assert.ok(Math.abs(parts[0].volume - parts[1].volume) < 1e-5)
  assert.ok(Math.abs(parts[0].volume - (2 * Math.PI) / 3) < 0.03)
  const { mesh } = parts[0]
  assert.ok(mesh.normals!.some(v => v === 1))
  assert.ok(mesh.normals!.some(v => v > 0.74 && v < 0.85))
})

test("a broken shell encloses its own thickness and leaves the center empty", async () => {
  const { fracture } = await import("../dist/index.js")
  const sites = [
    [-1, 0.1, 0.4],
    [0.65, 0.3, 0.2],
    [0, -0.8, -0.4],
  ] as const
  const solid = fracture(1, sites)
  const shell = fracture({ radius: 1, thickness: 0.07 }, sites)
  const sum = (pieces: typeof shell) => pieces.reduce((v, p) => v + p.volume, 0)
  assert.ok(Math.abs(sum(shell) - sum(solid) * (1 - 0.93 ** 3)) < 1e-5)
  for (const piece of shell) {
    const p = piece.mesh.positions,
      c = piece.center
    for (let i = 0; i < p.length; i += 3)
      assert.ok(Math.hypot(p[i] + c[0], p[i + 1] + c[1], p[i + 2] + c[2]) > 0.92)
  }
})

test("curved sheets break into separate closed pieces with an editable rim", async () => {
  const { Mesh, fracture } = await import("../dist/index.js")
  // The cut crosses two separate strips. No shard may bridge the empty gap.
  const sheet = new Mesh()
  for (const z of [-2, 2]) {
    const i = sheet.vertex([-1, 0, z], [0, 1, 0])
    sheet.vertex([-1, 0, z + 1], [0, 1, 0])
    sheet.vertex([1, 0, z + 1], [0, 1, 0])
    sheet.vertex([1, 0, z], [0, 1, 0])
    sheet.face(i, i + 1, i + 2, i + 3)
  }
  const pieces = fracture({ surface: sheet, thickness: 0.08 }, [
    [-0.5, 0, 0],
    [0.5, 0, 0],
  ])
  assert.equal(pieces.length, 4)
  for (const { mesh, volume, center } of pieces) {
    assert.ok(Math.abs(volume - 0.08) < 1e-6)
    assert.ok(Math.abs(center[1] + 0.04) < 1e-6 && Math.abs(center[2]) > 1)
    assert.ok(mesh.uv!.some((u, i) => i % 2 === 0 && u === 1))
    assert.ok(mesh.uv!.some((u, i) => i % 2 === 1 && u === 1))
  }
  const circle = new Mesh().surface(
    [48, 16],
    (u, v) => {
      const a = 2 * Math.PI * u,
        r = 1 + 0.25 * Math.sin(2 * Math.PI * v)
      return [r * Math.cos(a), r * Math.sin(a), -0.25 * Math.cos(2 * Math.PI * v)]
    },
    { wrap: "uv" }
  )
  const body = { surface: circle, thickness: 0.062 }
  const halves = fracture(body, [
    [-0.48, 0, 0],
    [0.6, 0, 0],
  ])
  const whole = fracture(body, [[0, 0, 0]])
  assert.equal(halves.length, 2)
  assert.ok(Math.abs(whole[0].volume - halves[0].volume - halves[1].volume) < 1e-6)
  assert.ok(Math.abs(whole[0].volume - 2 * Math.PI ** 2 * (0.25 ** 2 - 0.188 ** 2)) < 0.055)
  for (const { mesh } of halves) assertClosed(mesh)
  assert.throws(() => fracture({ ...body, thickness: 0 }, [[0, 0, 0]]), /thickness/)
})

test("cloth keeps its cut, pins and UVs through independent, deterministic motion samples", async () => {
  const { Mesh, cloth } = await import("../dist/index.js")
  const material = new Mesh().surface([8, 6], (u, v) => [u, 1, v])
  function simulate(steps: number) {
    const fabric = cloth(material, { pins: [0, 8], floor: 0.35 })
    const cut = fabric.pose()
    fabric.kick(62, [0, -0.8, 0.4])
    for (let i = 0; i < steps; i++) fabric.step(0.6 / steps)
    const result = fabric.pose()
    assert.deepEqual(cut.positions, material.positions)
    assert.deepEqual(result.uv, material.uv)
    assert.deepEqual(result.indices, material.indices)
    assert.deepEqual(result.positions.slice(0, 3), cut.positions.slice(0, 3))
    assert.deepEqual(result.positions.slice(24, 27), cut.positions.slice(24, 27))
    const heights = result.positions.filter((_, i) => i % 3 === 1)
    assert.ok(Math.min(...heights) >= 0.34999 && Math.min(...heights) < 0.5)
    assert.ok(result.positions.every(Number.isFinite))
    return result
  }
  assert.deepEqual(simulate(18), simulate(36))
  assert.throws(() => cloth(material, { pins: [65] }), /vertex/)
  const f = cloth(material)
  assert.throws(() => f.step(-1), /step/)
  f.pin(0, [0, 1, 0])
  f.step(0.1)
  assert.equal(f.pose().positions[1], 1)
  f.release(0)
  f.step(0.1)
  assert.ok(f.pose().positions[1] < 0.99)
})

test("invalid cloth commands leave the simulation usable", async () => {
  const { Mesh, cloth } = await import("../dist/index.js")
  const material = new Mesh().surface([2, 2], (u, v) => [u, 1, v])
  const f = cloth(material)
  assert.throws(() => f.pin(1, [0, 0, NaN]), /finite/)
  assert.throws(() => f.kick(3, [0, Infinity, 1]), /finite/)
  assert.throws(() => f.step(0.01, [NaN, 0, 1]), /finite/)
  assert.throws(() => cloth(material, { floor: NaN }), /floor/)
  assert.throws(() => cloth({ positions: material.positions, indices: [0, 1, 2] }), /vertex/)
  assert.deepEqual(f.pose().positions, material.positions)
  f.step(0.1)
  assert.ok(f.pose().positions.every(Number.isFinite))
})

test("surface waves travel in local units, conserve mean height and damp at a fixed time step", async () => {
  const { ripples } = await import("../dist/index.js")
  const setup = () => ripples([3, 2], { grid: [48, 32], speed: 1.75, damping: 1.2 })
  const tank = setup()
  const base = tank.pose()
  assert.equal(base.positions.length, 49 * 33 * 3)
  assert.equal(base.dynamic, true)
  assert.equal(tank.height(0, 0), 0)
  tank.drop(0, 0, 0.2, 0.08)
  const peak = Math.abs(tank.height(0, 0))
  assert.ok(peak > 0.075)
  assert.equal(tank.height(0.625, 0), 0)
  tank.step(0.33)
  // Check a band around the wave front, including the zero crossing.
  const wave = [0.5, 0.5625, 0.625, 0.6875].map(x => Math.abs(tank.height(x, 0)))
  assert.ok(Math.max(...wave) > 0.002 && Math.abs(tank.height(1.25, 0)) < 1e-6)
  assert.equal(base.positions[3 * (24 + 49 * 16) + 1], 0)
  const other = setup()
  other.drop(0, 0, 0.2, 0.08)
  for (let i = 0; i < 33; i++) other.step(0.01)
  assert.deepEqual(tank.pose(), other.pose())
  tank.step(2)
  const h = tank.pose().positions.filter((_, i) => i % 3 === 1)
  assert.ok(Math.max(...h.map(Math.abs)) < peak * 0.18)
  assert.ok(Math.abs(h.reduce((a, b) => a + b) / h.length) < 1e-6)
  assert.throws(() => tank.step(-1), /time/)
  assert.throws(() => tank.drop(1, 1, -1, 0.1), /radius/)
})

test("sparse fields keep crossings at both ends of a boundary row", async () => {
  const { isosurface } = await import("../dist/index.js")
  const mesh = isosurface(
    [
      [0, 0, 0],
      [6, 2, 2],
    ],
    1,
    (x, y, z) => (y === 2 && z === 2 && (x === 0 || x === 6) ? -1 : 1)
  )
  assert.equal(mesh.indices.length, 6)
  const points = []
  for (let i = 0; i < mesh.positions.length; i += 3) points.push(mesh.positions.subarray(i, i + 3).join(","))
  assert.deepEqual(points.sort(), ["0,1.5,2", "0,2,1.5", "0.5,2,2", "5.5,2,2", "6,1.5,2", "6,2,1.5"])
})

test("an implicit sphere is closed, outward facing and close to its analytic volume", async () => {
  const { isosurface } = await import("../dist/index.js")
  const mesh = isosurface(
    [
      [-1.2, -1.2, -1.2],
      [1.2, 1.2, 1.2],
    ],
    0.075,
    (x, y, z) => Math.hypot(x, y, z) - 1
  )
  const { positions: p, normals: n, indices: i } = mesh
  const edges = new Map<string, number>()
  let volume = 0
  for (let k = 0; k < p.length; k += 3) {
    assert.ok(Math.abs(Math.hypot(p[k], p[k + 1], p[k + 2]) - 1) < 0.005)
    assert.ok(p[k] * n![k] + p[k + 1] * n![k + 1] + p[k + 2] * n![k + 2] > 0.99)
  }
  for (let k = 0; k < i.length; k += 3) {
    const [a, b, c] = [3 * i[k], 3 * i[k + 1], 3 * i[k + 2]]
    volume +=
      (p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) +
        p[a + 1] * (p[b + 2] * p[c] - p[b] * p[c + 2]) +
        p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c])) /
      6
    for (const [u, v] of [
      [a, b],
      [b, c],
      [c, a],
    ]) {
      const key = u < v ? u + "/" + v : v + "/" + u
      edges.set(key, (edges.get(key) ?? 0) + (u < v ? 1 : -1))
    }
  }
  assert.ok([...edges.values()].every(v => v === 0))
  assert.equal(p.length / 3 - edges.size + i.length / 3, 2)
  assert.ok(Math.abs(volume - (4 * Math.PI) / 3) < 0.03)
  const cube = [
    [-1, -1, -1],
    [1, 1, 1],
  ] as const
  assert.throws(() => isosurface(cube, 0.1, () => 1), /surface/)
  assert.throws(() => isosurface(cube, 0.1, () => NaN), /finite/)
  assert.throws(() => isosurface(cube, 0, () => 1), /spacing/)
})

test("a liquid surface joins moving drops and splits with them", () => {
  const p = particles(2, { radius: 0.3, fluid: true, gravity: [0, 0, 0] })
  function regions() {
    const { indices, positions } = p.skin(0.05)
    const parents = Array.from({ length: positions.length / 3 }, (_, i) => i)
    function root(i: number): number {
      while (parents[i] !== i) i = parents[i]
      return i
    }
    for (let i = 0; i < indices.length; i += 3) {
      const a = root(indices[i])
      parents[root(indices[i + 1])] = a
      parents[root(indices[i + 2])] = a
    }
    return new Set(parents.map(root)).size
  }
  assert.throws(() => p.skin(), /live/)
  const a = p.emit([-1, 0, 0], [1, 0, 0]),
    b = p.emit([1, 0, 0], [-1, 0, 0])
  assert.equal(regions(), 2)
  p.step(0.7)
  assert.equal(regions(), 1)
  a.vx = -1
  b.vx = 1
  p.step(0.45)
  assert.equal(regions(), 1)
  a.vx = -2
  b.vx = 2
  p.step(0.45)
  assert.equal(regions(), 2)
})

test("all binary cell configurations form closed, separate sheets within the specified bounds", async () => {
  const { isosurface } = await import("../dist/index.js")
  // The interior 2×2×2 block encodes the signs. The outer layer closes it.
  for (let mask = 1; mask < 256; mask++) {
    const { indices } = isosurface(
      [
        [0, 0, 0],
        [0.9, 0.8, 0.82],
      ],
      0.31,
      (x, y, z) => {
        assert.ok(x >= 0 && x <= 0.9 && y >= 0 && y <= 0.8 && z >= 0 && z <= 0.82)
        const point = [x / 0.9, y / 0.8, z / 0.82].map(v => Math.round(3 * v) - 1)
        if (point.some(t => t < 0 || t > 1)) return 1
        return mask & (1 << (point[0] + 2 * point[1] + 4 * point[2])) ? -1 : 1
      }
    )
    const edges = new Set<number>()
    for (let i = 0; i < indices.length; i++) {
      const a = indices[i],
        b = indices[i % 3 === 2 ? i - 2 : i + 1]
      assert.notEqual(a, b)
      assert.ok(!edges.has(a * 1024 + b))
      edges.add(a * 1024 + b)
    }
    for (const key of edges) assert.ok(edges.has((key % 1024) * 1024 + Math.floor(key / 1024)))
  }
})

test("volume projection holds through impact and separation", () => {
  const drops = particles(2, { radius: 0.25 })
  const a = drops.emit([-0.6, 1, 0]),
    b = drops.emit([0.6, 1, 0])
  for (const x of [0.6, 0.35, 0.21, 0, 0.2, 0.4]) {
    a.x = -x
    b.x = x
    const { positions: p, indices: i } = drops.skin(0.036, 0.13)
    let sum = 0
    for (let k = 0; k < i.length; k += 3) {
      const a = 3 * i[k],
        b = 3 * i[k + 1],
        c = 3 * i[k + 2]
      sum +=
        p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) +
        p[a + 1] * (p[b + 2] * p[c] - p[b] * p[c + 2]) +
        p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c])
    }
    assert.ok(Math.abs(sum / 6 - 0.13) <= 0.005 * 0.13)
  }
  // Padding between distant particles contributes no density.
  a.x = -2
  b.x = 2
  assert.throws(() => drops.skin(0.1, 6), /volume/)
  for (const size of [-1, 0, NaN, 2000]) assert.throws(() => drops.skin(0.05, size), /volume/)
})

test("baking snapshots keeps the source particles and fractional tick intact", () => {
  const p = particles(3, { radius: 0.27, gravity: [0, 0, 0], fluid: true })
  p.emit([0, 1.3, 0], [0.8, 0, 0])
  p.emit([0.42, 1.1, 0])
  p.step(0.01)
  const before = structuredClone(p.bodies)
  const poses = p.frames(5, { spacing: 0.062, volume: 0.18, fps: 90 })
  assert.deepEqual(p.bodies, before)
  assert.equal(poses.length, 5)
  for (const [i, pose] of poses.entries()) {
    if (i) p.step(1 / 90)
    const actual = p.skin(0.062, 0.18)
    assert.deepEqual(pose.positions, actual.positions)
    assert.deepEqual(pose.normals, actual.normals)
    assert.deepEqual(pose.indices, actual.indices)
  }
  assert.throws(() => p.frames(-1), /frames/)
  assert.throws(() => p.frames(1, { fps: 0 }), /fps/)
})

test("sculpt sweeps the true envelope of a tapered brush and blends each stroke only once", async () => {
  const { sculpt } = await import("../dist/index.js")
  const form = (extra: boolean) =>
    sculpt(0.05, ({ add }) => {
      add([0, 0, 0, 0.7])
      const a = [0, 0, 0, 0.64] as const,
        b = [1, 0, 0, 0.14] as const
      add(extra ? [a, a, [0.5, 0, 0, 0.39], b] : [a, b], 0.16)
    })
  const { positions: p } = form(true)
  assert.deepEqual(p, form(false).positions)
  let section = 0
  for (let i = 0; i < p.length; i += 3)
    if (p[i] > 0.87 && p[i] < 1.05) {
      const distance = Math.hypot(p[i + 1], p[i + 2]) * Math.sqrt(0.75) - 0.64 + 0.5 * p[i]
      assert.ok(Math.abs(distance) < 0.003)
      section++
    }
  assert.ok(section > 100)
  assert.deepEqual(
    sculpt(0.1, ({ add }) =>
      add([
        [0, 0, 0, 1],
        [0.3, 0, 0, 0.2],
      ])
    ),
    sculpt(0.1, ({ add }) => add([0, 0, 0, 1]))
  )
})

test("sculpt makes a closed bore, with inward normals on the cut and a local grid", async () => {
  const { sculpt } = await import("../dist/index.js")
  const {
    positions: p,
    normals: n,
    indices: t,
  } = sculpt(0.065, ({ add, cut }) => {
    add([0, 0, 0, 1])
    cut(
      [
        [0, -100, 0, 0.32],
        [0, 100, 0, 0.32],
      ],
      0.14
    )
    cut([1e6, 0, 0, 1])
  })
  const edges = new Set<number>(),
    count = p.length / 3
  let inside = 0
  for (let i = 0; i < p.length; i += 3) {
    const r = Math.hypot(p[i], p[i + 2])
    assert.ok(r > 0.316)
    if (r < 0.34 && Math.abs(p[i + 1]) < 0.5) {
      assert.ok(p[i] * n![i] + p[i + 2] * n![i + 2] < -0.31)
      inside++
    }
  }
  for (let i = 0; i < t.length; i++) {
    const a = t[i],
      b = t[i % 3 === 2 ? i - 2 : i + 1]
    edges.add(a * count + b)
  }
  assert.ok(inside > 100)
  assert.equal(edges.size, t.length)
  for (const key of edges) assert.ok(edges.has((key % count) * count + Math.floor(key / count)))
  assert.equal(count - edges.size / 2 + t.length / 3, 0)
  assert.throws(() => sculpt(0.1, () => {}), /add/)
  assert.throws(() => sculpt(0.1, ({ cut }) => cut([0, 0, 0, 1])), /add/)
  assert.throws(() => sculpt(0.1, ({ add }) => add([])), /point/)
  assert.throws(() => sculpt(0.1, ({ add }) => add([0, NaN, 0, 0.1])), /finite/)
  assert.throws(() => sculpt(0.1, ({ add }) => add([0, 0, 0, 0])), /radius/)
  assert.throws(() => sculpt(0.1, ({ add }) => add([0, 0, 0, 1], -1)), /blend/)
  assert.throws(() => sculpt(0, () => {}), /spacing/)
  assert.throws(
    () =>
      sculpt(0.1, ({ add, cut }) => {
        add([0, 0, 0, 1])
        cut([0, 0, 0, 2])
      }),
    /surface/
  )
})

test("brushes take a snapshot of each point and retain precision along a long bore", async () => {
  const { sculpt } = await import("../dist/index.js")
  const v: [number, number, number, number] = [0, 0, 0, 1]
  function bore(h: number) {
    return sculpt(0.08, ({ add, cut }) => {
      v[0] = 0
      add(v)
      v[0] = 20
      cut([
        [0, -h, 0, 0.4],
        [0, h, 0, 0.4],
      ])
    })
  }
  const short = bore(3)
  assert.ok(short.positions.every(v => Math.abs(v) < 1.001))
  const long = bore(1e8)
  assert.deepEqual(long.positions, short.positions)
  assert.deepEqual(long.indices, short.indices)
})

test("a sculpted curve follows the supplied path and radius across a full turn", async () => {
  const { sculpt } = await import("../dist/index.js")
  const sampled: number[] = []
  const torus = sculpt(0.04, ({ add }) =>
    add(t => {
      sampled.push(t)
      return [Math.cos(t * 2 * Math.PI), Math.sin(t * 2 * Math.PI), 0, 0.237]
    })
  )
  const p = torus.positions
  assert.ok(sampled.includes(0) && sampled.includes(1))
  assert.equal(new Set(sampled).size, sampled.length)
  for (let i = 0; i < p.length; i += 3) {
    const r = Math.hypot(Math.hypot(p[i], p[i + 1]) - 1, p[i + 2])
    assert.ok(Math.abs(r - 0.237) < 0.006)
  }
  assert.throws(() => sculpt(0.05, ({ add }) => add(t => [t, 0, 0, t === 0.5 ? NaN : 0.2])), /finite/)
})

test("a flow keeps one immutable trajectory and meshes arbitrary poses at the authored volume", () => {
  const pool = particles(4, { radius: 0.27, gravity: [0, -0.8, 0], fluid: true })
  pool.emit([0, 1.3, 0], [0.8, 0, 0])
  pool.emit([0.42, 1.1, 0])
  pool.step(0.01)
  const options = { spacing: 0.062, volume: 0.18, fps: 90 }
  const before = structuredClone(pool.bodies)
  const expected = pool.frames(8, options)
  const poses = pool.flow(8, options)
  assert.deepEqual(pool.bodies, before)
  pool.step(0.2)
  pool.emit([4, 5, 7])
  assert.equal(poses.length, 8)
  for (const i of [6, 0, 4, 6, 1, 3, 7, 5, 2]) {
    const pose = poses.at(i)
    assert.deepEqual(pose, expected[i])
    assert.ok(pose.positions.every((p, j) => p >= poses.bounds[0][j % 3] && p <= poses.bounds[1][j % 3]))
    pose.positions.fill(20)
  }
  assert.throws(() => poses.at(8), /index/)
  assert.throws(() => poses.at(-1), /index/)
  assert.throws(() => poses.at(1.2), /index/)
  assert.throws(() => pool.flow(0), /frames/)
  assert.throws(() => pool.flow(4, { fps: -1 }), /fps/)
  assert.throws(() => pool.flow(4, { spacing: 0 }), /spacing/)
  assert.throws(() => particles(1).flow(3), /live/)
})

test("a sampled patch remains editable when additional vertices fit in the original buffer", async () => {
  const { Mesh } = await import("../dist/index.js")
  const mesh = new Mesh().surface([1, 1], (x, y) => [x, y, 0])
  const id = mesh.vertex([1, 1, 1], [0, 1, 0], [0.5, 0.25])
  assert.equal(id, 4)
  assert.deepEqual([...mesh.normals!.slice(12)], [0, 1, 0])
  assert.deepEqual([...mesh.uv!.slice(8)], [0.5, 0.25])
  const next = new Mesh({
    positions: mesh.positions,
    indices: mesh.indices,
    normals: mesh.normals,
    uv: mesh.uv,
  })
  next.surface([1, 1], (x, y) => [x, y, 1])
  assert.equal(next.positions.length, 27)
  assert.ok(next.indices.slice(6).every(id => id >= 5 && id < 9))
})

test("live deformation reuses coordinates while saved poses keep their own frame", async () => {
  const { ripples, cloth, Mesh } = await import("../dist/index.js")
  const pool = ripples([2, 2], { grid: [12, 12] })
  pool.drop(0, 0, 0.4, 0.16)
  const silk = cloth(
    new Mesh().surface([4, 4], (u, v) => [u, v, 0]),
    { pins: [0] }
  )
  for (const simulation of [pool, silk]) {
    const snapshot = simulation.pose()
    const first = snapshot.positions.slice()
    const live = simulation.positions
    assert.deepEqual(live, first)
    simulation.step(0.05)
    assert.equal(simulation.positions, live)
    assert.notDeepEqual(live, first)
    assert.deepEqual(simulation.pose().positions, live)
    assert.deepEqual(snapshot.positions, first)
  }
})

test("a fast particle hits the nearest tube and keeps moving for the rest of the tick", () => {
  const pool = particles(1, {
    radius: 0.125,
    gravity: [0, 0, 0],
    bounce: 1,
    colliders: [
      {
        points: [
          [0.75, -1, 0],
          [0.75, 1, 0],
        ],
        radius: 0.125,
      },
      {
        points: [
          [0, -1, 0],
          [0, 1, 0],
          [1, 1, 0],
        ],
        radius: 0.125,
        bounce: 0.5,
      },
    ],
  })
  const ball = pool.emit([-1, 0, 0], [240, 24, 0])
  pool.step(1 / 120)
  assert.ok(Math.abs(ball.x + 0.875) < 1e-10)
  assert.ok(Math.abs(ball.y - 0.2) < 1e-10)
  assert.equal(ball.vx, -120)
  assert.equal(ball.vy, 24)
})

test("a tilted gravity vector applies to the current step only", () => {
  const pool = particles(1, { gravity: [0, -2, 0] })
  const ball = pool.emit([0, 0, 0])
  pool.step(0.5, [2, 0, 0])
  pool.step(0.5)
  assert.ok(Math.abs(ball.x - 0.75) < 1e-10)
  assert.ok(Math.abs(ball.y + 0.25) < 1e-10)
  assert.throws(() => pool.step(0.1, [NaN, 0, 0]), /finite/)
})
