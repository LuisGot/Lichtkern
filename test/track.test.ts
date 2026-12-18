import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { graphic } from "lichtkern"
import { cornerPin, trackPlane, type Quad } from "../dist/track.js"
import { api, run, pixels, workspace } from "./fixture.ts"

test("a pinned still samples one quad and its surface follows the same corners", async t => {
  const size = [96, 48] as const
  const square = (x: number): Quad => [
    [x, 8],
    [x + 24, 8],
    [x + 24, 32],
    [x, 32],
  ]
  const frames = [square(4), square(34), square(64)]
  let reads = 0
  Object.defineProperty(frames, 2, {
    get: () => {
      reads++
      return square(64)
    },
  })
  const ink = graphic({ size, background: "#ff0000" })
  const layer = cornerPin({ src: "plate.mp4", size, fps: 3, frames }, ink, { blend: "screen" })
  const scene = graphic({ size, fps: 3 }).place(layer, { name: "Lid", only: "Insert" })
  assert.equal(reads, 0)
  const dir = workspace(t)
  const file = join(dir, "insert.png")
  await scene.render(file, { frame: 1 })
  assert.equal(reads, 0)
  const rgba = pixels(file)
  assert.equal(rgba[(20 * 96 + 46) * 4], 255)
  assert.equal(rgba[(20 * 96 + 76) * 4 + 3], 0)
  for (const [frame, x] of [16, 46, 76].entries()) {
    const { parts } = await scene.inspect({ frame, pick: [x, 20] })
    assert.equal(parts[0]?.path, "Lid/Insert")
    assert.ok(parts[0].uv?.every(v => Math.abs(v - 0.5) < 0.03))
  }
  const model = await scene.export(join(dir, "mark.glb"))
  assert.match(model.warnings.join(" "), /blend modes/i)
})

test("a replacement stays on an unmarked plane under perspective, a passing occluder and changing light", async t => {
  const dir = workspace(t)
  const w = 384,
    h = 256,
    n = 24
  const pixels = Buffer.alloc(w * h * n)
  const truth: Quad[] = []
  for (let f = 0; f < n; f++) {
    const t = f / n,
      angle = -0.31 + 0.52 * t,
      s = Math.sin(angle),
      c = Math.cos(angle)
    const scale = 0.87 + 0.23 * t
    const px = 144 + 104 * t,
      py = 138 + 11 * Math.sin(6 * t),
      tilt = 0.0014 * t
    const corners = ([u, v]: number[]) => {
      const k = scale / (1 + tilt * u)
      return [px + k * (c * u - s * v), py + k * (s * u + c * v)] as const
    }
    truth.push([corners([-88, -59]), corners([88, -59]), corners([88, 59]), corners([-88, 59])] as const)
    for (let i = 0; i < w * h; i++) {
      const x = (i % w) + 0.5 - px,
        y = Math.floor(i / w) + 0.5 - py,
        a = c * x + s * y,
        b = c * y - s * x
      const u = a / (scale - tilt * a),
        v = b / (scale - tilt * a)
      const grain =
        24 * Math.sin(0.31 * u + 0.27 * v) +
        43 * Math.sin(0.12 * u - 0.17 * v) +
        21 * Math.cos(0.22 * v - 0.06 * u) +
        16 * Math.sin(0.65 * u) * Math.cos(0.43 * v) +
        13 * Math.cos(0.07 * v + 0.19 * u)
      const occluded = f >= 10 && f < 16 && Math.abs(x + 143 - 11 * f) < 9
      const inside = Math.abs(u) < 94 && Math.abs(v) < 65
      pixels[f * w * h + i] = occluded
        ? 23
        : inside
          ? Math.round(115 + 27 * t + grain * (0.72 + 0.21 * t))
          : 42
    }
  }
  const input = join(dir, "plane.mp4")
  execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "gray",
      "-s",
      w + "x" + h,
      "-r",
      "24",
      "-i",
      "-",
      "-codec:v",
      "libx264",
      "-crf",
      "15",
      "-pix_fmt",
      "yuv420p",
      input,
    ],
    { input: pixels }
  )
  const take = await trackPlane(input, truth[0])
  assert.equal(take.frames.length, n)
  assert.deepEqual(take.size, [w, h])
  assert.equal(take.fps, 24)
  const errors = take.frames.flatMap((corners, i) =>
    corners.map(([x, y], j) => Math.hypot(x - truth[i][j][0], y - truth[i][j][1]))
  )
  assert.ok(Math.max(...errors) < 1.5, JSON.stringify(errors))
  assert.ok(errors.reduce((s, n) => s + n) / errors.length < 0.35)
  const scene = join(dir, "replace.ts")
  writeFileSync(
    scene,
    `
    import { graphic } from "${api}"
    import { cornerPin } from "${new URL("../dist/track.js", import.meta.url)}"
    const art=graphic({size:[160,100]})
    art.rect([160,100],{color:"#1166dd"})
    art.circle(9,{color:"#ffcc11"})
    export default cornerPin(${JSON.stringify(take)},art)
  `
  )
  const png = join(dir, "result.png")
  run("render", scene, "--frame", "23", "--samples", "1", "-o", png)
  const rgb = execFileSync("ffmpeg", ["-v", "error", "-i", png, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"])
  const frame = truth[23]
  const at = (x: number, y: number) => [...rgb.subarray(3 * (x + w * y), 3 * (x + w * y + 1))]
  assert.deepEqual(at(244, 135), [255, 204, 17])
  for (const [x, y] of frame) {
    const [r, g, b] = at(Math.round(x * 0.83 + 244 * 0.17), Math.round(y * 0.83 + 135 * 0.17))
    assert.ok(b > 200 && g < 116 && r < 35)
  }
  assert.ok(at(4, 4)[0] < 70)
})

