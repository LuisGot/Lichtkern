import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { validateTake } from "./input.js"
import { bake } from "./bridge.js"
import { openBlender } from "./blender.js"
import { deliver, settings } from "./delivery.js"
import { guard, inputs, type SceneData } from "./loader.js"
import { dimensions } from "./timeline.js"
import { direct, render } from "./render.js"
import type { BuildOptions, ExportResult, RenderResult } from "./output.js"

export async function build(
  scene: SceneData,
  paths: string[],
  options: BuildOptions = {},
  base = resolve("scene.ts"),
  player?: { source?: string; walk?: boolean }
) {
  const outputs = paths.map(p => resolve(p))
  const files = inputs(scene, base)
  if (!outputs.length) throw Error("Provide output filenames to build")
  for (const path of outputs) {
    if (!/\.(blend|glb|html|png|mp4|mov)$/.test(path)) throw Error("Unknown output type " + path)
    guard(files, path)
    files.add(path)
  }
  const { size, frame, frames, renderer, backend, samples, still, take, pick, ...exportOptions } = options
  const browser = renderer === "babylon"
  const media = browser ? outputs.filter(p => /\.(png|mp4|mov)$/.test(p)) : []
  if (backend && !media.length) throw Error("Include a browser PNG or MP4 to select a backend")
  if (pick && !media.some(p => p.endsWith(".png"))) throw Error("Include a browser PNG for a pixel query")
  if (browser && (scene.cuts || samples !== undefined || still))
    throw Error("Use one scene and one size without samples for a browser capture")
  if (
    browser &&
    (media.some(p => p.endsWith(".mov")) || new Set(media.map(p => p.slice(-4))).size !== media.length)
  )
    throw Error("Use at most one PNG and one MP4 in a browser build")
  if (take !== undefined) validateTake(take)
  if (browser && !media.length && take) throw Error("Include a PNG or MP4 to record a browser take")
  if (still && !outputs.some(p => p.endsWith(".png"))) throw Error("Add a PNG output for still settings")
  const { maxSize } = settings(exportOptions)
  if (size) scene = { ...scene, settings: { ...scene.settings, size } }
  const count = take?.frames.length ?? dimensions(scene).frames
  if (frame !== undefined && (!Number.isSafeInteger(frame) || frame < 0 || frame >= count))
    throw Error("Choose a frame within 0:" + count)
  const project = outputs.some(p => p.endsWith(".blend"))
  const needsBlender = project || (!browser && outputs.some(p => direct(scene, p)))
  if (scene.cuts && outputs.some(p => /\.(blend|glb|html)$/.test(p)))
    throw Error("Choose one scene for a model or web page")
  const session = needsBlender
    ? await openBlender(scene, exportOptions, base, project ? { maxSize } : undefined)
    : undefined
  let temp: string | undefined
  try {
    const model = session?.model ?? (await bake(scene)).scene
    const results: (ExportResult | RenderResult)[] = []
    // Save the native project before a render can change its output settings.
    for (const [i, path] of outputs.entries()) {
      if (session && path.endsWith(".blend")) results[i] = { ...session.info, ...(await session.save(path)) }
    }
    if (media.length) {
      // The HTML remains playable. Its recording drives just the still and movie.
      const page = outputs.find(p => p.endsWith(".html"))
      if (!page) temp = mkdtempSync(join(tmpdir(), "lichtkern-"))
      const path = page ?? join(temp!, "game.html")
      const game = await deliver(model, path, exportOptions, base, { frame: 0, ...player })
      if (page) results[outputs.indexOf(page)] = game
      const { record } = await import("./record.js")
      const capture = { frame, frames, size, backend, take, pick }
      for (const result of await record(path, media, capture, game.warnings)) {
        results[outputs.indexOf(result.output)] = result
      }
    }
    for (const [i, path] of outputs.entries()) {
      if (results[i]) continue
      if (/\.(glb|html)$/.test(path)) {
        results[i] = await deliver(model, path, exportOptions, base, { frame: 0, ...player })
        continue
      }
      if (renderer === "babylon") throw Error("Use PNG or MP4 for a browser capture")
      const shot = path.endsWith(".png")
        ? {
            frame,
            renderer: still?.renderer ?? renderer,
            samples: still?.samples ?? samples,
            size: still?.size,
          }
        : { frames, renderer, samples }
      results[i] =
        session && direct(model, path)
          ? await session.render(path, shot)
          : await render(model, path, { ...shot, ...exportOptions }, base)
    }
    return results
  } finally {
    if (temp) rmSync(temp, { recursive: true, force: true })
    await session?.close()
  }
}
