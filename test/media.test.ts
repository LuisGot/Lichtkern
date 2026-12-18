import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { workspace, api, run, pixels } from "./fixture.ts"

test("one timeline trims video and audio, including random seeks", t => {
  const root = workspace(t)
  const file = join(root, "scene.ts")
  const shot = join(root, "shot.png")
  const movie = join(root, "cut.mp4")
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=red:s=64x48:r=10:d=0.5",
    "-f",
    "lavfi",
    "-i",
    "color=blue:s=64x48:r=10:d=0.5",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=659:duration=1",
    "-filter_complex",
    "[0:v][1:v]concat=n=2:v=1:a=0[v]",
    "-map",
    "[v]",
    "-map",
    "2:a",
    join(root, "clip.mp4"),
  ])
  writeFileSync(
    file,
    `
    import { graphic } from "${api}"
    const s = graphic({ size:[64,48],fps:10,duration:1 })
    s.video("clip.mp4",[64,48],{ at:.2, offset:.2, duration:.6 })
    s.sound("clip.mp4",{ at:.2, offset:.2, duration:.6 })
    export default s`
  )
  const pick = (i: number) =>
    JSON.parse(run("inspect", file, "--pick", "30,20", "--frame", String(i), "--json")).parts
  assert.deepEqual(pick(0), [])
  assert.equal(pick(3).length, 1)
  assert.deepEqual(pick(8), [])
  function at(i: number) {
    run("render", file, "-o", shot, "--frame", String(i), "--samples", "1")
    return pixels(shot).subarray(0, 4)
  }
  assert.equal(at(0)[3], 0)
  assert.ok(at(4)[0] > 245)
  assert.ok(at(5)[2] > 245)
  assert.equal(at(8)[3], 0)
  run("render", file, "-o", movie, "--frames", "1:9", "--samples", "1")
  const frames = pixels(movie),
    bytes = 64 * 48 * 4
  assert.equal(frames.length, 8 * bytes)
  assert.ok(frames[3 * bytes] > 235 && frames[4 * bytes + 2] > 235)
  const pcm = execFileSync("ffmpeg", [
    "-v",
    "error",
    "-i",
    movie,
    "-ac",
    "1",
    "-ar",
    "48000",
    "-f",
    "s16le",
    "-",
  ])
  const volume = (time: number) => {
    const start = Math.round(time * 48000)
    let sum = 0
    for (let i = 0; i < 960; i++) sum += Math.abs(pcm.readInt16LE(2 * (start + i)))
    return sum / 960
  }
  assert.ok(volume(0.03) < 5 && volume(0.31) > 500 && volume(0.75) < 5)

  // Seeking into the middle of a source frame must show the same image as playback.
  writeFileSync(file, readFileSync(file, "utf8").replace("fps:10", "fps:60"))
  assert.ok(at(29)[0] > 245)
  assert.ok(at(30)[2] > 245)
  assert.ok(at(47)[2] > 245)
  run("render", file, "-o", movie, "--frames", "12:48", "--samples", "1")
  const mixed = pixels(movie)
  for (let k = 0; k < 36; ++k) assert.ok(mixed[k * bytes + (k < 18 ? 0 : 2)] > 235, "frame " + k)
})

test("a failed movie export preserves the previous result", t => {
  const root = workspace(t)
  const file = join(root, "scene.ts")
  const output = join(root, "cut.mp4")
  writeFileSync(
    file,
    `
    import { graphic } from "${api}"
    export default graphic({size:[64,48]}).circle(12).sound("missing.wav")`
  )
  writeFileSync(output, "previous")
  assert.throws(() => run("render", file, "-o", output))
  assert.equal(readFileSync(output, "utf8"), "previous")
})

test("render refuses to overwrite an input image", t => {
  const dir = workspace(t)
  const file = join(dir, "card.ts"),
    image = join(dir, "input.png")
  run("render", "examples/fader.ts", "-o", image, "--size", "64x64", "--samples", "1")
  const original = readFileSync(image)
  writeFileSync(
    file,
    `
    import { graphic } from "${api}"
    export default graphic({size:[64,64]}).image("./input.png",[32,32])
  `
  )
  assert.throws(() => run("render", file, "-o", image), /overwrite an input/)
  assert.deepEqual(readFileSync(image), original)
})