test("flat shots and folded quadrilaterals fail with a useful diagnostic", async t => {
  const dir = workspace(t)
  const input = join(dir, "plane.mp4")
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=gray:size=96x64:duration=1",
    "-codec:v",
    "libx264",
    input,
  ])
  const [a, b, c, d] = [
    [17, 12],
    [79, 12],
    [79, 52],
    [17, 52],
  ] as const
  await assert.rejects(trackPlane(input, [a, b, d, c]), /convex/)
  await assert.rejects(trackPlane(input, [a, b, c, d]), /frame 1.*detail/)
})

test("printed ink inherits exposure from the moving plate in linear light", t => {
  const dir = workspace(t)
  const input = join(dir, "plate.mp4")
  const size = [64, 40]
  execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "-s",
      size.join("x"),
      "-framerate",
      "24",
      "-i",
      "-",
      "-codec:v",
      "libx264rgb",
      "-crf",
      "0",
      input,
    ],
    { input: Buffer.concat([90, 181].map(i => Buffer.alloc(64 * 40 * 3, i))) }
  )
  const scene = join(dir, "ink.ts")
  for (const blend of ["multiply", "screen"]) {
    writeFileSync(
      scene,
      `
      import {graphic} from "${api}"
      import {cornerPin} from "${new URL("../dist/track.js", import.meta.url)}"
      const plate={src:"plate.mp4",size:[64,40],fps:24,frames:[0,1].map(x=>[[9+x,7],[56+x,9],[48,33],[11+x,30]])}
      const ink=graphic({size:[32,16]}).rect([32,16],{color:"#ff8000"})
      export default cornerPin(plate,ink,{blend:"${blend}"})
    `
    )
    const pass = JSON.parse(
      run(
        "render",
        scene,
        "-o",
        join(dir, "id.png"),
        "--pass",
        "id",
        "--frame",
        "1",
        "--pick",
        "31,20",
        "--json"
      )
    )
    assert.equal(pass.pick.part.path, "Insert")
    assert.deepEqual(pass.pick.rgba, [...pass.pick.part.idRgb, 255])
    assert.deepEqual(
      pass.visible.map((p: { path: string }) => p.path),
      ["Plate", "Insert"]
    )
    for (const [f, v] of [90, 181].entries()) {
      const output = join(dir, "ink.png")
      run("render", scene, "--frame", String(f), "--samples", "1", "-o", output)
      const rgb = execFileSync("ffmpeg", [
        "-v",
        "error",
        "-i",
        output,
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-",
      ])
      const offset = 3 * (64 * 20 + 31)
      assert.equal(rgb[0], v)
      const linear = (x: number) => ((x / 255 + 0.055) / 1.055) ** 2.4
      const a = linear(v),
        b = linear(128)
      const mixed = blend === "multiply" ? a * b : 1 - (1 - a) * (1 - b)
      const green = 255 * (1.055 * mixed ** (1 / 2.4) - 0.055)
      assert.equal(rgb[offset], blend === "multiply" ? v : 255)
      assert.ok(Math.abs(rgb[offset + 1] - green) <= 1)
      assert.equal(rgb[offset + 2], blend === "multiply" ? 0 : v)
    }
  }
})

test("a moving band of light cannot drag a stationary print with it", async t => {
  const dir = workspace(t)
  const w = 260,
    h = 164,
    n = 21
  const pixels = Buffer.alloc(w * h * n)
  for (let f = 0; f < n; f++)
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const ink =
          Math.cos(0.24 * x + 0.27 * y) * 5 +
          Math.sin(0.18 * x - 0.21 * y) * 8 +
          8 * Math.sin(0.31 * x) * Math.cos(0.34 * y) +
          5 * Math.sin(0.06 * x - 0.09 * y)
        const light = 58 * Math.exp(-((x + 0.38 * y - 19 * f) ** 2) / 4900) + (0.07 * f * x) / 6
        pixels[(f * h + y) * w + x] = Math.round(95 + ink + light)
      }
  const input = join(dir, "sweep.mkv")
  execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "gray",
      "-s",
      w + "x" + h,
      "-r",
      "30",
      "-i",
      "-",
      "-codec:v",
      "ffv1",
      input,
    ],
    { input: pixels }
  )
  const first: Quad = [
    [24, 15],
    [239, 15],
    [239, 139],
    [24, 139],
  ]
  const { frames } = await trackPlane(input, first)
  const errors = frames.flatMap(q => q.map(([x, y], j) => Math.hypot(x - first[j][0], y - first[j][1])))
  const mean = errors.reduce((s, n) => s + n) / errors.length
  assert.ok(mean < 0.2 && Math.max(...errors) < 0.7, JSON.stringify({ mean, max: Math.max(...errors) }))
})
