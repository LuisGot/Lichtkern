import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import validator from "gltf-validator"
import { api, pixels as decodePixels, glbJSON, run as runCLI, workspace } from "./fixture.ts"

test("primitives and custom triangles share one geometry for each repeated shape", t => {
  const root = workspace(t)
  const file = join(root, "scene.ts")
  writeFileSync(
    file,
    `
    import { model } from "${api}"
    const s = model()
    s.sphere(2).cylinder(3,10).torus(4,1).lathe([[0,0],[1,1],[0,2]])
    s.tube([[0,0,0],[0,0,5],[0,1,6]],.1)
    s.mesh({positions:[[0,0,0],[1,0,0],[1,1,0]],indices:[0,1,2]})
    for (let x=0; x<100; x++) s.sphere(2, {x})
    export default s`
  )
  const view = JSON.parse(runCLI("inspect", file, "--json"))
  assert.deepEqual(view.parts[0].max, [2, 2, 2])
  assert.deepEqual(view.parts[1].min, [-3, -5, -3])
  assert.deepEqual(view.parts[2].max, [5, 1, 5])
  assert.equal(view.parts[5].triangles, 1)
  assert.equal(view.meshes, 6)
  assert.equal(view.parts.length, 106)
})

test("SVG paths retain their origin, holes, relative curves and downward Y", t => {
  const root = workspace(t)
  const file = join(root, "outline.ts")
  writeFileSync(
    file,
    `
    import {graphic} from "${api}"
    export default graphic({size:[100,100]})
      .path("M0 0h40v40h-40z M10 10v20h20v-20z",{name:"Stamp"})
      .path("M-40 0q20 -30 40 0",{name:"Arc",stroke:3})`
  )
  function pick(pixel: string) {
    const data = runCLI("inspect", file, "--pick", pixel, "--json")
    return JSON.parse(data).parts.map((p: any) => p.path)
  }
  assert.deepEqual(pick("55,55"), ["Stamp"])
  assert.deepEqual(pick("70,70"), [])
  assert.deepEqual(pick("30,35"), ["Arc"])
  assert.deepEqual(pick("55,45"), [])
})

test("letterforms and polygons are geometry with controllable depth", t => {
  const root = workspace(t)
  const file = join(root, "scene.ts")
  writeFileSync(
    file,
    `
    import { model } from "${api}"
    const s = model()
    s.text("Å8", { name: "Type", size: 2, depth: .5 })
    s.polygon([[0,0],[4,0],[4,2],[2,1],[0,2]], { depth: .25 })
    export default s`
  )
  const view = JSON.parse(runCLI("inspect", file, "--json"))
  assert.ok(view.parts[0].triangles > 100)
  assert.equal(view.parts[0].min[2], -0.25)
  assert.deepEqual(view.parts[1].max, [4, 2, 0.125])
  assert.equal(view.parts[1].triangles, 16)
})

test("a stroke has round endpoints and can close around an empty interior", t => {
  const root = workspace(t)
  const file = join(root, "scene.ts")
  writeFileSync(
    file,
    `
    import {graphic} from "${api}"
    export default graphic({size:[200,200]})
      .line([[-20,0],[20,0]],{width:8,name:"Bar"})
      .line([[-30,35],[30,35],[30,65],[-30,65]],{width:6,closed:true,name:"Frame"})`
  )
  const pick = (xy: string) => JSON.parse(runCLI("inspect", file, "--pick", xy, "--json")).parts
  assert.equal(pick("122,100")[0].path, "Bar")
  assert.equal(pick("123,103").length, 0)
  assert.equal(pick("70,50")[0].path, "Frame")
  assert.equal(pick("100,50").length, 0)
})

test("packed mesh subarrays and tuples share geometry and reject invalid values", t => {
  const root = workspace(t)
  const file = join(root, "mesh.ts")
  const write = (index: number, p: number = 1) =>
    writeFileSync(
      file,
      `
    import {model} from "${api}"
    export default model()
      .mesh({positions:[[0,0,0],[1,0,0],[1,1,0]],indices:[0,1,2],uv:[[0,0],[1,0],[1,1]]})
      .mesh({positions:[0,0,0,1,0,0,1,1,0],indices:[0,1,2],uv:[0,0,1,0,1,1]})
      .mesh({positions:new Float32Array([5,0,0,0,1,0,0,1,${p},0,7]).subarray(1,10),
        indices:new Uint32Array([9,0,1,${index}]).subarray(1),uv:new Float32Array([0,0,1,0,1,1])})`
    )
  const inspect = () => JSON.parse(runCLI("inspect", file, "--json"))
  write(2)
  assert.equal(inspect().meshes, 1)
  write(3)
  assert.throws(inspect, (err: any) => /indices/.test(err.stdout))
  write(2, Infinity)
  assert.throws(inspect, (err: any) => /finite/i.test(err.stdout))
})

