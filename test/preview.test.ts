import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { api, pixels as decodePixels, workspace, reply } from "./fixture.ts"

test("preview watches imports and keeps the last good frame on errors", { timeout: 20000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "lichtkern-"))
  const file = join(dir, "scene.ts")
  const color = join(dir, "color.ts")
  const image = join(dir, "image.png")
  writeFileSync(
    file,
    `
    import { model } from "${api}"
    import color from "./color.ts"
    export default model().box([2,1,1], { color })
  `
  )
  const child = spawn(
    process.execPath,
    ["dist/cli.js", "preview", file, "-o", image, "--size", "320x180", "--json"],
    { stdio: ["pipe", "pipe", "inherit"] }
  )
  t.after(() => {
    child.kill()
    rmSync(dir, { recursive: true, force: true })
  })
  const events = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const next = () => reply(events)
  assert.equal((await next()).event, "error")
  writeFileSync(color, 'export default "#661100"')
  assert.equal((await next()).event, "frame")
  const initial = readFileSync(image)
  writeFileSync(color, 'export default "invalid"')
  assert.equal((await next()).event, "error")
  assert.ok(initial.equals(readFileSync(image)))
  writeFileSync(color, 'export default "#00ff88"')
  assert.equal((await next()).event, "frame")
  assert.ok(!initial.equals(readFileSync(image)))
  child.stdin.write('{"frame":20}\n')
  assert.equal((await next()).frame, 20)
  for (const value of ["#336699", "#aa1022"]) {
    writeFileSync(color + ".tmp", "export default " + JSON.stringify(value))
    renameSync(color + ".tmp", color)
    const result = await next()
    assert.equal(result.event, "frame")
    assert.equal(result.frame, 20)
  }
})

test("piped preview answers every seek in order, then exits", { timeout: 20000 }, async t => {
  const dir = workspace(t)
  const output = (n: number) => join(dir, n + ".png")
  const frames = [14, 35, 3]
  const input = frames.map(frame => JSON.stringify({ frame, output: output(frame) })).join("\n")
  const response = execFileSync(
    process.execPath,
    ["dist/cli.js", "preview", "examples/fader.ts", "-o", output(0), "--json", "--size", "256x192"],
    { input, encoding: "utf8", timeout: 14000 }
  )
  const events = response
    .trim()
    .split("\n")
    .map(line => JSON.parse(line))
  assert.deepEqual(
    events.map(event => event.frame),
    [0, ...frames]
  )
  assert.ok(!readFileSync(output(14)).equals(readFileSync(output(35))))
})

test(
  "preview watches a shot's original image files and creates the output directory",
  { timeout: 10000 },
  async t => {
    const dir = mkdtempSync(join(tmpdir(), "lichtkern-"))
    const file = join(dir, "scene.ts")
    mkdirSync(join(dir, "model"))
    const input = join(dir, "model", "input.png")
    const out = join(dir, "shots", "current.png")
    const paint = (color: string) =>
      execFileSync("ffmpeg", [
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=" + color + ":s=8x8",
        "-frames:v",
        "1",
        input,
      ])
    paint("red")
    writeFileSync(file, `import {shot} from "${api}"; export default shot("model/base.ts",{})`)
    writeFileSync(
      join(dir, "model", "base.ts"),
      `
    import {graphic} from "${api}"
    const poster = graphic({size:[8,8]}).image("input.png",[8,8])
    export default graphic({size:[64,64]}).image(poster,[64,64])`
    )
    const child = spawn(process.execPath, ["dist/cli.js", "preview", file, "-o", out, "--json"])
    t.after(() => {
      child.kill()
      rmSync(dir, { recursive: true, force: true })
    })
    const events = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    const next = () => reply(events)
    assert.equal((await next()).event, "frame")
    const initial = readFileSync(out)
    paint("blue")
    assert.equal((await next()).event, "frame")
    assert.ok(!readFileSync(out).equals(initial))
  }
)

