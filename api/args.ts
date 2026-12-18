import { parseArgs } from "node:util"
import { sampleCount } from "./timeline.js"
import { resolve } from "node:path"
import { settings } from "./delivery.js"
import { fields } from "./fields.js"
import type { BuildOptions, Vec2 } from "./index.js"
import type { Tile, View } from "./inspect.js"

export const usage = `lichtkern help    [TOPIC ...]  e.g. box Material, Play Input, Player.step
lichtkern example [NAME] [-o scene.ts|DIRECTORY]
lichtkern diff    before.png after.png [-o changes.png] [--scene scene.ts --frame N] [--tolerance 0] [--check]
lichtkern inspect scene.ts [--frame N] [--find TEXT] [--pick X,Y] [--json --fields path,source]
lichtkern preview scene.ts [--walk | -o preview.png --json] [--frame N]
lichtkern web     scene.ts -o scene.html [--walk]
lichtkern build   scene.ts model.glb project.blend game.html still.png film.mp4 [--frame N] [--frames START:END]
lichtkern build   game.ts model.glb project.blend game.html still.png film.mp4 --renderer babylon [--backend webgpu|webgl] --take input.json --frame 30
lichtkern build   scene.ts film.mp4 still.png --renderer eevee --still-renderer cycles --still-size 2400x1350 --still-samples 96
lichtkern export  scene.ts -o model.glb|model.blend|viewer.html [--frame N]
lichtkern optimize scene.ts --compare [--fidelity exact|perceptual] [--max-deviation 0.01mm] [--max-size 2MB]
lichtkern render  scene.ts|project.blend|game.html -o still.png [--renderer cycles|eevee|babylon] [--frame N] [--samples N] [--pick X,Y]
lichtkern render  scene.ts -o 'shot-{pass}.png' --pass beauty,normal,depth
lichtkern render  scene.ts -o 'shot-{frame}.png' [--frames START:END]
lichtkern render  scene.ts -o sheet.png --views camera,front,right,top
lichtkern render  scene.ts -o sheet.png --frames 0,15,30,45
lichtkern render  scene.ts|project.blend -o clip.mp4 [--frames START:END] [--over source.mp4]

Use --optimize auto|size|realtime|export. Geometry is exact unless you choose --fidelity perceptual.
Use --take take.json to replay input, --only Group/Part to isolate a branch and --size 1920x1080 to set resolution.
Frames start at zero. END is excluded. PNG passes include beauty, albedo, normal, depth, emission, reflection, occlusion and id.`

export function args() {
  const string = { type: "string" } as const,
    flag = { type: "boolean" } as const
  return parseArgs({
    args: process.argv
      .slice(2)
      .map((arg, i, args) =>
        arg === "--optimize" && (!args[i + 1] || args[i + 1].startsWith("-")) ? "--optimize=auto" : arg
      ),
    allowPositionals: true,
    options: {
      output: { ...string, short: "o" },
      take: string,
      only: string,
      find: string,
      fields: string,
      over: string,
      pass: string,
      samples: string,
      size: string,
      "still-size": string,
      "still-samples": string,
      "still-renderer": string,
      frame: string,
      walk: flag,
      optimize: string,
      renderer: string,
      backend: string,
      fidelity: string,
      "max-size": string,
      "max-deviation": string,
      check: flag,
      tolerance: string,
      scene: string,
      compare: flag,
      pick: string,
      views: string,
      frames: string,
      json: flag,
      help: { ...flag, short: "h" },
      version: { ...flag, short: "v" },
    },
  })
}

function pair(value: string, separator: string): Vec2 {
  const [a, b] = value.split(separator).map(Number)
  if (![a, b].every(Number.isSafeInteger)) throw Error("Expected two integers")
  return [a, b]
}

function dimensions(value?: string) {
  if (value === undefined) return
  if (!/^[1-9]\d*x[1-9]\d*$/.test(value)) throw Error("Use --size WIDTHxHEIGHT")
  return pair(value, "x")
}

function sampling(value?: string) {
  if (value === undefined) return
  return sampleCount(Number(value))
}