test("rounded solids, extrusions, tubes and sweeps export closed geometry", async t => {
  const root = workspace(t)
  const file = join(root, "solids.ts"),
    output = join(root, "solids.glb")
  writeFileSync(
    file,
    `
    import {model} from "${api}"
    export default model()
      .cylinder(3,2,{bevel:.3})
      .rect([4,3],{radius:.4,depth:.5})
      .circle(2,{depth:1})
      .path("M0 0 H4 V2 H0Z M1 .5 v1 h2 v-1Z",{depth:.25})
      .path("M0 0a2 2 0 0 1 4 0",{stroke:.3,depth:.5})
      .tube([[0,0,0],[1,1,1],[3,1,1]],.25)
      .sweep([[2,0,0],[2,5,0],[-2,5,0],[-2,0,0]], [.6,1], {bend:2,bevel:.1})
      .sweep([[0,0,0],[0,0,3]], [[0,0],[0,2],[1,2],[1,1],[2,1],[2,0]])
      .lathe([[2,0],[3,0],[3,1],[2,1]], {bevel:.2, closed:true,segments:24})
      .lathe([[0,0],[2,0],[2,1],[0,1]], {bevel:.25,segments:24})
      .tube([[1,0,0],[1,2,0],[-1,2,0],[-1,0,0]],.12,{bend:1})
      .rect([4,3],{radius:1.32,depth:.5,bevel:.14})
      .rect([4,3],{radius:1.5,depth:.5,bevel:.25})
      .rect([3,3],{radius:1.5,depth:.5,bevel:.2})
      .rect([4,3],{radius:.42,depth:.6,bevel:[.12,.36]})
      .cylinder(3,2,{bevel:[1.1,.5]})`
  )
  runCLI("export", file, "-o", output)
  const data = readFileSync(output)
  const { issues } = await validator.validateBytes(new Uint8Array(data))
  assert.equal(issues.numErrors + issues.numWarnings, 0)
  const bin = 20 + data.readUInt32LE(12)
  const doc = JSON.parse(data.toString("utf8", 20, bin))
  const offset = (id: number) => bin + 8 + doc.bufferViews[doc.accessors[id].bufferView].byteOffset
  assert.ok(doc.accessors[doc.meshes[0].primitives[0].indices].count > 1000)
  const handle = doc.accessors[doc.meshes[6].primitives[0].attributes.POSITION]
  const rounded = (a: number[]) => a.map(v => Math.round(v * 10))
  assert.deepEqual(rounded(handle.min), [-23, 0, -5])
  assert.deepEqual(rounded(handle.max), [23, 53, 5])
  for (const mesh of doc.meshes) {
    const { attributes, indices } = mesh.primitives[0]
    const positions = offset(attributes.POSITION),
      start = offset(indices)
    const type = doc.accessors[indices].componentType
    const width = type === 5121 ? 1 : type === 5123 ? 2 : 4
    const edge = new Map<string, number>()
    function vertex(i: number) {
      const location = positions + 12 * data.readUIntLE(start + width * i, width)
      return [0, 4, 8].map(n => Math.round(data.readFloatLE(location + n) * 1e5)).join(",")
    }
    for (let i = 0; i < doc.accessors[indices].count; i += 3) {
      const face = [vertex(i), vertex(i + 1), vertex(i + 2)]
      assert.equal(new Set(face).size, 3)
      for (let j = 0; j < 3; j++) {
        const key = [face[j], face[(j + 1) % 3]].sort().join(" ")
        edge.set(key, (edge.get(key) ?? 0) + 1)
      }
    }
    for (const [where, count] of edge) assert.equal(count, 2, where)
  }
})

