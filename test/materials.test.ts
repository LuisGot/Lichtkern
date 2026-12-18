import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import validator from "gltf-validator"
import { glbJSON, workspace, api, run, pixels } from "./fixture.ts"

test("PNG planes preserve orientation, colors, alpha and embedded GLB UVs", async t => {
  const root = workspace(t)
  const file = join(root, "scene.ts")
  const output = join(root, "shot.png")
  const model = join(root, "asset.glb")
  const values = Buffer.from([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 128, 0, 0, 0, 0])
  execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgba",
      "-s",
      "2x2",
      "-i",
      "-",
      "-frames:v",
      "1",
      join(root, "test.png"),
    ],
    { input: values }
  )
  writeFileSync(
    file,
    `
    import { graphic } from "${api}"
    export default graphic({size:[2,2]}).image("test.png",[2,2])
  `
  )
  run("render", file, "-o", output, "--samples", "1")
  assert.deepEqual(pixels(output), values)
  const pick = (pixel: string) => JSON.parse(run("inspect", file, "--pick", pixel, "--json")).parts
  assert.deepEqual(pick("1,1"), [])
  const [ink] = pick("0,1")
  assert.deepEqual(ink.uv, [0.25, 0.75])
  assert.ok(Math.abs(ink.material.opacity - 128 / 255) < 1e-5)
  assert.equal(ink.material.color, "#ffffff")
  run("export", file, "-o", model)
  const data = readFileSync(model)
  const { issues } = await validator.validateBytes(new Uint8Array(data))
  assert.equal(issues.numErrors + issues.numWarnings, 0, JSON.stringify(issues.messages))
  const json = glbJSON(data)
  assert.equal(json.images[0].mimeType, "image/png")
  assert.equal(json.materials[0].pbrMetallicRoughness.baseColorTexture.index, 0)
  assert.ok(json.meshes[0].primitives[0].attributes.TEXCOORD_0 >= 0)
})

test("translucent surfaces follow the camera, keep alpha and export as blended PBR", async t => {
  const root = workspace(t)
  const file = join(root, "glass.ts"),
    out = join(root, "image.png"),
    glb = join(root, "glass.glb")
  writeFileSync(
    file,
    `
    import {model} from "${api}"
    export default model({size:[64,32],background:"transparent",bloom:0,fps:4,duration:1,
      camera:{from:[0,0,t=>t===0?4:-4],to:[0,0,0],ortho:2}})
      .rect([1,1],{name:"Red",z:.2,color:"#ff0000",material:{opacity:.5,unlit:true}})
      .rect([1,1],{name:"Blue",z:-.2,color:"#0000ff",material:{opacity:t=>t<.5?.5:0,unlit:true}})
      .rect([1,1],{name:"Tint",x:1.4,color:"#c4d2ff",material:{opacity:.3}})`
  )
  function sample(frame: number, x = 32) {
    run("render", file, "--frame", String(frame), "--samples", "128", "-o", out)
    const data = pixels(out)
    // Cycles samples coverage stochastically. Average an interior patch.
    return Array.from({ length: 4 }, (_, band) => {
      let sum = 0
      for (let y = 12; y < 20; y++) for (let i = x - 3; i < x + 3; i++) sum += data[4 * (64 * y + i) + band]
      return sum / 48
    })
  }
  const front = sample(0),
    back = sample(1)
  assert.ok(Math.abs(front[3] - 191) <= 1 && front[0] > front[2] && front[2] > 100)
  assert.ok(Math.abs(back[3] - 191) <= 1 && back[2] > back[0] && back[0] > 100)
  assert.ok(Math.abs(sample(2)[3] - 128) <= 1)
  assert.ok(Math.abs(sample(0, 54)[3] - 76.5) < 2)
  run("export", file, "-o", glb)
  const data = readFileSync(glb)
  const { materials } = glbJSON(data)
  assert.equal(materials.length, 3)
  for (const material of materials) assert.equal(material.alphaMode, "BLEND")
  assert.equal((await validator.validateBytes(data)).issues.numErrors, 0)
})

test("intersecting panes and both sides of a curved shell blend per pixel", t => {
  const root = workspace(t)
  const file = join(root, "panes.ts"),
    out = join(root, "panes.png")
  writeFileSync(
    file,
    `
    import {model} from "${api}"
    export default model({size:[160,80],background:"transparent",bloom:0,
      camera:{from:[0,0,6],to:[0,0,0],ortho:2}})
      .rect([1.7,1.3],{x:-1,ry:30,color:"#ff0000",material:{opacity:.5,unlit:true}})
      .rect([1.7,1.3],{x:-1,ry:-30,color:"#0000ff",material:{opacity:.5,unlit:true}})
      .sphere(.8,{x:1,material:{opacity:.5}})`
  )
  run("render", file, "--samples", "128", "-o", out)
  const data = pixels(out)
  const rgba = (x: number) => data.subarray((160 * 40 + x) * 4, (160 * 40 + x + 1) * 4)
  for (const x of [18, 55, 120]) {
    const mean = Array.from({ length: 12 }, (_, i) => rgba(x + i - 6)[3]).reduce((a, b) => a + b) / 12
    assert.ok(Math.abs(mean - 191.25) < 3, "opacity at " + x + ": " + mean)
  }
  assert.equal(data[3], 0)
  assert.ok(rgba(18)[0] > rgba(18)[2] && rgba(55)[2] > rgba(55)[0])
})