export function options(command: string, v: ReturnType<typeof args>["values"]) {
  if (v.check || v.tolerance !== undefined || v.scene !== undefined)
    throw Error("Use --check, --scene and --tolerance with diff")
  const { output, frames } = v
  const batch = command === "build"
  const rendering = batch || command === "render" || (command === "preview" && output)
  if (batch && output !== undefined) throw Error("List output filenames after the source without -o")
  const png = command === "render" && output?.endsWith(".png")
  const movie = command === "render" && output?.match(/\.(mp4|mov)$/)
  const numbered = png && output?.includes("{frame}")
  const pixels =
    command === "inspect" || png || (command === "preview" && output) || (batch && v.renderer === "babylon")
  const model = batch || command === "export" || command === "optimize" || command === "web"
  if (command === "render" && !png && !movie) throw Error("Use -o image.png, movie.mp4 or movie.mov")
  if (command === "export" && !output?.match(/\.(glb|blend|html)$/))
    throw Error("Use -o model.glb, model.blend or viewer.html")
  if (command === "web" && !output?.endsWith(".html")) throw Error("Use -o scene.html")
  if (command === "preview" && output && !output.endsWith(".png")) throw Error("Use -o preview.png")
  if (command === "inspect" && output) throw Error("Use inspect without an output")
  if (command === "optimize" ? !v.compare || output !== undefined || v.optimize !== undefined : v.compare)
    throw Error("Use optimize scene.ts --compare without an output or goal")
  if (v.walk && !batch && command !== "web" && (command !== "preview" || output))
    throw Error("Use --walk with a browser preview or web")
  const renderer = v.renderer
  if (
    renderer !== undefined &&
    !(
      (renderer === "babylon" &&
        (batch ||
          command === "web" ||
          command === "render" ||
          (command === "export" && output?.endsWith(".html")))) ||
      ((renderer === "cycles" || renderer === "eevee") && rendering)
    )
  )
    throw Error("Use web --renderer babylon or render --renderer cycles|eevee|babylon")
  const config = {
    optimize: v.optimize,
    fidelity: v.fidelity,
    maxSize: v["max-size"],
    maxDeviation: v["max-deviation"],
  }
  const { optimize, maxSize } = settings(config)
  if (!model && maxSize !== undefined) throw Error("Use --max-size with model or web output")
  if (v.over !== undefined && (!v.over || !movie || !output?.endsWith(".mp4")))
    throw Error("Use --over with a source video and MP4 output")
  if (v.find !== undefined && (command !== "inspect" || !v.find.trim()))
    throw Error("Use inspect --find TEXT to search part paths")
  const frame = v.frame === undefined ? undefined : Number(v.frame)
  if (frame !== undefined && (!Number.isSafeInteger(frame) || frame < 0 || movie))
    throw Error("Use a non-negative --frame for stills or --frames START:END for a movie")
  const size = dimensions(v.size)
  const samples = sampling(v.samples)
  if (samples !== undefined && !rendering) throw Error("Use --samples for rendering")
  const stillRenderer = v["still-renderer"]
  if (stillRenderer !== undefined && stillRenderer !== "cycles" && stillRenderer !== "eevee")
    throw Error("Use --still-renderer cycles|eevee")
  const still: BuildOptions["still"] =
    stillRenderer || v["still-size"] !== undefined || v["still-samples"] !== undefined
      ? { renderer: stillRenderer, size: dimensions(v["still-size"]), samples: sampling(v["still-samples"]) }
      : undefined
  if (still && !batch) throw Error("Use --still options with build")
  if (batch && renderer === "babylon" && (samples || still || v.only))
    throw Error("Build the complete browser scene at one size without samples")
  if (v.pick !== undefined && (!pixels || !/^\d+,\d+$/.test(v.pick)))
    throw Error("Use --pick X,Y with inspect, preview -o or a PNG")
  const pick = v.pick ? pair(v.pick, ",") : undefined
  const passes = v.pass?.split(",")
  if (passes || output?.includes("{pass}")) {
    if (!png || !passes || (passes.length > 1 && !output?.includes("{pass}")))
      throw Error("Use --pass beauty,normal,depth -o 'shot-{pass}.png'")
    if (new Set(passes).size !== passes.length) throw Error("Request each pass only once")
  }
  if (output?.includes("{frame}") && !numbered) throw Error("Use {frame} with PNG output")
  const sheet = (png && !numbered) || (command === "inspect" && pick)
  const range =
    frames && (batch || movie || numbered) && /^\d+:\d+$/.test(frames) ? pair(frames, ":") : undefined
  const list =
    frames && (sheet || numbered) && /^\d+(,\d+)*$/.test(frames) ? frames.split(",").map(Number) : undefined
  if (frames !== undefined && ((frame !== undefined && !batch) || !(range || list)))
    throw Error("Use --frames 0,15,30 for a sheet or --frames START:END with movies or 'shot-{frame}.png'")
  if (range && range[0] >= range[1]) throw Error("START must be earlier than END")
  if (v.views && (!sheet || frames)) throw Error("Use --views at one frame with PNGs or inspect --pick")
  const tiles: Tile[] | undefined =
    v.views?.split(",").map(view => [frame ?? 0, view as View] as const) ??
    (sheet ? list?.map(n => [n, "camera"] as const) : undefined)
  const keys = v.fields?.split(",")
  if (keys && (!v.json || !pixels || ((png || batch) && !pick && !passes?.includes("id"))))
    throw Error("Use --fields with --json and inspect, preview -o, a PNG pick or an ID image")
  const find =
    v.find ?? (keys?.some(k => ["local", "material", "unit", "overrides"].includes(k)) ? "" : undefined)
  const select = keys && fields(keys)
  function sequence(count: number) {
    if (!numbered) return
    const [lo, hi] = range ?? [0, count]
    const chosen = list ?? (frame === undefined ? undefined : [frame])
    if (hi > count || chosen?.some(n => n >= count)) throw Error("Use a frame range inside 0:" + count)
    if (!chosen && hi - lo > 1e6) throw Error("Render at most a million frames at a time")
    if (list && new Set(list).size !== list.length) throw Error("Request each frame only once")
    return chosen ?? Array.from({ length: hi - lo }, (_, n) => lo + n)
  }
  const take = v.take && resolve(v.take)
  const over = v.over && resolve(v.over)
  const engine: "cycles" | "eevee" | undefined =
    renderer === "cycles" || renderer === "eevee" ? renderer : undefined
  return {
    config,
    optimize,
    renderer: engine,
    still,
    frame,
    samples,
    size,
    take,
    over,
    pick,
    find,
    passes,
    tiles,
    sequence,
    range: movie || batch ? range : undefined,
    select,
    output: output && resolve(output),
  }
}