test("a procedural mesh grows without losing indices, UVs or face boundaries", async t => {
  const root = workspace(t)
  const file = join(root, "ribbon.ts")
  writeFileSync(
    file,
    `
    import { Mesh, model } from "${api}"
    const strip=new Mesh()
    for(let i=0;i<513;i++){
      const a=strip.vertex([i,0,0],[0,0,1],[i/512,0])
      strip.vertex([i,1,0],[0,0,1],[i/512,1])
      if(i) strip.face(a-2,a,a+1,a-1)
    }
    const scene=model().mesh(strip)
    const tri=new Mesh()
    tri.vertex([0,0,0]); tri.vertex([1,0,0]); tri.vertex([1,1,0])
    tri.face(0,1,2)
    export default scene.mesh(tri)`
  )
  const result = runCLI("inspect", file, "--json")
  const view = JSON.parse(result)
  assert.deepEqual(
    view.parts.map((p: any) => p.triangles),
    [1024, 1]
  )
  assert.deepEqual(view.parts[0].max, [512, 1, 0])
  const output = join(root, "ribbon.glb")
  runCLI("export", file, "-o", output)
  const { issues } = await validator.validateBytes(new Uint8Array(readFileSync(output)))
  assert.equal(issues.numErrors + issues.numWarnings, 0)
})

test("cubic tracks pass through vector keys without overshooting a turn", t => {
  const dir = workspace(t)
  const file = join(dir, "curve.ts")
  writeFileSync(
    file,
    `
    import {model,keys} from "${api}"
    const path=keys([[0,[0,0,4]],[1,[1,1,4]],[2,[2,0,4]]],"cubic")
    const [x,y,z]=path
    export default model({fps:4,duration:3,camera:{from:path,to:[0,0,0]}})
      .box([1,1,1],{x,y,z:0,material:{opacity:y}})
      .light([x,y,z],{power:2})`
  )
  function position(frame: number) {
    const data = runCLI("inspect", file, "--json", "--frame", String(frame))
    return JSON.parse(data).parts[0].min.map((n: number) => n + 0.5)
  }
  assert.deepEqual(position(2), [0.5, 0.625, 0])
  assert.deepEqual(position(4), [1, 1, 0])
  assert.deepEqual(position(6), [1.5, 0.625, 0])
  assert.deepEqual(position(10), [2, 0, 0])
})

test("a parametric shell closes with smooth normals and a full UV seam", async t => {
  const dir = workspace(t)
  const file = join(dir, "shell.ts"),
    out = join(dir, "shell.glb")
  writeFileSync(
    file,
    `
    import {model} from "${api}"
    export default model().surface([20,3],(u,v)=>{
      const a=u*Math.PI*2
      return [Math.cos(a),v,-Math.sin(a)]
    },{wrap:"u",name:"Sleeve"})`
  )
  runCLI("export", file, "-o", out)
  const data = readFileSync(out),
    binary = 20 + data.readUInt32LE(12)
  const doc = JSON.parse(data.toString("utf8", 20, binary))
  const { attributes, indices } = doc.meshes[0].primitives[0]
  assert.equal(doc.accessors[indices].count, 360)
  assert.equal(doc.nodes[0].name, "Sleeve")
  function attribute(name: string, n: number) {
    const info = doc.accessors[attributes[name]]
    const start = binary + 8 + doc.bufferViews[info.bufferView].byteOffset
    return Array.from({ length: info.count }, (_, i) =>
      Array.from({ length: n }, (_, j) => data.readFloatLE(start + 4 * (i * n + j)))
    )
  }
  const pos = attribute("POSITION", 3),
    normals = attribute("NORMAL", 3),
    uv = attribute("TEXCOORD_0", 2)
  assert.equal(uv.filter(([u]) => u === 0).length, 4)
  for (const [i, [u, v]] of uv.entries())
    if (u === 0) {
      const other = uv.findIndex(([a, b]) => a === 1 && b === v)
      assert.deepEqual(pos[i], pos[other])
      assert.deepEqual(normals[i], normals[other])
      assert.ok(normals[i][0] > 0.9999)
    }
  const { issues } = await validator.validateBytes(data)
  assert.equal(issues.numErrors + issues.numWarnings, 0)
})