test("scenes paint live textures and bake the first frame once per GLB", async t => {
  const root = workspace(t)
  const file = join(root, "scene.ts")
  const output = join(root, "frame.png")
  const model = join(root, "asset.glb")
  writeFileSync(
    file,
    `
    import { graphic } from "${api}"
    const face = graphic({size:[32,16], fps:2, duration:2})
      .rect([16,16], { x: t => -8 + 16*t, color:"#e54011" })
    export default graphic({size:[64,16], fps:4, duration:2})
      .image(face, [32,16], {x:-16, name:"Left"})
      .rect([32,16], {x:16, name:"Right", material:{map:face}})
  `
  )
  const row = (frame: number) => {
    run("render", file, "--frame", String(frame), "-o", output, "--samples", "1")
    const data = pixels(output)
    return [8, 24, 40, 56].map(x => data.subarray(x * 4, x * 4 + 4).toString("hex"))
  }
  const red = "e54011ff",
    empty = "00000000"
  assert.deepEqual(row(0), [red, empty, red, empty])
  assert.deepEqual(row(4), [empty, red, empty, red])
  const pick = (x: number) =>
    JSON.parse(run("inspect", file, "--pick", x + ",8", "--frame", "4", "--json")).parts
  assert.deepEqual(pick(8), [])
  assert.equal(pick(56)[0].path, "Right")
  for (const [args, left, right] of [
    [[], red, empty],
    [["--frame", "4"], empty, red],
  ] as const) {
    const { warnings } = JSON.parse(run("export", file, "-o", model, "--json", ...args))
    assert.equal(warnings.join(" ").includes("first frame"), !args.length)
    const data = readFileSync(model)
    const { issues } = await validator.validateBytes(new Uint8Array(data))
    assert.equal(issues.numErrors + issues.numWarnings, 0, JSON.stringify(issues.messages))
    const length = data.readUInt32LE(12)
    const json = JSON.parse(data.toString("utf8", 20, 20 + length))
    assert.equal(json.images.length, 1)
    const view = json.bufferViews[json.images[0].bufferView]
    const start = length + 28 + view.byteOffset
    writeFileSync(output, data.subarray(start, start + view.byteLength))
    const frame = pixels(output)
    assert.equal(frame.subarray(32, 36).toString("hex"), left)
    assert.equal(frame.subarray(96, 100).toString("hex"), right)
  }
})

test("texture cycles and overwriting a nested asset fail before rendering", t => {
  const root = workspace(t)
  const file = join(root, "scene.ts")
  const output = join(root, "input.png")
  writeFileSync(
    file,
    `
    import { graphic, model } from "${api}"
    const a=graphic(), b=model()
    b.box([1,1,1],{material:{map:a}})
    export default a.image(b,[64,64])
  `
  )
  assert.throws(() => run("inspect", file), /texture cycle/i)
  writeFileSync(
    file,
    `
    import { graphic, model } from "${api}"
    const label=graphic().image("input.png",[64,64])
    export default model().box([1,1,1],{material:{map:label}})
  `
  )
  assert.throws(() => run("render", file, "-o", output), /overwrite/)
})

