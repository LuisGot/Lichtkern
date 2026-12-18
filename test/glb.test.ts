import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { gunzipSync } from "node:zlib"
import validator from "gltf-validator"
import { api, pixels as decodePixels, glbJSON, run as runCLI, workspace } from "./fixture.ts"

test("GLB preserves named meshes, metric scale, material and local animation", async t => {
  const root = workspace(t)
  const file = join(root, "scene.glb")
  runCLI("export", "test/slider.ts", "-o", file)
  const data = readFileSync(file)
  const { issues } = await validator.validateBytes(new Uint8Array(data))
  assert.equal(issues.numErrors + issues.numWarnings, 0, JSON.stringify(issues.messages))
  const json = glbJSON(data)
  assert.deepEqual(
    json.nodes.map((n: any) => n.name),
    ["Control", "Base", "Knob"]
  )
  assert.deepEqual(json.nodes[0].children, [1, 2])
  assert.equal(json.meshes.length, 2)
  assert.equal(json.materials[0].pbrMetallicRoughness.metallicFactor, 1)
  assert.ok(Math.abs(json.nodes[0].translation[0] - 0.002) < 1e-8)
  const clip = json.animations[0]
  assert.deepEqual(
    clip.channels.map((c: any) => c.target),
    [{ node: 2, path: "translation" }]
  )
})

test("authored UVs survive export even before adding a texture", async t => {
  const root = workspace(t)
  const file = join(root, "scene.ts"),
    output = join(root, "plane.glb")
  writeFileSync(
    file,
    `
    import {model} from "${api}"
    export default model().mesh({
      positions:[[0,0,0],[1,0,0],[1,1,0]], indices:[0,1,2], uv:[[0,0],[.75,0],[.75,.5]]
    })`
  )
  runCLI("export", file, "-o", output)
  const data = readFileSync(output)
  const { issues } = await validator.validateBytes(new Uint8Array(data))
  assert.equal(issues.numErrors + issues.numWarnings, 0)
  const offset = 20 + data.readUInt32LE(12)
  const doc = JSON.parse(data.toString("utf8", 20, offset))
  const id = doc.meshes[0].primitives[0].attributes.TEXCOORD_0
  assert.ok(Number.isInteger(id))
  const start = offset + 8 + doc.bufferViews[doc.accessors[id].bufferView].byteOffset
  assert.deepEqual(
    Array.from({ length: 6 }, (_, i) => data.readFloatLE(start + i * 4)),
    [0, 0, 0.75, 0, 0.75, 0.5]
  )
})

test("an authored moving camera follows the model into GLB", async t => {
  const root = workspace(t)
  const file = join(root, "scene.ts"),
    output = join(root, "lens.glb")
  for (const perspective of [true, false]) {
    writeFileSync(
      file,
      `
      import {model} from "${api}"
      export default model({size:[1600,800],unit:"cm",duration:2,fps:30,
        camera:{from:[t=>100*t,0,200],to:[0,0,0],${perspective ? "fov:60" : "ortho:160"}}})
        .sphere(10)`
    )
    const info = JSON.parse(runCLI("inspect", file, "--frame", "15", "--json"))
    const { focus, ...lens } = info.camera
    assert.deepEqual(lens, {
      from: [50, 0, 200],
      to: [0, 0, 0],
      ...(perspective ? { fov: 60, aperture: 0 } : { ortho: 160 }),
    })
    assert.ok(Math.abs(focus - Math.hypot(200, 50)) < 0.0001)
    runCLI("export", file, "-o", output)
    const data = readFileSync(output)
    const { issues } = await validator.validateBytes(new Uint8Array(data))
    assert.equal(issues.numErrors + issues.numWarnings, 0, JSON.stringify(issues.messages))
    const offset = 20 + data.readUInt32LE(12)
    const doc = JSON.parse(data.toString("utf8", 20, offset))
    const id = doc.nodes.findIndex((n: any) => n.camera === 0)
    assert.ok(id >= 0 && doc.scenes[0].nodes.includes(id))
    assert.deepEqual(doc.nodes[id].translation, [0, 0, 2])
    if (perspective) {
      assert.ok(Math.abs(doc.cameras[0].perspective.yfov - Math.PI / 3) < 1e-5)
      assert.equal(doc.cameras[0].perspective.aspectRatio, 2)
    } else assert.ok(Math.abs(doc.cameras[0].orthographic.xmag - 1.6) < 1e-5)
    const clip = doc.animations[0]
    for (const [path, n, idx, expected] of [
      ["translation", 3, 0, 2],
      ["rotation", 4, 1, Math.sin(Math.PI / 8)],
    ] as const) {
      const ch = clip.channels.find((c: any) => c.target.node === id && c.target.path === path)
      const track = doc.accessors[clip.samplers[ch.sampler].output]
      const start = offset + 8 + doc.bufferViews[track.bufferView].byteOffset
      assert.equal(track.count, 61)
      assert.ok(Math.abs(data.readFloatLE(start + 4 * (60 * n + idx)) - expected) < 1e-5)
    }
  }
})