test(
  "reload discards module state and keeps scene logs out of the JSON stream",
  { timeout: 10000 },
  async t => {
    const dir = mkdtempSync(join(tmpdir(), "lichtkern-"))
    const file = join(dir, "art.ts"),
      out = join(dir, "art.png")
    const save = (color: string) =>
      writeFileSync(
        file,
        `
    import {graphic} from "${api}"
    console.log("initializing")
    if (globalThis.loaded) throw Error("module leaked")
    globalThis.loaded=true
    export default graphic({size:[64,64]}).circle(18,{color:"${color}"})`
      )
    save("#1100dd")
    const child = spawn(process.execPath, ["dist/cli.js", "preview", file, "-o", out, "--json"])
    t.after(() => {
      child.kill()
      rmSync(dir, { recursive: true, force: true })
    })
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    const next = () => reply(lines)
    assert.equal((await next()).event, "frame")
    const first = readFileSync(out)
    save("#cc0022")
    assert.equal((await next()).event, "frame")
    assert.ok(!first.equals(readFileSync(out)))
  }
)

test(
  "a live pick reports the saved pixel and a shot stays local to one request",
  { timeout: 20000 },
  async t => {
    const dir = workspace(t)
    const file = join(dir, "plate.ts"),
      source = `
    import {graphic} from "${api}"
    const art=graphic({size:[128,128],background:"#ffffff"})
    art.group("Badge").mesh({positions:[[-30,-20,0],[30,-20,0],[0,30,0]],indices:[0,1,2]},
      {name:"Ink",color:"#1410bb"})
    export default art`
    writeFileSync(file, source)
    const output = (n: number) => join(dir, n + ".png")
    const pick = [64, 64],
      shot = { parts: { Badge: { color: "#ff6811" } } }
    const input = [
      {},
      { pick, shot },
      { pick: [128, 0] },
      { shot: { parts: { Missing: { z: 3 } } } },
      { pick, shot: { parts: { Badge: { x: 50 } } } },
      { pick },
    ]
      .map((r, i) => JSON.stringify({ ...r, frame: 0, output: output(i) }))
      .join("\n")
    const response = execFileSync(
      process.execPath,
      ["dist/cli.js", "preview", file, "-o", output(6), "--json", "--pick", "64,64"],
      { input, encoding: "utf8", timeout: 14000 }
    )
    const [initial, a, b, c, d, e, f] = response
      .trim()
      .split("\n")
      .map(line => JSON.parse(line))
    assert.deepEqual(initial.pick, a.pick)
    assert.match(a.pick.part.source, /plate\.ts:4:\d+$/)
    assert.equal(a.pick.part.source, b.pick.part.source)
    assert.equal(a.pick.part.path, "Badge/Ink")
    assert.equal(a.pick.part.material.color, "#1410bb")
    assert.equal(b.pick.part.material.color, "#ff6811")
    assert.ok(b.pick.rgba[0] > 240 && a.pick.rgba[2] > 165)
    assert.equal(c.event, "error")
    assert.match(d.message, /Unknown part Missing/)
    assert.equal(e.pick.part, null)
    assert.deepEqual(e.pick.rgba, [255, 255, 255, 255])
    assert.deepEqual(f.pick, a.pick)
    assert.deepEqual(readFileSync(output(0)), readFileSync(output(5)))
    assert.deepEqual(readFileSync(file, "utf8"), source)
  }
)