test("lit surfaces use linear normal and ORM channels and keep both maps editable in GLB", async t => {
  const root = workspace(t)
  const file = join(root, "scene.ts"),
    output = join(root, "part.glb")
  for (const [name, rgb] of [
    ["grain", [230, 128, 204]],
    ["finish", [0, 128, 64]],
  ] as const) {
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
        "1x1",
        "-i",
        "-",
        "-frames:v",
        "1",
        join(root, name + ".png"),
      ],
      { input: Buffer.from(rgb) }
    )
  }
  writeFileSync(
    file,
    `
    import {model} from "${api}"
    const m=model({size:[96,32],sun:{intensity:0},ambient:1,
      camera:{from:[0,0,6],to:[0,0,0],ortho:2}})
    const finish={normalMap:"grain.png",ormMap:"finish.png"}
    export default m.rect([1.8,1.8],{name:"Tile",x:-2,material:finish})
      .rect([1.8,1.8],{name:"Bare",roughness:.5})
      .rect([1.8,1.8],{name:"Scaled",x:2,...finish,roughness:.5,metallic:.5})
  `
  )
  const pass = (name: string) => join(root, name + ".png")
  const [tile] = JSON.parse(run("inspect", file, "--find", "Tile", "--json")).parts
  assert.ok(tile.material.normalMap && tile.material.ormMap)
  assert.throws(() => run("render", file, "-o", pass("finish")), /overwrite an input/)
  run("export", file, "-o", output)
  const data = readFileSync(output)
  const { issues } = await validator.validateBytes(new Uint8Array(data))
  assert.equal(issues.numErrors + issues.numWarnings, 0, JSON.stringify(issues.messages))
  const info = glbJSON(data)
  assert.equal(info.images.length, 2)
  const [base, bare, scaled] = info.materials
  assert.equal(bare.normalTexture, undefined)
  assert.equal(base.normalTexture.index, scaled.normalTexture.index)
  assert.notEqual(base.normalTexture.index, base.occlusionTexture.index)
  assert.equal(base.occlusionTexture.index, base.pbrMetallicRoughness.metallicRoughnessTexture.index)
  assert.equal(base.pbrMetallicRoughness.roughnessFactor, 1)
  assert.equal(base.pbrMetallicRoughness.metallicFactor, 1)
  assert.equal(scaled.pbrMetallicRoughness.metallicFactor, 0.5)
})

test("a folding mesh exports tangent animation", async t => {
  const dir = workspace(t)
  const scene = join(dir, "fold.ts"),
    model = join(dir, "hinge.glb")
  const data = Buffer.alloc(256 * 128 * 3)
  for (let i = 0; i < data.length; i += 3) {
    data[i] = 255
    data[i + 1] = ((i / 3) % 2) * 255
  }
  for (const [name, rgb] of [
    ["strip", data],
    ["normal", Buffer.from([128, 128, 255])],
  ] as const) {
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
        name === "strip" ? "256x128" : "1x1",
        "-i",
        "-",
        "-frames:v",
        "1",
        join(dir, name + ".png"),
      ],
      { input: rgb }
    )
  }
  writeFileSync(
    scene,
    `
    import {model} from "${api}"
    const panel=(z:number)=>({
      positions:[[-2,-1,0],[0,-1,0],[2,-1,z],[-2,1,0],[0,1,0],[2,1,z]],
      uv:[[0,1],[1,1],[0,1],[0,0],[1,0],[0,0]],
      indices:[0,1,4,0,4,3,1,2,5,1,5,4]
    })
    export default model({size:[100,50],fps:4,camera:{from:[0,0,6],to:[0,0,0],ortho:2}})
      .morph([panel(0),panel(1)],{morph:t=>t,normalMap:"normal.png",ormMap:"strip.png"})
  `
  )
  run("export", scene, "-o", model)
  const glb = readFileSync(model)
  const { issues } = await validator.validateBytes(new Uint8Array(glb))
  assert.equal(issues.numErrors + issues.numWarnings, 0, JSON.stringify(issues.messages))
  const length = glb.readUInt32LE(12)
  const doc = JSON.parse(glb.toString("utf8", 20, 20 + length))
  const mesh = doc.meshes[0].primitives[0]
  assert.equal(doc.accessors[mesh.attributes.TANGENT].count, 8)
  const pose = doc.accessors[mesh.targets[0].TANGENT]
  assert.equal(pose.count, 8)
  const offset = 28 + length + doc.bufferViews[pose.bufferView].byteOffset
  assert.ok(glb.readFloatLE(offset + 5 * 12 + 8) < -0.3)
})

test("procedural color and relief share one texture each across surfaces, GLB and drawings", async t => {
  const { texture, bump, model, graphic } = await import("lichtkern")
  const dir = workspace(t)
  const map = texture([16, 8], u => (u < 0.5 ? [1, 0, 0] : [0, 0, 1]))
  const normalMap = bump(16, (u, v) => Math.sin(Math.PI * 2 * u) + Math.cos(Math.PI * 2 * v), 0.3)
  const plate = model()
  for (let i = 0; i < 8; i++) plate.box([2, 1, 0.1], { name: "Tile " + i, x: i * 3, map, normalMap })
  const glb = join(dir, "tiles.glb"),
    image = join(dir, "tiles.png")
  await plate.export(glb)
  const bin = readFileSync(glb)
  const doc = glbJSON(bin)
  assert.equal(doc.images.length, 2)
  assert.ok(
    doc.materials.every(
      (m: { normalTexture?: unknown; alphaMode?: string }) => m.normalTexture && !m.alphaMode
    )
  )
  assert.ok(
    doc.meshes.every(
      (m: { primitives: { attributes: { TANGENT?: number } }[] }) =>
        m.primitives[0].attributes.TANGENT != null
    )
  )
  await graphic({ size: [16, 8] })
    .rect([16, 8], { map })
    .render(image)
  const pixels = execFileSync("ffmpeg", [
    "-v",
    "error",
    "-i",
    image,
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgb24",
    "-",
  ])
  assert.deepEqual([...pixels.subarray(0, 3)], [255, 0, 0])
  assert.deepEqual([...pixels.subarray(-3)], [0, 0, 255])
  assert.throws(() => texture(4, () => [1, NaN, 2]), /channel/i)
})

