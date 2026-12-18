import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { model, replay } from "../dist/index.js"
import { kernel } from "../dist/kernel.js"
import { api, run, workspace } from "./fixture.ts"

test("a replay records vertex motion only on the chosen instance, including holds", async () => {
  const { Mesh, model, replay } = await import("../dist/index.js")
  const cloth = new Mesh().surface([2, 1], (x, y) => [x, y, 0])
  const flag = model().mesh(cloth, { name: "Wool", dynamic: true })
  const base = model({ fps: 10, duration: 0.5 }).place(flag, { name: "Left" }).place(flag, { name: "Right" })
  const take = replay(base, ({ deform }) => {
    const p = cloth.positions.slice()
    return ({ time }) => {
      if (time < 0.2) return
      p[2] = time < 0.5 ? 0.6 : 0.9
      deform("Right/Wool", p)
    }
  })
  assert.equal(cloth.positions[2], 0)
  assert.equal((base.children[1].children![0].shape as any).kind, "mesh")
  assert.equal((take.children[0].children![0].shape as any).kind, "mesh")
  const changed = take.children[1].children![0],
    motion = changed.shape as any
  assert.equal(motion.kind, "morph")
  assert.deepEqual(
    motion.poses.map((p: any) => +p.positions[2].toFixed(2)),
    [0, 0.6, 0.9]
  )
  assert.deepEqual(changed.transform.morph, {
    keys: [
      [0, 0],
      [0.1, 0],
      [0.2, 1],
      [0.4, 1],
      [0.5, 2],
    ],
    ease: "linear",
  })
  assert.throws(() => replay(base, w => () => w.deform("Left/Wool", new Float32Array(2))), /positions/)
  const torn = cloth.positions.slice()
  torn[0] = 1
  torn[17] = NaN
  assert.throws(
    () =>
      replay(base, w => ({ time }) => {
        if (time === 0.3) w.deform("Right/Wool", torn)
      }),
    /Right\/Wool.*frame 3.*vertex 5.*z/
  )
  assert.throws(() => replay(base, w => () => w.deform("Left", cloth.positions)), /mesh/)
  assert.throws(() => replay(base, w => () => w.deform("Unknown", cloth.positions)), /Unknown/)
})

test("a dynamic stroke can grow from zero area, collapse and open again", t => {
  const dir = workspace(t)
  const file = join(dir, "stroke.ts")
  writeFileSync(
    file,
    `
    import { graphic, replay } from "${api}"
    const s=graphic({size:[64,64],fps:4,duration:1})
    const dot=new Float32Array(9)
    const tri=new Float32Array([-16,-16,0, 16,-16,0, 0,16,0])
    s.mesh({positions:dot,indices:[0,1,2]}, {dynamic:true,name:"Ink"})
    export default replay(s,({deform})=>({time})=>deform("Ink",time===.5 ? dot : tri))
  `
  )
  const inspect = (i: number) =>
    JSON.parse(run("inspect", file, "--pick", "32,32", "--frame", String(i), "--json")).parts.length
  assert.deepEqual([0, 2, 3].map(inspect), [1, 0, 1])
  writeFileSync(
    file,
    readFileSync(file, "utf8")
      .replace("export default replay", "export default s //")
      .replace("dynamic:true", "dynamic:false")
  )
  assert.throws(
    () => inspect(0),
    (error: Error & { stdout: string }) => /degenerate/.test(error.stdout)
  )
})

test("the scene stream sends shared topology only once per deforming mesh", async () => {
  const { Mesh } = await import("../dist/index.js")
  const { encode } = await import("../dist/loader.js")
  const sheet = new Mesh().surface([20, 12], (x, y) => [x, y, 0])
  const base = model({ fps: 10, duration: 1 }).mesh(sheet, { dynamic: true, name: "Silk" })
  const take = replay(base, ({ deform }) => {
    const p = sheet.positions.slice()
    return ({ time }) => {
      p[2] = time
      deform("Silk", p)
    }
  })
  const bytes = Buffer.byteLength(encode({ scene: take }))
  const header = Buffer.byteLength(encode({ scene: base }))
  const raw = (sheet.positions.byteLength * 10) / 3
  assert.ok(bytes < header + Math.ceil((raw * 4) / 3) + 1024, JSON.stringify({ bytes, header, raw }))
  assert.equal(sheet.positions[2], 0)
  for (const axis of [0, 1, 2]) {
    for (const mixed of [false, true]) {
      const moving = replay(base, ({ deform }) => {
        const p = sheet.positions.slice()
        return ({ time }) => {
          p[axis] = -time
          if (mixed && time > 0.6) p[p.length - 3 + ((axis + 1) % 3)] = 2 * time
          deform("Silk", p)
        }
      })
      const input = encode({ scene: moving, frame: 9 })
      const {
        parts: [part],
      } = JSON.parse(kernel().compile("inspect", input))
      assert.ok(Math.abs(part.min[axis] + 0.9) < 1e-5, JSON.stringify(part))
      if (mixed) assert.ok(Math.abs(part.max[(axis + 1) % 3] - 1.8) < 1e-5)
    }
  }
})

