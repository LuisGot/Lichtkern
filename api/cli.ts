#!/usr/bin/env node
import { args, options, usage } from "./args.js"
import { compare, deliver } from "./delivery.js"
import { resolve } from "node:path"
import { readFileSync } from "node:fs"
import { trace } from "./source.js"
import { readScene, inputs, guard, sampleMeshes } from "./loader.js"
import type { Result } from "./fields.js"

function printFile(item: {
  output: string
  pick?: { at: readonly number[]; rgba: number[]; part: { path: string } | null }
}) {
  const hit = item.pick
  if (hit) console.log(hit.at.join(","), hit.part?.path ?? "Background", "RGBA", ...hit.rgba)
  console.log(item.output)
}

function json(value: unknown) {
  process.stdout.write(JSON.stringify(value) + "\n")
}

async function main() {
  const {
    values: v,
    positionals: [command, file, ...extra],
  } = args()
  if (v.version)
    return console.log(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version)
  if (v.help || !command) return console.log(usage)
  if (command === "help") return (await import("./help.js")).help(usage, file ? [file, ...extra] : [], v.json)
  if (command === "example" && !extra.length)
    return (await import("./example.js")).example(file, v.json, v.output)
  const { backend } = v
  const browser = command === "build" && v.renderer === "babylon"
  const recording = command === "render" && (file?.endsWith(".html") || v.renderer === "babylon")
  if (backend !== undefined && (!(browser || recording) || (backend !== "webgl" && backend !== "webgpu")))
    throw Error("Use --backend webgpu|webgl with a Babylon capture")
  if (command === "diff") {
    const { diff } = await import("./diff.js")
    const report = await diff([file, ...extra], v)
    if (v.check && report.changed) process.exitCode = 1
    if (v.json) return json(report)
    console.log(report.changed, "changed pixels · max channel difference", report.maxDelta)
    if (report.bounds) console.log("Bounds x,y,width,height", report.bounds.join(","))
    if (report.part) console.log(report.part.path, report.part.source ?? "")
    if (report.output) console.log(report.output)
    return
  }
  if (
    !["inspect", "export", "render", "preview", "web", "optimize", "build"].includes(command) ||
    !file ||
    (command === "build" ? !extra.length : extra.length)
  )
    throw Error(usage)
  const cfg = options(command, v)
  const {
    config,
    optimize,
    renderer,
    frame,
    samples,
    size,
    take,
    over,
    pick,
    find,
    passes,
    tiles,
    range,
    select,
    output,
  } = cfg
  const source = resolve(file)
  trace()
  if (v.json) console.log = console.info = console.debug = console.error
  if (recording) {
    if (renderer || samples || passes || tiles || over || output!.includes("{frame}") || v.only)
      throw Error("Render a browser scene to one PNG or MP4 with --frame or --frames START:END")
    const { capture } = await import("./capture.js")
    if (take) guard(new Set([take]), output)
    const result = await capture(source, output!, {
      backend,
      pick,
      frame,
      frames: range,
      size,
      take: take ? JSON.parse(readFileSync(take, "utf8")) : undefined,
      optimize: config.optimize ? optimize.goal : undefined,
      fidelity: config.fidelity ? optimize.fidelity : undefined,
      maxDeviation: config.maxDeviation,
    })
    if (v.json) {
      select?.(result)
      return json(result)
    }
    result.warnings.forEach(w => console.error(w))
    return printFile(result)
  }
  if (source.endsWith(".blend")) {
    if (
      command !== "render" ||
      !output?.match(/\.(png|mp4)$/) ||
      output.includes("{frame}") ||
      pick ||
      passes ||
      tiles ||
      take ||
      over ||
      v.only ||
      v.optimize ||
      v.fidelity ||
      v["max-deviation"]
    )
      throw Error("Render a Blender project to one PNG or MP4 with --frame or --frames START:END")
    const { renderProject } = await import("./blender.js")
    const result = await renderProject(source, output, { renderer, samples, size, frame, frames: range })
    if (v.json) return json(result)
    result.warnings.forEach(w => console.error(w))
    return console.log(result.output)
  }
  if (command === "preview") {
    const { preview } = await import("./preview.js")
    return preview(source, { ...cfg, walk: v.walk, json: v.json, only: v.only })
  }
  const {
    scene: original,
    file: base,
    controller,
  } = await readScene(source, v.only, browser ? undefined : take)
  let scene = original
  const files = inputs(scene, base, new Set([source]))
  if (over) files.add(over)
  if (take) files.add(take)
  guard(files, output)

  if (command === "build") {
    for (const path of extra) guard(files, resolve(path))
    const { build } = await import("./build.js")
    const results = await build(
      scene,
      extra,
      {
        ...config,
        optimize: optimize.goal,
        fidelity: optimize.fidelity,
        ...(browser
          ? {
              renderer: "babylon" as const,
              backend,
              pick,
              take: take ? JSON.parse(readFileSync(take, "utf8")) : undefined,
            }
          : { renderer, samples, still: cfg.still }),
        size,
        frame,
        frames: range,
      },
      base,
      { source: controller, walk: v.walk }
    )
    if (v.json) {
      if (select) for (const item of results) if ("renderer" in item) select(item)
      return json(results)
    }
    for (const warning of new Set(results.flatMap(r => r.warnings))) console.error(warning)
    results.forEach(printFile)
    return
  }
  if (command === "inspect") {
    const { inspect } = await import("./inspect.js")
    const view = await inspect(
      scene,
      { frame, find, pick, size, tiles, optimize: v.optimize || v.fidelity ? optimize : undefined },
      base
    )
    if (v.json) {
      select?.(view)
      return json(view)
    }
    if (view.tile)
      console.log(
        "Frame",
        view.tile.frame,
        view.tile.view,
        "· tile",
        view.tile.index,
        "at",
        view.tile.at.join(",")
      )
    console.log(view.frames + " frames · " + view.unit)
    for (const part of view.parts) {
      console.log(part.path, part.hit ?? [part.min, part.max], part.framing, part.source ?? "")
      for (const edit of part.overrides ?? []) console.log(" ", edit.fields.join(", "), edit.source)
    }
    return
  }
  if (command === "optimize") {
    const { bake } = await import("./bridge.js")
    const { snapshots } = await import("./textures.js")
    const snapshot = await snapshots(scene, base, frame)
    const data = compare((await bake(snapshot.scene)).scene, base, frame, config)
    if (v.json) return json(data)
    console.log("GLB · median of", data.runs, "native exports per profile")
    for (const variant of data.variants) {
      const bound =
        variant.boundMeters === null ? "unbounded" : (variant.boundMeters * 1000).toPrecision(3) + " mm max"
      const profile =
        variant.goal === variant.effectiveGoal ? variant.goal : variant.goal + "→" + variant.effectiveGoal
      console.log(
        profile.padEnd(9),
        variant.bytes,
        "bytes ·",
        variant.ms.toFixed(1),
        "ms ·",
        variant.triangles,
        "triangles ·",
        bound,
        variant.fits ? "" : "· over limit"
      )
    }
    console.log(
      data.smallest
        ? "Smallest file · " + data.smallest + "   Fastest GLB export · " + data.fastest
        : "No profile fits the size limit"
    )
    for (const warning of new Set(data.variants.flatMap(item => item.warnings))) console.error(warning)
    return
  }
  if (command === "export" || command === "web") {
    if (v.only && command === "export")
      scene = {
        ...scene,
        lights: [],
        audio: [],
        settings: { ...scene.settings, camera: undefined, sun: undefined },
      }
    if (size) scene = { ...scene, settings: { ...scene.settings, size } }
    const data = await deliver(
      scene,
      output!,
      { ...config, renderer: v.renderer, frame: command === "export" ? frame : undefined },
      base,
      command === "web" ? { source: controller, frame: frame ?? 0, walk: v.walk } : undefined
    )
    if (v.json) return json(data)
    data.warnings.forEach(w => console.error(w))
    return console.log(data.output)
  }
  const { render } = await import("./render.js")
  const { dimensions } = await import("./timeline.js")
  const { frames } = dimensions(scene, size)
  const series = cfg.sequence(frames)
  const selected = series ?? tiles?.map(([n]) => n) ?? (pick || passes ? [frame ?? 0] : undefined)
  if (selected && selected.length < frames) scene = sampleMeshes(scene, selected, samples ?? 32)
  const settings = {
    renderer,
    frame,
    frames: range,
    over,
    size,
    samples,
    optimize: optimize.goal,
    fidelity: optimize.fidelity,
    maxDeviation: config.maxDeviation,
  }
  if (tiles || series || passes || pick) {
    const { proof } = await import("./proof.js")
    const result = await proof(scene, base, output!, { ...settings, tiles, series, passes, pick }, files)
    if (v.json) {
      select?.(result as Result)
      return json(result)
    }
    result.warnings.forEach(w => console.error(w))
    for (const item of "passes" in result ? result.passes : [result]) printFile(item)
  } else {
    const result = await render(scene, output!, settings, base)
    if (v.json) return json(result)
    result.warnings.forEach(w => console.error(w))
    console.log(result.output)
  }
}

main().catch(error => {
  const message = error?.message ?? String(error)
  if (process.argv.includes("--json")) json({ event: "error", message })
  else console.error("lichtkern:", message)
  process.exitCode = 1
})