test("an animated graphic on a 3D surface follows stills, movies and backward seeks", async t => {
  const { graphic, model } = await import("lichtkern")
  const dir = workspace(t)
  const dial = graphic({ size: [32, 16], fps: 2, background: "#0010ee" }).rect([32, 16], {
    color: "#ef1400",
    visible: t => t < 0.5,
  })
  const scene = model({ size: [64, 32], fps: 4, camera: { from: [0, 0, 3], ortho: 1, to: [0, 0, 0] } }).image(
    dial,
    [2, 1],
    { name: "Dial" }
  )
  const stage = await scene.blender()
  t.after(() => stage.close())
  const image = join(dir, "readout.png"),
    film = join(dir, "readout.mp4")
  const red = (data: Buffer, i = 0) => {
    const j = (i * 64 * 32 + 16 * 64 + 32) * 4
    return data[j] > data[j + 2]
  }
  for (const frame of [3, 0, 2]) {
    const result = await stage.render(image, { frame, samples: 1 })
    assert.equal(red(pixels(image)), frame < 2)
    assert.doesNotMatch(result.warnings.join(" "), /first frame/)
  }
  await stage.render(film, { frames: [1, 4], samples: 1 })
  const data = pixels(film)
  assert.deepEqual(
    [0, 1, 2].map(i => red(data, i)),
    [true, false, false]
  )
})

test("graphic ID masks see through transparent maps and never blend part numbers", t => {
  const dir = workspace(t)
  const file = join(dir, "layers.ts"),
    output = join(dir, "ids.png")
  writeFileSync(
    file,
    `
  import { graphic } from "lichtkern"
  const paint = {width:2,height:1,rgba:new Uint8ClampedArray([0,0,0,0,30,150,20,45])}
  export default graphic({size:[100,100]})
    .rect([100,100],{name:"Back",color:"#f00"})
    .circle(4,{x:-32,name:"Dot"})
    .rect([100,100],{name:"Film",map:paint})
    .rect([100,100],{name:"Invisible",map:{width:1,height:1,rgba:new Uint8ClampedArray(4)}})
 `
  )
  const id = JSON.parse(run("render", file, "-o", output, "--pass", "id", "--json", "--pick", "8,50"))
  const image = pixels(output)
  const color = (x: number) => [...image.subarray(4 * (50 * 100 + x), 4 * (50 * 100 + x) + 3)]
  assert.equal(id.pick.part.path, "Back")
  assert.deepEqual(color(8), id.pick.part.idRgb)
  assert.deepEqual(
    id.visible.map((p: { path: string }) => p.path),
    ["Back", "Dot", "Film"]
  )
  assert.deepEqual(color(18), id.visible[1].idRgb)
  assert.deepEqual(color(90), id.visible[2].idRgb)
  assert.equal(
    id.visible.reduce((n: number, part: { area: number }) => n + part.area, 0),
    10000
  )
})

test("a canvas layer follows the frame clock and routes visible pixels back to the scene", t => {
  const root = workspace(t)
  const file = join(root, "scene.ts")
  writeFileSync(
    file,
    `
    import { graphic } from "${api}"
    export default graphic({size:[32,16], fps:2}, async (ctx, time, frame) => {
      ctx.translate(16 * frame, 0)
      ctx.fillStyle = time === .5 ? "#0099ff" : "#ff5500"
      ctx.fillRect(0,0,16,16)
    }).circle(3,{name:"dot",color:"#ffffff"})
  `
  )
  run("render", file, "-o", join(root, "{frame}.png"), "--frames", "0:2")
  assert.equal(pixels(join(root, "000000.png")).readUInt32BE(0), 0xff5500ff)
  const rgba = pixels(join(root, "000001.png"))
  assert.equal(rgba.readUInt32BE(0), 0)
  assert.equal(rgba.readUInt32BE(4 * 24), 0x0099ffff)
  assert.equal(rgba.readUInt32BE(4 * (8 * 32 + 16)), 0xffffffff)
  const pick = (x: number) =>
    JSON.parse(run("inspect", file, "--pick", x + ",8", "--frame", "1", "--json")).parts
  assert.deepEqual(pick(4), [])
  assert.equal(pick(16)[0].path, "dot")
  assert.equal(pick(24)[0].path, "Canvas")
  assert.match(pick(24)[0].source, /scene\.ts:\d+:/)
})