test("film cuts preserve source clocks, shots, picks and exact video ranges", t => {
  const root = workspace(t)
  const file = join(root, "scene.ts")
  const output = join(root, "film.png")
  const video = join(root, "trim.mp4")
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=659:duration=1",
    join(root, "cue.wav"),
  ])
  const intro = `
    import { film, model, graphic, shot } from "${api}"
    const title = graphic({size:[64,32], fps: 12, duration: 1, background:"#ff0000"})
      .circle(3, { name:"Dot", x: (t,n) => n*2, color:"#ffffff" })
      .sound("cue.wav", {at: .5, duration: .25})
    const cube = model({fps: 24, duration: 2, background:"#0000ff"})
      .box([1,1,1], {name:"Block",color:"#55cc88"})
    const movie = film({fps:24, size:[64,32]})
  `
  writeFileSync(
    file,
    intro +
      `
    export default movie.cut(title, {duration:.25, offset:.5})
      .cut(cube, {duration:.5}).cut(shot(title, {parts:{Dot:{x:4}}}), {duration:.25})
  `
  )
  function pick(frame: number, x: number) {
    return JSON.parse(run("inspect", file, "--pick", x + ",16", "--frame", String(frame), "--json"))
  }
  assert.equal(pick(0, 44).parts[0].path, "Dot")
  assert.equal(pick(0, 32).parts.length, 0)
  assert.equal(pick(6, 32).parts[0].path, "Block")
  assert.equal(pick(18, 36).parts[0].path, "Dot")
  assert.equal(pick(18, 32).parts.length, 0)
  assert.equal(pick(18, 32).frames, 24)
  run("render", file, "--frames", "5,6,17,18", "-o", output)
  const sheet = pixels(output)
  const corner = (x: number, y: number) => [...sheet.subarray((128 * y + x) * 4, (128 * y + x) * 4 + 3)]
  assert.deepEqual(corner(0, 0), [255, 0, 0])
  assert.deepEqual(corner(64, 0), corner(0, 32))
  assert.ok(corner(64, 0)[2] > corner(64, 0)[0])
  assert.deepEqual(corner(64, 32), corner(0, 0))
  run("render", file, "--frames", "5:19", "-o", video)
  const track = execFileSync("ffmpeg", [
    "-v",
    "error",
    "-i",
    video,
    "-f",
    "s16le",
    "-ac",
    "1",
    "-ar",
    "48000",
    "-",
  ])
  assert.ok(track.subarray(0, 3200).some(x => x > 30))
  assert.ok(track.subarray(12000, 24000).every(x => x === 0))
  const frames = pixels(video)
  assert.equal(frames.length, 14 * 64 * 32 * 4)
  for (let i = 0; i < 14; i++) {
    const p = i * 64 * 32 * 4
    assert.equal(frames[p] > frames[p + 2], i === 0 || i === 13)
  }
  const response = execFileSync(process.execPath, ["dist/cli.js", "preview", file, "-o", output, "--json"], {
    input: [6, 18, 0].map(frame => JSON.stringify({ frame })).join("\n"),
    encoding: "utf8",
    timeout: 15000,
  })
  assert.deepEqual(
    response
      .trim()
      .split("\n")
      .map(line => JSON.parse(line).frame),
    [0, 6, 18, 0]
  )
  assert.throws(() => run("export", file, "-o", join(root, "film.glb")), /individual scene/i)
  writeFileSync(
    file,
    intro + "export default movie.cut(title.frame(6),{duration:.5}).cut(cube,{duration:.25})"
  )
  assert.equal(pick(11, 44).parts[0].path, "Dot")
  assert.equal(pick(12, 32).parts[0].path, "Block")
  run("render", file, "--frames", "3:15", "-o", video)
  const held = pixels(video)
  assert.equal(held.length, 12 * 64 * 32 * 4)
  for (let i = 0; i < 12; i++) {
    const p = (i * 64 * 32 + 16 * 64 + 44) * 4
    assert.equal(held[p] > 190 && held[p + 1] > 190, i < 9)
  }
  const audio = execFileSync("ffprobe", [
    "-v",
    "error",
    "-select_streams",
    "a",
    "-show_entries",
    "stream=index",
    "-of",
    "csv=p=0",
    video,
  ])
  assert.equal(audio.length, 0)
  writeFileSync(file, intro + "export default movie.cut(title.frame(12),{duration:1})")
  assert.throws(() => run("inspect", file), /frame.*(outside|inside)/i)
  writeFileSync(file, intro + "export default movie.cut(title,{offset:.8,duration:.5})")
  assert.throws(() => run("inspect", file), /cut.*duration/i)
})