test("a camera path turns at the same rate past near and far targets across the yaw seam", async t => {
  const root = workspace(t)
  const file = join(root, "path.ts"),
    output = join(root, "rail.glb")
  writeFileSync(
    file,
    `
    import {model, cameraPath} from "${api}"
    const camera=cameraPath([[0,[0,0,0],[-1,0,1]],[1,[0,1,0],[20,1,20]]])
    export default model({camera,fps:4}).box([1,1,1],{z:3})`
  )
  runCLI("export", file, "-o", output)
  const data = readFileSync(output)
  const { issues } = await validator.validateBytes(new Uint8Array(data))
  assert.equal(issues.numErrors + issues.numWarnings, 0, JSON.stringify(issues.messages))
  const end = 20 + data.readUInt32LE(12)
  const doc = JSON.parse(data.toString("utf8", 20, end)),
    clip = doc.animations[0]
  const ch = clip.channels.find((c: any) => c.target.path === "rotation")
  const track = doc.accessors[clip.samplers[ch.sampler].output]
  const start = end + 8 + doc.bufferViews[track.bufferView].byteOffset
  assert.equal(track.count, 5)
  for (let i = 0; i < 5; i++) {
    const y = data.readFloatLE(start + i * 16 + 4)
    const w = data.readFloatLE(start + i * 16 + 12)
    const angle = ((135 + 22.5 * i) * Math.PI) / 180
    assert.ok(Math.abs(2 * y * w - Math.sin(angle)) < 1e-5)
    assert.ok(Math.abs(1 - 2 * y * y - Math.cos(angle)) < 1e-5)
  }
})