test("a surface can close at a pole without collapsed faces", async t => {
  const dir = workspace(t)
  const file = join(dir, "cap.ts"),
    out = join(dir, "cap.glb")
  writeFileSync(
    file,
    `
    import { model } from "${api}"
    export default model().surface([20,8], (u,v) => {
      const a = u*2*Math.PI, r = Math.sin(v*Math.PI)
      return [r*Math.cos(a), -Math.cos(v*Math.PI), -r*Math.sin(a)]
    }, {wrap:"u"})`
  )
  runCLI("export", file, "-o", out)
  const data = readFileSync(out),
    binary = 20 + data.readUInt32LE(12)
  const doc = JSON.parse(data.toString("utf8", 20, binary))
  const { attributes, indices } = doc.meshes[0].primitives[0]
  assert.equal(doc.accessors[indices].count, 20 * 14 * 3)
  const attr = doc.accessors[attributes.NORMAL]
  const start = binary + 8 + doc.bufferViews[attr.bufferView].byteOffset
  assert.ok(data.readFloatLE(start + 4) < -0.99999)
  assert.ok(data.readFloatLE(start + 12 * (attr.count - 1) + 4) > 0.99999)
  const { issues } = await validator.validateBytes(data)
  assert.equal(issues.numErrors + issues.numWarnings, 0)
})

test("lettering fills a precise box and animates each axis in the GLB", async t => {
  const root = workspace(t)
  const file = join(root, "mark.ts"),
    output = join(root, "mark.glb")
  writeFileSync(
    file,
    `
    import { model, smooth } from "${api}"
    export default model({fps:10}).text("Move", { size:[120,30], depth:3,
      scale:[smooth(1,2),t=>2-t,1] })
  `
  )
  for (const [frame, x, y] of [
    [0, 60, 30],
    [5, 90, 22.5],
    [9, 118.32, 16.5],
  ]) {
    const [part] = JSON.parse(runCLI("inspect", file, "--frame", String(frame), "--json")).parts
    assert.ok(Math.abs(part.max[0] - x) < 0.001 && Math.abs(part.min[1] + y) < 0.001)
    assert.equal(part.max[2], 1.5)
  }
  runCLI("export", file, "-o", output)
  const data = readFileSync(output)
  const json = glbJSON(data)
  assert.equal(json.animations[0].channels[0].target.path, "scale")
  const { issues } = await validator.validateBytes(new Uint8Array(data))
  assert.equal(issues.numErrors + issues.numWarnings, 0, JSON.stringify(issues.messages))
  writeFileSync(file, readFileSync(file, "utf8").replace("t=>2-t", "t=>.5-t"))
  assert.throws(() => runCLI("inspect", file), /Scale must be positive/)
})

test("an open fan can converge to a point on either parameter axis", async t => {
  const dir = workspace(t)
  const file = join(dir, "fan.ts"),
    out = join(dir, "fan.glb")
  writeFileSync(
    file,
    `
    import {model} from "${api}"
    export default model()
      .surface([1,1],(u,v)=>[u*v,v,0])
      .surface([2,4],(u,v)=>[(1-u)*Math.cos(v),(1-u)*Math.sin(v),1])`
  )
  runCLI("export", file, "-o", out)
  const data = readFileSync(out),
    binary = 20 + data.readUInt32LE(12)
  const doc = JSON.parse(data.toString("utf8", 20, binary))
  for (const [i, sign] of [1, -1].entries()) {
    const { attributes, indices } = doc.meshes[i].primitives[0]
    assert.equal(doc.accessors[indices].count, i === 0 ? 3 : 36)
    const attr = doc.accessors[attributes.NORMAL]
    const start = binary + 8 + doc.bufferViews[attr.bufferView].byteOffset
    for (let j = 0; j < attr.count; j++) assert.ok(data.readFloatLE(start + j * 12 + 8) * sign > 0.9999)
  }
  const { issues } = await validator.validateBytes(data)
  assert.equal(issues.numErrors + issues.numWarnings, 0)
})