for (const kind of ["particles", "sculpt", "fracture", "sheet"])
  test(
    "preview reuses generated surfaces and isolates vertex edits for " + kind,
    { timeout: 20000 },
    async t => {
      const dir = mkdtempSync(join(tmpdir(), "lichtkern-"))
      const file = join(dir, "drop.ts"),
        out = join(dir, "drop.png")
      const count = kind === "particles" ? 5 : 1
      function save(y: number, color: string, edit = false) {
        const build =
          kind === "fracture"
            ? `const motion=[fracture({radius:.35+.18*${y},thickness:.07}, [[0,0,0]])[0].mesh]
         if (!(motion[0] instanceof Mesh)) throw Error("Shard lost its mesh methods")`
            : kind === "sheet"
              ? `const surface=new Mesh().surface([8,5],(u,v)=>[u-.5,.2*Math.sin(u)+v-.5+${y}*u*.36,.07*Math.cos(v)])
         const motion=[fracture({surface,thickness:.025},[[0,0,0]])[0].mesh]
         if(!motion[0].uv?.includes(1))throw Error("Lost an edge attribute")`
              : kind === "sculpt"
                ? `const motion=[sculpt(.04,({add})=>add([[-.4,0,0,.32],[.4,${y},0,.2]],.14))]`
                : `const drop=particles(1,{radius:.3,gravity:[0,0,0]})
         drop.emit([0,0,0],[1,${y},0])
         const motion=drop.frames(5,{fps:10})`
        writeFileSync(
          file + ".tmp",
          `
      import { model, particles, sculpt, Mesh, fracture } from "${api}"
      ${build}
      if (${edit}) {
        const p=motion.at(-1).positions
        for(let i=0;i<p.length;i+=3) p[i]-=.4
      }
      const scene=model({size:[128,128], duration:.5,fps:10,camera:{from:[0,0,3],to:[0,0,0]}})
      scene.box([3,.1,3],{y:-.45})
      const finish={color:"${color}"}
      export default motion.length===1 ? scene.mesh(motion[0],finish) : scene.sequence(motion,finish)`
        )
        renameSync(file + ".tmp", file)
      }
      save(0, "#336699")
      const child = spawn(process.execPath, [
        "dist/cli.js",
        "preview",
        file,
        "-o",
        out,
        "--frame",
        "4",
        "--json",
      ])
      t.after(() => {
        child.kill()
        rmSync(dir, { recursive: true, force: true })
      })
      const events = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
      async function frame(hits: number) {
        const result = await reply(events)
        assert.equal(result.event, "frame", result.message)
        assert.equal(result.reusedSamples ?? 0, hits)
        return decodePixels(out)
      }
      const first = await frame(0)
      save(0, "#ffeebb")
      assert.ok(!first.equals(await frame(count)))
      save(0, "#336699", true)
      assert.ok(!first.equals(await frame(count)))
      save(0, "#336699")
      assert.ok(first.equals(await frame(count)))
      save(1, "#336699")
      assert.ok(!first.equals(await frame(0)))
    }
  )

test(
  "an atomic save during a slow reload reaches preview without another edit",
  { timeout: 10000 },
  async t => {
    const dir = mkdtempSync(join(tmpdir(), "lichtkern-"))
    const file = join(dir, "card.ts"),
      temp = join(dir, "swap.ts"),
      gate = join(dir, "go")
    function save(name: string, wait = false) {
      writeFileSync(
        temp,
        `
      import {graphic} from "${api}"
      import {existsSync} from "node:fs"
      if (${wait}) {
        console.error("reading")
        while (!existsSync(${JSON.stringify(gate)})) await new Promise(resolve=>setTimeout(resolve,5))
      }
      export default graphic({size:[32,32]}).rect([32,32],{name:"${name}"})`
      )
      renameSync(temp, file)
    }
    save("First")
    const child = spawn(process.execPath, [
      "dist/cli.js",
      "preview",
      file,
      "-o",
      join(dir, "card.png"),
      "--json",
      "--pick",
      "16,16",
    ])
    t.after(() => {
      child.kill()
      rmSync(dir, { recursive: true, force: true })
    })
    const frames = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    const messages = createInterface({ input: child.stderr })
    const reading = new Promise<void>(ok =>
      messages.on("line", s => {
        if (s === "reading") ok()
      })
    )
    async function part() {
      const event = await reply(frames)
      assert.equal(event.event, "frame", event.message)
      return event.pick.part.path
    }
    assert.equal(await part(), "First")
    save("Middle", true)
    await reading
    save("Last")
    writeFileSync(gate, "")
    const next = await part()
    assert.equal(next === "Middle" ? await part() : next, "Last")
  }
)

test("terminal preview correlates commands, errors and automatic frames", { timeout: 14000 }, async t => {
  const dir = workspace(t)
  const scene = join(dir, "card.ts")
  writeFileSync(
    scene,
    `import {graphic} from "lichtkern"
    export default graphic({size:[64,64]}).rect([22,22],{name:"Tile"})`
  )
  const input = [
    { id: 0, inspect: "Tile" },
    { id: "edit", shot: { parts: { Tile: { x: 10 } } } },
    { id: 2, frame: -1 },
    { id: 3, inspect: [64, 64] },
    { id: 4, fram: 1 },
    { inspect: [32, 32] },
  ]
  const tty =
    "data:text/javascript," + encodeURIComponent('Object.defineProperty(process.stdin,"isTTY",{value:true})')
  const rows = execFileSync(
    process.execPath,
    ["--import", tty, "dist/cli.js", "preview", scene, "-o", join(dir, "tile.png"), "--json"],
    {
      input: input.map(r => JSON.stringify(r)).join("\n") + "\n",
      encoding: "utf8",
      timeout: 11000,
    }
  )
    .trim()
    .split("\n")
    .map(line => JSON.parse(line))
  assert.deepEqual(
    rows.map(r => [r.event, r.id]),
    [
      ["frame", undefined],
      ["inspect", 0],
      ["frame", "edit"],
      ["error", 2],
      ["error", 3],
      ["error", 4],
      ["inspect", undefined],
    ]
  )
  assert.match(rows[5].message, /fram\b/)
})