test("MP4 preserves BT.709 planes and centered chroma on unaligned frames", t => {
  const root = workspace(t)
  const file = join(root, "bars.ts"),
    video = join(root, "bars.mp4")
  writeFileSync(
    file,
    `
    import { graphic } from "${api}"
    export default graphic({size:[322,90],fps:10,duration:.6,background:"#0000ff"})
      .rect([160,90],{color:"#ff0000",x:t=>-81+324*t})
  `
  )
  run("render", file, "-o", video, "--samples", "1")
  const metadata = JSON.parse(
    execFileSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", video], { encoding: "utf8" })
  ).streams[0]
  assert.equal(metadata.chroma_location, "center")
  assert.equal(metadata.color_range, "tv")
  assert.equal(metadata.color_space, "bt709")
  const yuv = execFileSync("ffmpeg", [
    "-v",
    "error",
    "-i",
    video,
    "-pix_fmt",
    "yuv420p",
    "-f",
    "rawvideo",
    "-",
  ])
  const frame = 322 * 90,
    stride = frame * 1.5
  assert.equal(yuv.length, 6 * stride)
  for (const f of [0, 5]) {
    const start = f * stride
    for (const [x, red] of [
      [12, f === 0],
      [310, f === 5],
    ] as const) {
      const y = start + 322 * 84 + x,
        uv = start + frame + 42 * 161 + x / 2
      const value = [yuv[y], yuv[uv], yuv[uv + frame / 4]]
      const reference = red ? [63, 102, 240] : [32, 240, 118]
      value.forEach((v, i) => assert.ok(Math.abs(v - reference[i]) < 4, value.toString()))
    }
  }
})

test("a photograph keeps the selected source frame in rendering, picking and GLB", t => {
  const root = workspace(t)
  const file = join(root, "print.ts"),
    out = join(root, "print.png"),
    glb = join(root, "print.glb")
  writeFileSync(
    file,
    `
    import { graphic } from "${api}"
    const dot=graphic({size:[32,16], fps:2,duration:2})
      .rect([16,16], { x:t=>-8+16*t, color:"#a01339" })
    export default graphic({size:[32,16],fps:30}).image(dot.frame(2),[32,16])`
  )
  for (const n of ["0", "25"]) {
    run("render", file, "--frame", n, "--samples", "1", "-o", out)
    const row = pixels(out)
    assert.equal(row.subarray(8 * 4, 9 * 4).toString("hex"), "00000000")
    assert.equal(row.subarray(24 * 4, 25 * 4).toString("hex"), "a01339ff")
  }
  assert.deepEqual(JSON.parse(run("inspect", file, "--json", "--pick", "8,8")).parts, [])
  const { warnings } = JSON.parse(run("export", file, "-o", glb, "--json"))
  assert.doesNotMatch(warnings.join(" "), /first frame/)
  const data = readFileSync(glb),
    end = 20 + data.readUInt32LE(12)
  const doc = JSON.parse(data.toString("utf8", 20, end))
  const { byteOffset, byteLength } = doc.bufferViews[doc.images[0].bufferView]
  const image = join(root, "map.png")
  writeFileSync(image, data.subarray(end + 8 + byteOffset, end + 8 + byteOffset + byteLength))
  assert.deepEqual(pixels(image), pixels(out))
})