test("several parametric patches can share a single editable mesh", t => {
  const root = workspace(t)
  const file = join(root, "tiles.ts"),
    out = join(root, "tiles.glb")
  writeFileSync(
    file,
    `
    import {Mesh,model} from "${api}"
    const tiles=new Mesh()
      .surface([1,1],(x,y)=>[x,y,0])
      .surface([1,1],(x,y)=>[x+2,y,0])
    export default model().mesh(tiles,{name:"Pair"})`
  )
  runCLI("export", file, "-o", out)
  const data = readFileSync(out),
    binary = 20 + data.readUInt32LE(12)
  const doc = JSON.parse(data.toString("utf8", 20, binary))
  assert.equal(doc.meshes.length, 1)
  const { attributes, indices } = doc.meshes[0].primitives[0]
  assert.equal(doc.accessors[indices].count, 12)
  assert.equal(doc.accessors[attributes.POSITION].count, 8)
  assert.deepEqual(doc.accessors[attributes.POSITION].max, [3, 1, 0])
})

test("hard edges stay connected and sharp on untextured solid outlines", async t => {
  const root = workspace(t)
  const file = join(root, "blade.ts"),
    output = join(root, "blade.glb")
  writeFileSync(
    file,
    `
    import { model } from "${api}"
    export default model().polygon([[0,0],[4,0],[4,1],[2,1],[2,2],[0,2]], {depth:.02})
      .box([1,1,1]).box([1,1,1],{bevel:.1})`
  )
  runCLI("export", file, "-o", output)
  const data = readFileSync(output)
  const doc = glbJSON(data)
  for (const [i, count] of [12, 8].entries()) {
    const { attributes, indices } = doc.meshes[i].primitives[0]
    assert.equal(doc.accessors[attributes.POSITION].count, count)
    assert.equal(attributes.NORMAL, undefined)
    assert.equal(doc.accessors[indices].count, 6 * (count - 2))
  }
  assert.ok(Number.isInteger(doc.meshes[2].primitives[0].attributes.NORMAL))
  const { issues } = await validator.validateBytes(new Uint8Array(data))
  assert.equal(issues.numErrors + issues.numWarnings, 0)
})

test("interpolated shape keys agree across picking, motion and editable GLB targets", async t => {
  const dir = workspace(t)
  const scene = join(dir, "sail.ts"),
    output = join(dir, "sail.glb")
  writeFileSync(
    scene,
    `
    import { model, Mesh } from "${api}"
    const states=[0,.5,-.5].map(z=>new Mesh().surface([4,4],(u,v)=>[u-.5,v-.5,z*16*u*v*(1-u)*(1-v)]))
    const s=model({camera:{from:[0,0,3],to:[0,0,0]},size:[101,101],fps:4})
    s.morph(states,{name:"Fabric",morph:t=>2*t})
    export default s
  `
  )
  const pick = (frame: number) =>
    JSON.parse(runCLI("inspect", scene, "--frame", String(frame), "--pick", "50,50", "--json")).parts[0]
  assert.ok(Math.abs(pick(1).hit[2] - 0.25) < 1e-4)
  assert.ok(Math.abs(pick(2).hit[2] - 0.5) < 1e-4)
  assert.ok(Math.abs(pick(3).hit[2]) < 1e-4)
  runCLI("export", scene, "-o", output)
  const data = readFileSync(output)
  const { issues } = await validator.validateBytes(new Uint8Array(data))
  assert.equal(issues.numErrors + issues.numWarnings, 0, JSON.stringify(issues.messages))
  const json = glbJSON(data)
  assert.equal(json.meshes[0].primitives[0].targets.length, 2)
  assert.deepEqual(json.nodes[0].weights, [0, 0])
  assert.equal(json.animations[0].channels[0].target.path, "weights")
  const a = json.accessors[json.animations[0].samplers[0].output]
  const offset = json.bufferViews[a.bufferView].byteOffset + 28 + data.readUInt32LE(12)
  assert.deepEqual(
    [...new Float32Array(data.buffer, data.byteOffset + offset, a.count)],
    [0, 0, 0.5, 0, 1, 0, 0.5, 0.5, 0, 1]
  )
})