test("the first controller pose sets the framing for a replay, even without later motion", async () => {
  const { Mesh } = await import("../dist/index.js")
  const cloth = new Mesh().surface([2, 1], (x, y) => [x, y, 0])
  const base = model({ fps: 10, duration: 0.5 }).mesh(cloth, { name: "Wool", dynamic: true })
  const render = (moves: boolean) =>
    replay(base, ({ deform }) => {
      const p = cloth.positions.slice()
      return ({ time }) => {
        p[2] = moves && time > 0.1 ? 7 : 6
        deform("Wool", p)
      }
    })
  const still = render(false).children[0].shape as any
  assert.equal(still.kind, "mesh")
  assert.equal(still.positions[2], 6)
  const animated = render(true).children[0].shape as any
  assert.deepEqual(
    animated.poses.map((p: any) => p.positions[2]),
    [6, 7]
  )
  assert.equal(cloth.positions[2], 0)
})

test("recording beyond the timeline preserves the baked animation curves", async () => {
  const { encode } = await import("../dist/loader.js")
  const { shot } = await import("../dist/index.js")
  const base = model({ fps: 10, duration: 0.2 }).sphere(1, { name: "Orbit", x: (t, n) => t * n })
  const scene = replay(
    base,
    ({ set }) =>
      ({ time }) =>
        set("Orbit", { y: time }),
    { fps: 10, frames: Array(8).fill({}) }
  )
  const original = JSON.parse(encode({ scene: base })).scene
  const recorded = JSON.parse(encode({ scene: shot(scene, { exposure: 1 }) })).scene
  assert.deepEqual(recorded.children[0].transform.x, original.children[0].transform.x)
  assert.deepEqual(recorded.children[0].transform.y.keys.at(-1), [0.7, 0.7])
  assert.equal(recorded.settings.duration, 0.8)
})

test("sampled functions keep every tick of a fractional frame rate in a compact stream", async () => {
  const { encode } = await import("../dist/loader.js")
  const { keys } = await import("../dist/index.js")
  const fps = 24000 / 1001,
    n = 240
  const samples = Array.from({ length: n + 1 }, (_, i) => [i / fps, Math.sin(0.21 * i)] as const)
  const scene = model({ fps, duration: n / fps }).box([1, 1, 1], {
    x: (t, i) => {
      assert.equal(t, samples[i][0])
      return samples[i][1]
    },
  })
  const explicit = model({ fps, duration: n / fps }).box([1, 1, 1], { x: keys(samples, "linear") })
  assert.ok(encode({ scene }).length < 12 * n + 512)
  for (const frame of [0, 1, 79, 141, 239]) {
    const inspect = (scene: typeof explicit) => kernel().compile("inspect", encode({ scene, frame }))
    assert.deepEqual(JSON.parse(inspect(scene)).parts, JSON.parse(inspect(explicit)).parts)
  }
})

test("a visibility predicate switches the whole branch on its authored frame", async () => {
  const { encode } = await import("../dist/loader.js")
  const { keys } = await import("../dist/index.js")
  const predicate = (_t: number, frame: number) => frame >= 2 && frame < 4
  const scene = model({ fps: 10, duration: 0.6 })
  scene.group("Grid", { visible: predicate }).sphere(1, { name: "Mark" })
  scene.box([1, 1, 1], { visible: t => t < 0.2 })
  const reference = model({ fps: 10, duration: 0.6 })
  reference
    .group("Grid", {
      visible: keys(
        [
          [0, 0],
          [0.2, 1],
          [0.4, 0],
        ],
        "step"
      ),
    })
    .sphere(1, { name: "Mark" })
  reference.box([1, 1, 1], {
    visible: keys(
      [
        [0, 1],
        [0.2, 0],
      ],
      "step"
    ),
  })
  for (const frame of [0, 1, 2, 3, 4, 5]) {
    const inspect = (scene: typeof reference) =>
      JSON.parse(kernel().compile("inspect", encode({ scene, frame }))).parts
    assert.deepEqual(inspect(scene), inspect(reference))
  }
  assert.throws(
    () =>
      encode({
        scene: model()
          .box([1, 1, 1], { visible: predicate })
          .sphere(1, { x: predicate as never }),
      }),
    /Invalid x/
  )
})