test("an overlay preserves the plate outside the drawing, even when trimming a shot with sound", t => {
  const dir = workspace(t)
  const film = join(dir, "subtitled.mp4"),
    plate = join(dir, "original.mp4"),
    file = join(dir, "caption.ts")
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=96x64:r=12:d=1",
    "-f",
    "lavfi",
    "-i",
    "sine=550:d=1",
    "-colorspace",
    "bt709",
    "-c:v",
    "libx264",
    "-c:a",
    "aac",
    plate,
  ])
  execFileSync("ffmpeg", ["-v", "error", "-i", plate, "-vn", join(dir, "tone.wav")])
  writeFileSync(
    file,
    `
    import { graphic } from "${api.href}"
    export default graphic({size:[96,64],fps:12,duration:1})
      .rect([20,12],{color:"#ff0000"}).sound("tone.wav")
  `
  )
  const args = ["render", file, "--frames", "3:8", "--over", plate]
  const raw = (p: string) =>
    execFileSync("ffmpeg", ["-v", "error", "-i", p, "-an", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-"])
  const source = raw(plate)
  assert.throws(() => run(...args, "-o", plate), /overwrite/)
  assert.throws(() => run(...args, "-o", join(dir, "still.png")), /MP4/)
  run(...args, "-o", film)
  const result = raw(film)
  const bytes = (96 * 64 * 3) / 2
  assert.equal(result.length, bytes * 5)
  for (let f = 0; f < 5; f++) {
    for (let i = 0; i < bytes; i++) {
      const luma = i < 96 * 64,
        width = luma ? 96 : 48,
        height = luma ? 64 : 32
      const x = i % width,
        y = Math.floor(i / width) % height
      if (Math.abs(x - width / 2) > width * 0.2 || Math.abs(y - height / 2) > height * 0.2)
        assert.equal(result[f * bytes + i], source[(f + 3) * bytes + i], "changed the plate")
    }
    assert.ok(Math.abs(result[f * bytes + 32 * 96 + 48] - 63) <= 1)
  }
  const audio = execFileSync("ffprobe", [
    "-v",
    "error",
    "-select_streams",
    "a:0",
    "-show_entries",
    "stream=codec_name",
    "-of",
    "csv=p=0",
    film,
  ])
  assert.equal(audio.toString().trim(), "aac")
})

test("mixed frame rates inspect the exact frame rendered in a film and on a sheet", t => {
  const dir = workspace(t)
  const file = join(dir, "rate.ts")
  writeFileSync(
    file,
    `
  import { graphic, film } from "lichtkern"
  const tile=graphic({size:[100,100], fps:2, background:"#000"})
    .rect([10,10],{name:"Tile",x:t=>80*t,color:"#fff"})
  export default film({size:[100,100],fps:4}).cut(tile).cut(tile.frame(0),{duration:.5})
 `
  )
  const png = join(dir, "frame.png")
  run("render", file, "-o", png, "--frame", "1")
  assert.ok(pixels(png)[4 * (50 * 100 + 90)] > 240)
  const inspect = (x: number, ...options: string[]) =>
    JSON.parse(run("inspect", file, "--pick", x + ",50", "--json", ...options))
  for (const frame of [1, 3]) {
    const hit = inspect(90, "--frame", String(frame))
    assert.equal(hit.parts[0]?.path, "Tile")
    assert.equal(hit.secondsInScene, 0.5)
    assert.equal(hit.frame, frame)
    assert.equal(hit.fps, 4)
    assert.equal(hit.frames, 6)
    assert.equal(hit.cut, 1)
  }
  const sheet = inspect(190, "--frames", "0,3")
  assert.equal(sheet.parts[0]?.path, "Tile")
  assert.deepEqual(sheet.tile, { index: 1, view: "camera", frame: 3, at: [90, 50] })
  const hold = inspect(50, "--frame", "5")
  assert.equal(hold.cut, 2)
  assert.equal(hold.secondsInScene, 0)
  assert.equal(hold.parts[0]?.path, "Tile")
})