test("optimizing a model simplifies repeated geometry once and keeps motion and shape keys", async t => {
  const dir = workspace(t)
  const scene = join(dir, "cloth.ts"),
    output = join(dir, "cloth.glb")
  writeFileSync(
    scene,
    `
    import { model, Mesh } from "${api}"
    const states=[0,.18].map(z=>new Mesh().surface([20,16],(u,v)=>[u,v,z*Math.sin(5*u+v)]))
    const s=model({fps:12})
    s.mesh(states[0],{name:"Frame",ry:t=>t*30})
    s.mesh(states[0],{name:"Copy",x:2})
    s.morph(states,{name:"Fabric",morph:t=>t})
    export default s
  `
  )
  const run = async (...flags: string[]) => {
    runCLI("export", scene, "-o", output, ...flags)
    const data = readFileSync(output)
    const { issues } = await validator.validateBytes(new Uint8Array(data))
    assert.equal(issues.numErrors + issues.numWarnings, 0, JSON.stringify(issues.messages))
    return glbJSON(data)
  }
  const full = await run(),
    safe = await run("--optimize"),
    small = await run("--optimize", "size", "--fidelity", "perceptual")
  const count = (d: any, i: number) => d.accessors[d.meshes[d.nodes[i].mesh].primitives[0].indices].count
  assert.equal(count(safe, 0), count(full, 0))
  assert.ok(count(small, 0) < count(full, 0) / 2)
  assert.equal(count(small, 0), count(small, 1))
  assert.equal(count(small, 2), count(full, 2))
  assert.deepEqual(small.nodes, full.nodes)
  assert.deepEqual(small.animations, full.animations)
})

test("a mesh sequence changes topology on the right frame and exports discrete visibility", async t => {
  const dir = workspace(t)
  const file = join(dir, "splash.ts"),
    output = join(dir, "splash.glb")
  writeFileSync(
    file,
    `
    import {graphic,replay} from "${api}"
    const art=graphic({size:[128,128],duration:1,fps:6,background:"#ffffff"})
    const first={positions:[[-53,-35,0],[-13,-35,0],[-33,35,0]],indices:[0,1,2]}
    const next={positions:[[12,-30,0],[52,-30,0],[52,30,0],[12,30,0]],indices:[0,1,2,0,2,3]}
    art.sequence([first,next,first],{name:"Wave",fps:3,color:"#21184f"})
    art.group("Hidden",{visible:false}).circle(18)
    export default replay(art,({set})=>({time})=>set("Wave",{visible:time<.8}))
  `
  )
  for (const [frame, part, count] of [
    [0, "Wave/0", 1],
    [1, "Wave/0", 1],
    [2, "Wave/1", 2],
    [3, "Wave/1", 2],
    [4, "Wave/2", 1],
    [5, undefined, 0],
  ]) {
    const info = JSON.parse(runCLI("inspect", file, "--frame", String(frame), "--json"))
    assert.equal(info.parts[0]?.path, part)
    assert.equal(info.triangles, count)
    const image = join(dir, frame + ".png")
    runCLI("render", file, "--frame", String(frame), "-o", image, "--samples", "1")
    const pixels = decodePixels(image)
    const ink = [31, 64, 96].map(x => pixels[4 * (64 * 128 + x)] < 100)
    assert.deepEqual(ink, [count === 1, false, count === 2])
  }
  runCLI("export", file, "-o", output)
  const data = readFileSync(output)
  const { issues } = await validator.validateBytes(new Uint8Array(data))
  assert.equal(issues.numErrors + issues.numWarnings, 0, JSON.stringify(issues.messages))
  const doc = glbJSON(data)
  const animation = doc.animations[0]
  assert.equal(animation.channels.filter((c: any) => c.target.path === "scale").length, 4)
  assert.ok(animation.samplers.every((s: any) => s.interpolation === "STEP"))
  const offset = (id: number) =>
    28 + data.readUInt32LE(12) + doc.bufferViews[doc.accessors[id].bufferView].byteOffset
  for (const s of animation.samplers) {
    const count = doc.accessors[s.input].count
    assert.ok(count <= 4, "keep only step changes and clip endpoints")
    const keys = Array.from({ length: count }, (_, i) => data.readFloatLE(offset(s.input) + 4 * i))
    const part =
      doc.nodes[animation.channels.find((c: any) => c.sampler === animation.samplers.indexOf(s)).target.node]
        .name
    for (let i = 0; i < 6; i++) {
      const index = keys.findLastIndex(t => t <= i / 6)
      const scale = data.readFloatLE(offset(s.output) + 12 * index)
      assert.equal(scale > 0, part === "Wave" ? i < 5 : Number(part) === Math.floor(i / 2))
    }
  }
})
