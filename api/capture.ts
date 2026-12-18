import type { Scene } from "./scene.js"
import { resolve } from "node:path"
import { build } from "./build.js"
import { record } from "./record.js"
import { validateTake } from "./input.js"
import { guard, readScene } from "./loader.js"
import type { CaptureOptions, RenderResult } from "./output.js"

export type { CaptureOptions } from "./output.js"

/** Capture the actual Babylon page, including any DOM overlays, at fixed times. */
export async function capture(
  file: string | Scene,
  output: string,
  options: CaptureOptions = {}
): Promise<RenderResult> {
  const source = resolve(typeof file === "string" ? file : "scene.ts")
  const movie = output.endsWith(".mp4")
  if (!movie && !output.endsWith(".png")) throw Error("Use PNG or MP4 for a browser capture")
  if (movie ? options.frame !== undefined : options.frames !== undefined)
    throw Error("Use frame with PNG and frames with movies")
  guard(new Set([source]), resolve(output))
  if (source.endsWith(".html")) {
    if (options.optimize || options.fidelity || options.maxDeviation)
      throw Error("Set model optimizations when building the HTML")
    if (options.take !== undefined) validateTake(options.take)
    return (await record(source, [output], options))[0]
  }
  if (source.endsWith(".blend")) throw Error("Use EEVEE or Cycles for a Blender project")
  const input: Awaited<ReturnType<typeof readScene>> =
    typeof file === "string" ? await readScene(source) : { scene: file, file: source }
  const [result] = await build(input.scene, [output], { ...options, renderer: "babylon" }, input.file, {
    source: input.controller,
  })
  if (!("renderer" in result)) throw Error("Expected a browser render")
  return result
}