test("one callback drives three axes on the scene clock and can be shared", async () => {
  const { encode } = await import("../dist/loader.js")
  const fps = 24000 / 1001,
    duration = 12 / fps
  const frames: number[] = []
  const arc = (t: number, i: number) => {
    frames.push(i)
    return [Math.sin(t), i < 4 ? 0 : i, 4] as const
  }
  const scene = model({ fps, duration, camera: { from: arc, to: t => [0, t, 0] } })
    .light(arc, { to: t => [0, 0, t] })
    .sphere(1, { scale: t => [1 + t, 1, 1] })
  const expected = model({
    fps,
    duration,
    camera: { from: [Math.sin, (_, i) => (i < 4 ? 0 : i), 4], to: [0, t => t, 0] },
  })
    .light([Math.sin, (_, i) => (i < 4 ? 0 : i), 4], { to: [0, 0, t => t] })
    .sphere(1, { scale: [t => 1 + t, 1, 1] })
  const plain = (s: typeof scene) => JSON.parse(encode({ scene: s })).scene
  const actual = plain(scene),
    reference = plain(expected)
  assert.deepEqual(
    frames,
    Array.from({ length: 13 }, (_, i) => i)
  )
  assert.deepEqual(actual.settings, reference.settings)
  assert.deepEqual(actual.lights, reference.lights)
  assert.deepEqual(actual.children[0].transform, reference.children[0].transform)
  const bad = model({ camera: { from: (_t, i) => [0, i === 2 ? NaN : 1, 5] } })
  assert.throws(() => plain(bad), /from.*frame 2/)
  assert.throws(() => plain(model({ camera: { from: arc } }).sphere(1, { x: arc as never })), /Invalid x/)
})

test("held callback values keep only the boundaries needed for interpolation", async () => {
  const { encode } = await import("../dist/loader.js")
  const count = 6000,
    fps = 60
  const scene = model({ fps, duration: count / fps })
    .box([1, 1, 1], {
      x: (_t, i) => (i < 900 ? 0.1 : i < 2099 ? 2 : 0),
      y: () => 1,
      visible: (_t, i) => i >= 1000 && i < 3000,
    })
    .sphere(1, { visible: () => false })
  const [box, sphere] = JSON.parse(encode({ scene })).scene.children
  assert.equal(box.transform.y, 1)
  assert.equal(sphere.transform.visible, false)
  const data = (track: { keys: string }) => {
    const bytes = Buffer.from(track.keys, "base64")
    return Array.from(new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4))
  }
  assert.deepEqual(
    data(box.transform.x),
    [0, 0.1, 899 / fps, 0.1, 900 / fps, 2, 2098 / fps, 2, 2099 / fps, 0, 100, 0].map(Math.fround)
  )
  assert.equal(box.transform.visible.ease, "step")
  assert.deepEqual(data(box.transform.visible), [0, 0, 1000 / fps, 1, 3000 / fps, 0].map(Math.fround))
})

test("flat and extruded circles travel as primitives with full polygon detail", async t => {
  const { encode } = await import("../dist/loader.js")
  const dir = workspace(t)
  const scene = model(),
    polygons = model()
  for (const [i, segments] of [3, 7, 32, 96, 134, 1025].entries()) {
    const radius = 1.77 + i * 3.1,
      style = { name: "Disc" + i, x: i * 33, depth: (i % 2) * 0.5 }
    scene.circle(radius, { ...style, segments })
    polygons.polygon(
      Array.from({ length: segments }, (_, j) => {
        const a = (2 * Math.PI * j) / segments
        return [Math.cos(a) * radius, Math.sin(a) * radius] as const
      }),
      style
    )
  }
  assert.ok(encode({ scene }).length < 1800)
  const exportModel = (scene: typeof polygons) => {
    const output = join(dir, "discs.glb")
    kernel().compile("export", encode({ scene, output, freeze: true, frame: 0 }))
    return readFileSync(output)
  }
  assert.ok(exportModel(scene).equals(exportModel(polygons)))
})

test("restyling a scene never materializes a sequence outside the requested frame", async () => {
  const { shot } = await import("lichtkern")
  const built: number[] = []
  const scene = model({ fps: 4, duration: 1 }).box([1, 1, 1], { name: "Stone" })
  scene.sequence(
    {
      length: 4,
      bounds: [
        [0, 0, 0],
        [1, 1, 1],
      ],
      at(i) {
        built.push(i)
        return {
          positions: [
            [0, 0, 0],
            [1, 0, 0],
            [0, 1, i / 4],
          ],
          indices: [0, 1, 2],
        }
      },
    },
    { name: "Water" }
  )
  const change = shot(scene, { parts: { Stone: { x: 1 } } })
  assert.deepEqual(built, [])
  const blue = shot(change, { parts: { Water: { color: "#1749d3" } } })
  assert.deepEqual(built, [])
  const { parts } = await blue.inspect({ frame: 2, find: "Water/2" })
  assert.deepEqual(built, [2])
  assert.equal(parts[0].material?.color, "#1749d3")
})