test(
  "pixel queries follow Blender surface edits and restoration without reopening the solid",
  { timeout: 30000 },
  async t => {
    const dir = workspace(t)
    const scene = join(dir, "plate.ts")
    writeFileSync(
      scene,
      `import {model} from "lichtkern"
    export default model({size:[96,96],camera:{from:[0,6,.01],to:[0,0,0],ortho:5}})
      .box([4,.25,3],{name:"Deck",color:"#bc7332",cut:t=>t.cylinder(.5,1,{x:-1})})`
    )
    const commands = [
      { inspect: [48, 48] },
      { shot: { parts: { Deck: { color: "#1749d3" } } } },
      { inspect: [48, 48] },
      { output: join(dir, "film.mp4"), frames: [4, 7], samples: 2, size: [128, 128] },
      { shot: { parts: { Deck: { color: "#bad-input" } } } },
      { inspect: [48, 48] },
      {},
    ]
    const rows = execFileSync(
      process.execPath,
      [
        "dist/cli.js",
        "preview",
        scene,
        "-o",
        join(dir, "screen.png"),
        "--samples",
        "1",
        "--pick",
        "48,48",
        "--json",
        "--fields",
        "path,material",
      ],
      {
        input: commands.map(r => JSON.stringify(r)).join("\n") + "\n",
        encoding: "utf8",
      }
    )
      .trim()
      .split("\n")
      .map(line => JSON.parse(line))
    const [first, seen, blue, updated, movie, error, kept, restored] = rows
    assert.equal(movie.event, "movie", movie.message)
    assert.equal(movie.reused, true)
    assert.equal(movie.frames, 3)
    assert.equal(movie.samples, 2)
    assert.deepEqual(movie.size, [128, 128])
    assert.equal(first.pick.part.path, "Deck")
    assert.equal(blue.reused, true)
    assert.equal(blue.pick.part.material.color, "#1749d3")
    assert.notDeepEqual(blue.pick.rgba, first.pick.rgba)
    assert.equal(error.event, "error")
    assert.deepEqual(kept.pick, updated.pick)
    assert.deepEqual(updated.pick, blue.pick)
    assert.deepEqual(first.pick, seen.pick)
    assert.equal(restored.reused, true)
    assert.deepEqual(restored.pick, first.pick)
  }
)

test("headless preview only constructs sequence poses needed for the requested frame", t => {
  const dir = workspace(t)
  const file = join(dir, "cloth.ts")
  writeFileSync(
    file,
    `
  import {model} from "lichtkern"
  const folds={length:12,bounds:[[-1,-1,0],[1,1,0]],at(i){
    if (i!==2 && i!==10) throw Error("Did not request pose "+i)
    return {positions:[[-1,-1,0],[1,-1,0],[i/10-1,1,0]],indices:[0,1,2]}
  }}
  export default model({size:[64,64],fps:12,camera:{from:[0,0,4],to:[0,0,0],ortho:2}})
    .sequence(folds,{name:"Folds"})
  `
  )
  const child = spawnSync(
    process.execPath,
    [
      "dist/cli.js",
      "preview",
      file,
      "-o",
      join(dir, "image.png"),
      "--json",
      "--frame",
      "2",
      "--samples",
      "1",
      "--pick",
      "32,40",
    ],
    {
      input:
        [
          { frame: 10 },
          { inspect: [32, 40] },
          { output: join(dir, "fold.mp4"), frames: [10, 11] },
          { frame: 2 },
        ]
          .map(row => JSON.stringify(row))
          .join("\n") + "\n",
      encoding: "utf8",
      timeout: 30000,
    }
  )
  assert.equal(child.status, 0, child.stderr)
  const events = child.stdout
    .trim()
    .split("\n")
    .map(line => JSON.parse(line))
  assert.deepEqual(
    events.map(e => e.message ?? e.pick?.part?.path ?? e.event),
    ["Folds/2", "Folds/10", "Folds/10", "movie", "Folds/2"]
  )
})