test("standalone HTML carries the same meshes, materials and animation and works without a CDN", t => {
  const root = workspace(t)
  const glb = join(root, "control.glb"),
    html = join(root, "sub", "index.html")
  for (const path of [glb, html]) {
    const result = JSON.parse(runCLI("export", "examples/fader.ts", "-o", path, "--json"))
    assert.equal(result.output, path)
  }
  const doc = readFileSync(html, "utf8")
  const data = doc.match(/<script id="scene" type="application\/octet-stream">([^<]+)<\/script>/)?.[1]
  assert.ok(data)
  const embedded = glbJSON(gunzipSync(Buffer.from(data, "base64")))
  const original = glbJSON(readFileSync(glb))
  assert.deepEqual(embedded.meshes, original.meshes)
  assert.deepEqual(embedded.materials, original.materials)
  assert.deepEqual(embedded.animations, original.animations)
  assert.doesNotMatch(doc, /<script[^>]+src=|<link[^>]+href=|file:\/\//i)
  assert.ok(!doc.includes(process.cwd()))
  assert.match(doc, /Babylon\.js/)
})

test("one part can be inspected and exported with its original transform and animation", t => {
  const view = JSON.parse(
    runCLI("inspect", "test/slider.ts", "--only", "Control/Knob", "--frame", "30", "--json")
  )
  assert.deepEqual(
    view.parts.map((p: any) => p.path),
    ["Control/Knob"]
  )
  assert.deepEqual(view.parts[0].max, [7, 17, 6])
  const dir = workspace(t)
  const file = join(dir, "part.glb")
  runCLI("export", "test/slider.ts", "--only", "Control/Knob", "-o", file)
  const data = readFileSync(file)
  const json = glbJSON(data)
  assert.deepEqual(
    json.nodes.map((n: any) => n.name),
    ["Control", "Knob"]
  )
  assert.equal(json.animations[0].channels[0].target.node, 1)
  assert.throws(() => runCLI("inspect", "test/slider.ts", "--only", "Control/Lost"), /Control\/Lost/)
})

test("GLB preserves light directions, units and motion and reports appearance fallbacks", async t => {
  const root = workspace(t)
  const file = join(root, "shot.ts")
  writeFileSync(
    file,
    `
    import { model } from "${api}"
    export default model({unit:'cm',sun:{direction:[1,0,0],intensity:12}})
      .light([t=>t*100,100,100],{power:50000})
      .light([0,2,0],{power:t=>100+t,to:[t=>t,2,-1],angle:42})
      .sphere(1, { name:"Moon", material:{roughness:t=>t} })
  `
  )
  const result = JSON.parse(runCLI("export", file, "-o", join(root, "scene.glb"), "--json"))
  assert.equal(result.meshes, 1)
  const data = readFileSync(join(root, "scene.glb"))
  const { issues } = await validator.validateBytes(new Uint8Array(data))
  assert.equal(issues.numErrors + issues.numWarnings, 0, JSON.stringify(issues.messages))
  const json = glbJSON(data)
  const lamps = json.extensions.KHR_lights_punctual.lights
  assert.deepEqual(
    lamps.map((l: any) => l.type),
    ["directional", "point", "spot"]
  )
  assert.ok(Math.abs(lamps[2].spot.outerConeAngle - (21 * Math.PI) / 180) < 1e-6)
  assert.ok(json.animations[0].channels.some((c: any) => c.target.node === 3 && c.target.path === "rotation"))
  assert.ok(result.warnings.some((m: string) => m.includes("power")))
  assert.ok(result.warnings.some((m: string) => m.includes("material values")))
  assert.equal(lamps[0].intensity, 12)
  assert.ok(Math.abs(lamps[1].intensity - 5) < 1e-5)
  assert.ok(Math.abs(json.nodes[1].rotation[1] - Math.SQRT1_2) < 1e-6)
  assert.deepEqual(json.nodes[2].translation, [0, 1, 1])
  assert.equal(json.animations[0].channels[0].target.node, 2)
  assert.ok(result.warnings.some((m: string) => m.includes("lights")))
})

test("an isolated shot exports its new color and motion without the set lights", t => {
  const dir = workspace(t)
  writeFileSync(
    join(dir, "object.ts"),
    `
    import { model, metal } from "${api}"
    const s = model({ sun:{ intensity:7 } })
    s.light([0,5,0]).box([7,7,7],{name:"Set"})
    s.group("Tool").box([1,2,1],{name:"Grip",material:metal("#ff0000",.17)})
    export default s`
  )
  const file = join(dir, "blue.ts"),
    out = join(dir, "blue.glb")
  writeFileSync(
    file,
    `
    import { shot } from "${api}"
    export default shot("object.ts", { parts:{
      Tool:{ x:t=>t, color:"#00ff00" }, "Tool/Grip":{ color:"#0000ff" }, Set:{y:12}
    } })`
  )
  runCLI("export", file, "--only", "Tool/Grip", "-o", out)
  const data = readFileSync(out)
  const doc = glbJSON(data)
  assert.deepEqual(
    doc.nodes.map((n: any) => n.name),
    ["Tool", "Grip"]
  )
  const pbr = doc.materials[0].pbrMetallicRoughness
  assert.deepEqual(pbr.baseColorFactor, [0, 0, 1, 1])
  assert.equal(pbr.metallicFactor, 1)
  assert.ok(Math.abs(pbr.roughnessFactor - 0.17) < 1e-6)
  assert.equal(doc.animations[0].channels[0].target.node, 0)
})

test("placing a model keeps its units, motion, shared geometry and finishes", async t => {
  const dir = workspace(t)
  const file = join(dir, "set.ts"),
    glb = join(dir, "set.glb")
  writeFileSync(
    join(dir, "switch.ts"),
    `
    import {model, smooth} from "${api}"
    export default model({unit:"mm"})
      .light([0,5,0])
      .mesh({positions:[[-10,0,0],[10,0,0],[0,20,0]], indices:[0,1,2]},
        {name:"Key",z:smooth(0,10),material:{roughness:.25}})`
  )
  writeFileSync(
    file,
    `
    import {model, shot} from "${api}"
    import key from "./switch.ts"
    const panel=model({unit:"cm"}).place(key,{name:"Low",x:-2}).place(key,{name:"High",x:2})
    panel.box([2,4,1],{name:"Backdrop"})
    const rack=model({fps:10,duration:1,size:[128,128]})
    rack.group("Bank",{x:1}).place(panel,{name:"Left"}).place(panel,{name:"Right",only:"High",x:.2})
    export default shot(rack,{parts:{"Bank/Right/High":{scale:[2,1,1],color:"#ccaaff"}}})`
  )
  const run = (cmd: string, ...flags: string[]) => runCLI(cmd, file, ...flags)
  const view = JSON.parse(run("inspect", "--frame", "5", "--json"))
  assert.equal(view.meshes, 2)
  assert.deepEqual(
    view.parts.map((p: any) => p.path),
    ["Bank/Left/Low/Key", "Bank/Left/High/Key", "Bank/Left/Backdrop", "Bank/Right/High/Key"]
  )
  const details = JSON.parse(run("inspect", "--frame", "5", "--find", "Bank/Left", "--json")).parts
  assert.deepEqual(
    details.map((p: any) => [p.unit, p.local.unit, p.local.z]),
    [
      ["m", "mm", 5],
      ["m", "mm", 5],
      ["m", "cm", 0],
    ]
  )
  const last = view.parts[3]
  assert.match(last.source, /switch\.ts:/)
  assert.ok(Math.abs(last.max[0] - 1.24) < 1e-5 && Math.abs(last.max[2] - 0.005) < 1e-5)
  assert.ok(Math.abs(view.parts[0].min[0] - 0.97) < 1e-5)
  run("render", "--samples", "1", "-o", join(dir, "preview.png"))
  run("export", "-o", glb)
  const data = readFileSync(glb),
    doc = glbJSON(data)
  const { issues } = await validator.validateBytes(new Uint8Array(data))
  assert.equal(issues.numErrors + issues.numWarnings, 0, JSON.stringify(issues.messages))
  assert.equal(doc.extensions?.KHR_lights_punctual, undefined)
  assert.equal(doc.animations[0].channels.length, 3)
  assert.equal(new Set(doc.meshes.map((m: any) => m.primitives[0].attributes.POSITION)).size, 2)
})

test("a glass part keeps its transmission, IOR and metric thickness in GLB", async t => {
  const root = workspace(t)
  const file = join(root, "glass.ts"),
    output = join(root, "glass.glb")
  writeFileSync(
    file,
    `
    import {model, glass} from "${api}"
    const gem=model({unit:"mm"}).sphere(7,{material:glass("#bceedd",{ior:1.33, thickness:9})})
    export default model({size:[200,200],camera:{from:[0,0,.1],to:[0,0,0]}}).place(gem)`
  )
  const result = JSON.parse(runCLI("inspect", file, "--pick", "100,100", "--json"))
  assert.equal(result.parts[0].material.transmission, 1)
  assert.ok(Math.abs(result.parts[0].material.ior - 1.33) < 1e-5)
  runCLI("export", file, "-o", output)
  const data = readFileSync(output)
  const { issues } = await validator.validateBytes(new Uint8Array(data))
  assert.equal(issues.numErrors + issues.numWarnings, 0, JSON.stringify(issues.messages))
  const doc = glbJSON(data)
  const material = doc.materials[0]
  assert.equal(material.pbrMetallicRoughness.baseColorFactor[3], 1)
  assert.equal(material.extensions.KHR_materials_transmission.transmissionFactor, 1)
  assert.ok(Math.abs(material.extensions.KHR_materials_ior.ior - 1.33) < 1e-5)
  assert.ok(
    Math.abs(material.extensions.KHR_materials_volume.thicknessFactor * doc.nodes[0].scale[0] - 0.009) < 1e-6
  )
})

test("a single-frame GLB bakes only the visible pose with that frame’s camera, material and lights", async t => {
  const root = workspace(t)
  const file = join(root, "scene.ts"),
    output = join(root, "shot.glb")
  writeFileSync(
    file,
    `
    import {model} from "${api}"
    const s=model({fps:4,duration:1,camera:{from:[t=>t,1,6],to:[0,0,0],fov:t=>30+20*t}})
    const state=z=>({positions:[[0,0,0],[1,0,0],[0,1,z]],indices:[0,1,2]})
    s.group("Hidden",{visible:false}).sphere(1,{name:"Inside"})
    s.group("Band",{x:t=>4*t}).morph([state(0),state(4)],{
      name:"Fabric",morph:t=>t,material:{metallic:t=>t,roughness:.5}})
    s.sequence([state(5),state(6)],{name:"Spill",fps:2})
    s.light([t=>4*t,2,2],{power:t=>t*10})
    export default s
  `
  )
  const run = (i: number) => runCLI("export", file, "--frame", String(i), "-o", output, "--json")
  for (const frame of [2, 0]) {
    const result = JSON.parse(run(frame))
    const bytes = readFileSync(output)
    const { issues } = await validator.validateBytes(new Uint8Array(bytes))
    assert.equal(issues.numErrors + issues.numWarnings, 0, JSON.stringify(issues.messages))
    const doc = glbJSON(bytes)
    assert.equal(doc.animations, undefined)
    assert.equal(doc.meshes.length, 2)
    assert.deepEqual(
      doc.nodes.slice(0, 4).map((n: any) => n.name),
      ["Band", "Fabric", "Spill", String(frame / 2)]
    )
    assert.deepEqual(doc.nodes[0].children, [1])
    assert.equal(doc.nodes[0].translation[0], frame)
    const piece = doc.meshes[doc.nodes[1].mesh].primitives[0]
    assert.equal(piece.targets, undefined)
    assert.equal(doc.accessors[piece.attributes.POSITION].max[2], frame)
    assert.equal(doc.materials[piece.material].pbrMetallicRoughness.metallicFactor, frame / 4)
    assert.ok(Math.abs(doc.cameras[0].perspective.yfov - ((30 + 5 * frame) * Math.PI) / 180) < 1e-5)
    assert.equal(doc.nodes.find((n: any) => n.name === "Camera").translation[0], frame / 4)
    assert.equal(doc.extensions.KHR_lights_punctual.lights.at(-1).intensity, frame * 2.5)
    assert.equal(
      result.warnings.some((m: string) => m.includes("initial")),
      false
    )
  }
  const last = readFileSync(output)
  assert.throws(() => run(4), /outside|frame/i)
  assert.deepEqual(readFileSync(output), last)
})

test("inline finishes override a shared material on a part or a whole assembly", async () => {
  const { model, graphic, metal, shot } = await import("../dist/index.js")
  const alloy = metal("#cc6703", 0.24)
  const base = model()
  const fader = base.group("Fader")
  fader.box([70, 124, 10], { name: "Body", material: alloy, roughness: 0.35, metallic: 0.9 })
  fader.box([25, 14, 8], { name: "Knob", z: 10, material: alloy })
  const variant = shot(base, {
    parts: { Fader: { opacity: 0.75, roughness: 0.4 }, "Fader/Knob": { y: 3, roughness: 0.15 } },
  })
  const [body, knob] = variant.children[0].children!
  assert.deepEqual(fader.children[0].material, { ...alloy, roughness: 0.35, metallic: 0.9 })
  assert.deepEqual(body.material, { ...alloy, metallic: 0.9, roughness: 0.4, opacity: 0.75 })
  assert.deepEqual(knob.material, { ...alloy, roughness: 0.15, opacity: 0.75 })
  assert.deepEqual(knob.transform, { z: 10, y: 3 })
  assert.deepEqual(alloy, metal("#cc6703", 0.24))
  const fade = (t: number) => t
  const label = graphic().image("mark.png", [32, 32], { opacity: fade })
  assert.deepEqual(label.children[0].material, { map: "mark.png", unlit: true, opacity: fade })
})

test("GLB animates distinct finishes, light power and the lens even without a transform track", async t => {
  const dir = workspace(t)
  const file = join(dir, "glow.ts"),
    output = join(dir, "glow.glb")
  for (const ortho of [false, true]) {
    writeFileSync(
      file,
      `
      import { model, keys } from "${api}"
      const finish={color:"#ff0000",emission:t=>2*t,metallic:t=>t,roughness:t=>.5+.25*t,
        opacity:keys([[0,1],[.5,.75]],"step")}
      export default model({size:[200,100],unit:"cm",fps:4,duration:1,
        camera:{from:[0,0,9],to:[0,0,0],${ortho ? "ortho:t=>4-2*t" : "fov:t=>64-20*t"}}})
        .light([1,0,2],{power:t=>t*70000})
        .sphere(1,{name:"Static",x:-2,color:"#ff0000",roughness:.5,metallic:0})
        .sphere(1,{name:"Warm",material:finish})
        .sphere(1,{name:"Hot",x:2,material:finish,emission:t=>3*t})
        .sphere(1,{name:"Copy",y:2,material:finish})`
    )
    const write = async (...args: string[]) => {
      runCLI("export", file, "-o", output, "--json", ...args)
      const data = readFileSync(output)
      const { issues } = await validator.validateBytes(new Uint8Array(data))
      assert.equal(issues.numErrors + issues.numWarnings, 0, JSON.stringify(issues.messages))
      const end = 20 + data.readUInt32LE(12)
      return { doc: JSON.parse(data.toString("utf8", 20, end)), bin: data.subarray(end + 8) }
    }
    const { doc, bin } = await write()
    assert.ok(doc.extensionsUsed.includes("KHR_animation_pointer"))
    assert.equal(doc.extensionsRequired, undefined)
    const mat = (i: number) => doc.meshes[doc.nodes[i].mesh].primitives[0].material
    assert.deepEqual([0, 1, 2, 3].map(mat), [0, 1, 2, 1])
    assert.equal(doc.materials[1].alphaMode, "BLEND")
    assert.equal(doc.materials[1].name, "Warm")
    assert.equal(doc.cameras[0].name, "Camera")
    assert.equal(doc.extensions.KHR_lights_punctual.lights[0].name, "Light 1")
    const { channels, samplers } = doc.animations[0],
      paths = new Set()
    const sample = (path: string, frame: number, step = false) => {
      const channel = channels.find((c: any) => c.target.extensions.KHR_animation_pointer.pointer === path)
      assert.ok(channel, path)
      assert.equal(channel.target.node, undefined)
      assert.equal(channel.target.path, "pointer")
      paths.add(path)
      const sampler = samplers[channel.sampler]
      assert.equal(sampler.interpolation, step ? "STEP" : "LINEAR")
      const acc = doc.accessors[sampler.output],
        view = doc.bufferViews[acc.bufferView]
      assert.equal(acc.count, 5)
      const n = acc.type === "VEC4" ? 4 : 1
      return Array.from({ length: n }, (_, i) => bin.readFloatLE(view.byteOffset + 4 * (frame * n + i)))
    }
    for (const i of [1, 2]) {
      const root = "/materials/" + i
      assert.deepEqual(sample(root + "/extensions/KHR_materials_emissive_strength/emissiveStrength", 2), [
        (i + 1) * 0.5,
      ])
      assert.deepEqual(sample(root + "/pbrMetallicRoughness/baseColorFactor", 2, true), [1, 0, 0, 0.75])
      assert.deepEqual(sample(root + "/pbrMetallicRoughness/roughnessFactor", 2), [0.625])
      assert.deepEqual(sample(root + "/pbrMetallicRoughness/metallicFactor", 2), [0.5])
    }
    assert.ok(Math.abs(sample("/extensions/KHR_lights_punctual/lights/0/intensity", 3)[0] - 5.25) < 1e-5)
    if (ortho) {
      assert.ok(Math.abs(sample("/cameras/0/orthographic/xmag", 2)[0] - 0.03) < 1e-6)
      assert.ok(Math.abs(sample("/cameras/0/orthographic/ymag", 2)[0] - 0.015) < 1e-6)
    } else assert.ok(Math.abs(sample("/cameras/0/perspective/yfov", 2)[0] - 0.3 * Math.PI) < 1e-6)
    assert.equal(paths.size, channels.length)
    const { threeAnimation } = await import("./pointers.js")
    const { gltf, mixer } = await threeAnimation(readFileSync(output))
    mixer.setTime(0.625)
    assert.equal(gltf.scene.getObjectByName("Warm").material.opacity, 0.75)
    assert.equal(gltf.scene.getObjectByName("Warm").material.emissiveIntensity, 1.25)
    assert.equal(gltf.scene.getObjectByName("Hot").material.emissiveIntensity, 1.875)
    assert.equal(gltf.scene.getObjectByName("Copy").material.metalness, 0.625)
    assert.equal(gltf.scene.getObjectByName("Copy").material.roughness, 0.65625)
    assert.equal(gltf.scene.getObjectByName("Static").material.roughness, 0.5)
    assert.ok(Math.abs(gltf.scene.children.find((n: any) => n.isLight).intensity - 4.375) < 1e-5)
    if (ortho) {
      assert.ok(Math.abs(gltf.cameras[0].right - 0.0275) < 1e-6)
      assert.ok(Math.abs(gltf.cameras[0].top - 0.01375) < 1e-6)
    } else assert.ok(Math.abs(gltf.cameras[0].fov - 51.5) < 1e-5)
    mixer.setTime(0.25)
    assert.equal(gltf.scene.getObjectByName("Warm").material.opacity, 1)
    const { doc: still } = await write("--frame", "2")
    assert.equal(still.animations, undefined)
    assert.ok(!still.extensionsUsed.includes("KHR_animation_pointer"))
  }
})

test("lights and mesh sequences follow their group, clock and local units", async t => {
  const dir = workspace(t)
  const file = join(dir, "head.ts")
  writeFileSync(
    file,
    `
    import {model} from "${api}"
    const s=model({fps:4,duration:1,unit:"cm"})
    const arm=s.group("Arm",{x:10})
    const head=arm.group("Head",{x:t=>4*t})
    const face=z=>({positions:[[0,0,z],[10,0,z],[0,10,z]],indices:[0,1,2]})
    head.light([1,0,0]).sequence([face(1),face(2),face(3)],{name:"Foam",metallic:.75,roughness:.25,material:{color:"#1220cd"}})
    arm.light([2,0,0],{parent:"Head",to:[0,0,0]})
    export default s
  `
  )
  const run = (cmd: string, ...args: string[]) => runCLI(cmd, file, ...args)
  for (const frame of [0, 1, 2]) {
    const { parts } = JSON.parse(run("inspect", "--frame", String(frame), "--json"))
    const {
      parts: [foam],
    } = JSON.parse(run("inspect", "--frame", String(frame), "--find", "Foam/" + frame, "--json"))
    assert.equal(foam.material.metallic, 0.75)
    assert.equal(foam.material.roughness, 0.25)
    assert.equal(foam.material.color, "#1220cd")
    assert.equal(parts[0].path, "Arm/Head/Foam/" + frame)
    assert.deepEqual(parts[0].min, [10 + frame, 0, 1 + frame])
  }
  const glb = join(dir, "head.glb")
  run("export", "-o", glb)
  const data = readFileSync(glb)
  const { issues } = await validator.validateBytes(new Uint8Array(data))
  assert.equal(issues.numErrors + issues.numWarnings, 0, JSON.stringify(issues.messages))
  const { nodes } = glbJSON(data)
  const head = nodes.find((n: any) => n.name === "Head")
  const lamps = head.children
    .map((i: number) => nodes[i])
    .filter((n: any) => n.extensions?.KHR_lights_punctual)
  assert.deepEqual(
    lamps.map((n: any) => Math.round(n.translation[0] * 100)),
    [1, 2]
  )
})

test("a light rides a nested joint in the renderer and the exported rig", async t => {
  const dir = workspace(t)
  const file = join(dir, "rig.ts"),
    png = join(dir, "rig.png"),
    glb = join(dir, "rig.glb")
  const write = (parent: string) =>
    writeFileSync(
      file,
      `
    import {model,keys} from "${api}"
    const s=model({size:[160,80],duration:1,fps:4,unit:"cm",
      camera:{from:[0,0,500],to:[0,0,0],ortho:200},sun:{intensity:0},ambient:0,bloom:0})
    s.rect([420,220],{name:"Paper",color:"#fff"})
    s.box([5,5,5],{name:"Invisible",visible:false})
    s.group("Arm",{z:100,rz:t=>360*Math.min(.5,t),visible:keys([[0,1],[.75,0]],"step")})
      .group("Head",{x:45}).box([5,5,5],{name:"Bulb",castShadow:false})
    export default s.light([5,0,0],{parent:"${parent}",to:[55,0,-100],power:28000,angle:18})`
    )
  write("Arm/Head")
  const run = (cmd: string, ...args: string[]) => runCLI(cmd, file, ...args)
  run("render", "-o", png, "--frames", "0,2,3", "--samples", "1")
  const pixels = decodePixels(png)
  const at = (i: number, x: number) => pixels[4 * (320 * (i < 2 ? 40 : 120) + 160 * (i % 2) + x)]
  assert.ok(at(0, 120) > 170 && at(0, 40) < 4 && at(1, 40) > 170 && at(1, 120) < 4)
  assert.ok(at(2, 120) < 4 && at(2, 40) < 4)
  for (const args of [[], ["--frame", "2"], ["--frame", "3"]]) {
    run("export", "-o", glb, ...args)
    const data = readFileSync(glb)
    const { issues } = await validator.validateBytes(new Uint8Array(data))
    assert.equal(issues.numErrors + issues.numWarnings, 0, JSON.stringify(issues.messages))
    const doc = glbJSON(data)
    const lamp = doc.nodes.findIndex((n: any) => n.name === "Light 1")
    if (args[1] === "3") {
      assert.equal(lamp, -1)
      continue
    }
    const head = doc.nodes.find((n: any) => n.name === "Head")
    assert.ok(head.children.includes(lamp) && !doc.scenes[0].nodes.includes(lamp))
    assert.ok(Math.abs(doc.nodes[lamp].translation[0] - 0.05) < 1e-6)
    if (!args.length) {
      const clip = doc.animations[0]
      const pointer = clip.channels.find((c: any) => c.target.path === "pointer")
      const track = clip.samplers[pointer.sampler]
      const a = doc.accessors[track.output],
        view = doc.bufferViews[a.bufferView]
      const start = 28 + data.readUInt32LE(12) + (a.byteOffset ?? 0) + (view.byteOffset ?? 0)
      assert.equal(track.interpolation, "STEP")
      assert.deepEqual(
        Array.from({ length: 5 }, (_, i) => Math.round(data.readFloatLE(start + i * 4) * 10)),
        [28, 28, 28, 0, 0]
      )
    }
  }
  run("render", "-o", png, "--only", "Paper", "--samples", "1")
  write("Arm/Missing")
  const bad = spawnSync(process.execPath, ["dist/cli.js", "inspect", file], { encoding: "utf8" })
  assert.match(bad.stderr, /Arm\/Missing/)
})

test("GLB carries physical focus and entrance pupil sizes in meters", async t => {
  const dir = workspace(t)
  const file = join(dir, "macro.ts"),
    output = join(dir, "macro.glb")
  async function lens(camera: string, ...flags: string[]) {
    writeFileSync(
      file,
      `
      import {model} from "${api}"
      export default model({fps:4,duration:1,unit:"cm",camera:{${camera}}}).sphere(.2)
    `
    )
    runCLI("export", file, "-o", output, ...flags)
    const data = readFileSync(output)
    const { issues } = await validator.validateBytes(new Uint8Array(data))
    assert.equal(issues.numErrors + issues.numWarnings, 0, JSON.stringify(issues.messages))
    const doc = glbJSON(data)
    return doc.cameras[0].extras?.lichtkern
  }
  const moving = "from:[t=>100*t,0,100],to:[0,0,0],aperture:2"
  const a = await lens(moving)
  assert.equal(a.fps, 4)
  assert.ok(Math.abs(a.aperture - 0.02) < 1e-6)
  assert.equal(a.focus.length, 5)
  a.focus.forEach((v: number, i: number) => assert.ok(Math.abs(v - Math.hypot(i / 4, 1)) < 1e-6))
  const b = await lens(moving, "--frame", "2")
  assert.equal(b.focus, a.focus[2])
  assert.equal(b.aperture, a.aperture)
  const c = await lens("focus:t=>100-10*t,aperture:t=>2*t")
  assert.ok(Math.abs(c.focus[3] - 0.925) < 1e-6)
  assert.ok(Math.abs(c.aperture[1] - 0.005) < 1e-6)
  assert.equal(await lens("from:[0,0,2]"), undefined)
})

test("clearcoat keeps a distinct highlight over the base material", async t => {
  const { model } = await import("lichtkern")
  const dir = workspace(t)
  const scene = model()
    .sphere(1, { name: "Enamel", roughness: 0.5, coat: 0.75, coatRoughness: 0.125 })
    .sphere(1, { name: "Matte", roughness: 0.5, x: 3 })
  const glb = join(dir, "layers.glb")
  await scene.export(glb)
  const data = readFileSync(glb)
  const { issues } = await validator.validateBytes(new Uint8Array(data))
  assert.equal(issues.numErrors + issues.numWarnings, 0, JSON.stringify(issues.messages))
  const doc = glbJSON(data)
  assert.equal(doc.materials.length, 2)
  assert.ok(doc.extensionsUsed.includes("KHR_materials_clearcoat"))
  assert.deepEqual(doc.materials[0].extensions.KHR_materials_clearcoat, {
    clearcoatFactor: 0.75,
    clearcoatRoughnessFactor: 0.125,
  })
  const { parts } = await scene.inspect({ find: "Enamel" })
  assert.equal(parts[0].material?.coat, 0.75)
  assert.equal(parts[0].material?.coatRoughness, 0.125)
  await assert.rejects(model().box([1, 1, 1], { name: "Wrong", coat: 1.2 }).export(glb), /material.*Wrong/i)
  await assert.rejects(model().sphere(1, { coat: 0.2, unlit: true }).export(glb), /coat/i)
})