test(
  "a solid edit keeps the preview session and re-evaluates only the changed surface",
  { timeout: 30000 },
  async t => {
    const dir = mkdtempSync(join(tmpdir(), "lichtkern-"))
    const file = join(dir, "bore.ts"),
      png = join(dir, "still.png")
    const write = (x: number) =>
      writeFileSync(
        file,
        `
  import {model} from "lichtkern"
  export default model({size:[96,96],camera:{from:[0,6,.01],to:[0,0,0],ortho:5}})
    .box([3,.25,3],{name:"Deck",color:"#bc7332",cut:t=>t.cylinder(.5,1,{x:${x}})})
    .box([.6,.25,3],{name:"Rail",x:2,cut:t=>t.cylinder(.1,1)})
  `
      )
    write(-1)
    const child = spawn(
      process.execPath,
      ["dist/cli.js", "preview", file, "-o", png, "--json", "--samples", "1", "--pick", "48,48"],
      { stdio: ["pipe", "pipe", "inherit"] }
    )
    t.after(() => {
      child.kill()
      rmSync(dir, { recursive: true, force: true })
    })
    const stream = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    const next = () => reply(stream)
    assert.equal((await next()).pick.part.path, "Deck")
    const first = readFileSync(png)
    write(0)
    const open = await next()
    assert.equal(open.event, "frame", open.message)
    assert.equal(open.pick.part, null)
    assert.ok(!first.equals(readFileSync(png)))
    assert.equal(open.reused, true)
    assert.deepEqual(open.updated, ["Deck"])
    child.stdin.write('{"inspect":[48,48]}\n')
    assert.deepEqual((await next()).pick, open.pick)
    write(-1)
    const closed = await next()
    assert.deepEqual(closed.updated, ["Deck"])
    assert.equal(closed.pick.part.path, "Deck")
    assert.notDeepEqual(closed.pick.rgba, open.pick.rgba)
  }
)

test("a movie from a proof keeps the approved variation and the last inspectable frame", t => {
  const dir = workspace(t)
  const file = join(dir, "title.ts")
  writeFileSync(
    file,
    `
    import { graphic } from "lichtkern"
    export default graphic({size:[128,64], fps:12})
      .rect([40,40],{name:"Tile", color:"#cc3311", x:t=>t*30})
  `
  )
  const movie = join(dir, "title.mp4")
  const input = [
    { frame: 2, shot: { parts: { Tile: { color: "#1749d3" } } } },
    { output: movie, frames: [1, 4], size: [256, 128] },
    { output: movie, frames: [6, 5] },
    { inspect: [64, 32] },
    { frame: 2, pick: [64, 32] },
  ]
  const child = spawnSync(
    process.execPath,
    ["dist/cli.js", "preview", file, "-o", join(dir, "proof.png"), "--json"],
    {
      input: input.map(q => JSON.stringify(q)).join("\n") + "\n",
      encoding: "utf8",
    }
  )
  assert.equal(child.status, 0, child.stderr)
  const [initial, blue, film, bad, kept, restored] = child.stdout
    .trim()
    .split("\n")
    .map(line => JSON.parse(line))
  assert.equal(initial.event, "frame")
  assert.equal(blue.frame, 2)
  assert.equal(film.event, "movie", film.message)
  assert.equal(film.frames, 3)
  assert.equal(film.output, movie)
  assert.deepEqual(film.size, [256, 128])
  assert.equal(bad.event, "error")
  assert.equal(kept.frame, 2)
  assert.equal(kept.pick.part.material.color, "#1749d3")
  assert.equal(restored.pick.part.material.color, "#cc3311")
  const { stdout: pixels } = spawnSync("ffmpeg", [
    "-v",
    "error",
    "-i",
    movie,
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgb24",
    "-",
  ])
  assert.equal(pixels.length, 3 * 256 * 128 * 3)
  const center = (256 * 64 + 128) * 3
  assert.ok(pixels[center + 2] > 180 && pixels[center] < 40)
})
