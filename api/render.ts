import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { guard, inputs, sampleMeshes, type SceneData } from "./loader.js"
import { inspect, type View } from "./inspect.js"
import type { RenderOptions, RenderResult } from "./index.js"
import type { Canvas } from "@napi-rs/canvas"
import { publishFile } from "./output.js"
import { openBlender } from "./blender.js"
import { clipAt, dimensions, renderPlan } from "./timeline.js"

// Keep one active shot, including its Blender process or video decoders.
// A hold can reuse its last image without retaining the rest of the film.
export async function sequence(
  source: SceneData,
  base: string,
  options: RenderOptions,
  layers: string[] = []
) {
  const { createCanvas, loadImage } = await import("@napi-rs/canvas")
  const { drawing } = await import("./graphics/canvas.js")
  const { indices } = await import("./mask.js")
  const { size } = dimensions(source, options.size)
  const warnings = new Set<string>()
  const dir = mkdtempSync(join(tmpdir(), "lichtkern-"))
  let scene: SceneData | undefined
  let session: Awaited<ReturnType<typeof openBlender>> | undefined
  let art: ReturnType<typeof drawing> | undefined, ids: typeof art
  const outputs = new Map<string, Canvas>()
  async function image(name: string) {
    const path = join(dir, name + ".png")
    const canvas = outputs.get(name) ?? createCanvas(...size)
    const ctx = canvas.getContext("2d")
    ctx.clearRect(0, 0, ...size)
    ctx.drawImage(await loadImage(path), 0, 0)
    unlinkSync(path)
    outputs.set(name, canvas)
    return canvas
  }
  let canvas: Canvas | undefined
  let last = -1,
    renderedFrames = 0,
    previous: View | undefined
  async function release() {
    await session?.close()
    await art?.close()
    await ids?.close()
    outputs.clear()
    session = art = ids = scene = canvas = undefined
    last = -1
  }
  return {
    warnings,
    outputs,
    get renderedFrames() {
      return renderedFrames
    },
    get model() {
      return !source.cuts && session ? session.model : source
    },
    async frame(index: number, view: View = "camera") {
      if (view !== "camera" && (source.settings.flat || source.cuts))
        throw Error("Use orthographic views on a single 3D model")
      const current = clipAt(source, index)
      if (current.scene !== scene) {
        await release()
        scene = current.scene
        if (scene.settings.flat) {
          if (layers.some(n => n !== "id")) throw Error("A graphic supports beauty and id passes")
          art = drawing(scene, base, size)
          if (layers.length) ids = drawing(scene, base, size, indices(scene))
        } else
          session = await openBlender(
            { ...scene, settings: { ...scene.settings, size } },
            {
              optimize: options.optimize,
              fidelity: options.fidelity,
              maxDeviation: options.maxDeviation,
            },
            base
          )
      }
      if (last === current.frame && previous === view && canvas) return canvas
      if (art) {
        canvas = await art.frame(current.frame)
        if (ids) outputs.set("id", await ids.frame(current.frame))
      } else {
        const path = join(dir, "beauty.png")
        const camera =
          view === "camera"
            ? undefined
            : (
                await inspect(
                  session!.model,
                  {
                    pick: [0, 0],
                    tiles: [[index, view]],
                    size,
                    frame: index,
                  },
                  base
                )
              ).camera
        const { warning } = await session!.image(path, layers, current.frame, { ...options, size }, camera)
        for (const note of session!.info.warnings) warnings.add(note)
        if (warning) warnings.add(warning)
        for (const name of layers) await image(name)
        canvas = await image("beauty")
      }
      outputs.set("beauty", canvas)
      renderedFrames++
      previous = view
      last = current.frame
      return canvas
    },
    async close() {
      try {
        await release()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  }
}

// Blender can encode a silent 3D shot in one pass. Compositing, audio
// and alpha movies use the frame stream instead.
export function direct(scene: SceneData, path: string, over?: string) {
  return (
    !scene.cuts &&
    !scene.settings.flat &&
    !over &&
    (path.endsWith(".png") || (path.endsWith(".mp4") && !scene.audio.length))
  )
}

export async function render(
  scene: SceneData,
  path: string,
  options: RenderOptions = {},
  base = resolve("scene.ts")
): Promise<RenderResult> {
  const files = inputs(scene, base)
  if (options.over) files.add(resolve(options.over))
  guard(files, resolve(path))
  const movie = /\.(mp4|mov)$/.test(path)
  if (!movie && !path.endsWith(".png")) throw Error("Use .png, .mp4 or .mov")
  const info = dimensions(scene, options.size)
  const { fps } = info
  const { size, start, end, samples } = renderPlan(movie, options, info)
  if (end - start < info.frames) scene = sampleMeshes(scene, { start, end }, samples)
  if (direct(scene, path, options.over)) {
    const { optimize, fidelity, maxDeviation } = options
    const session = await openBlender(
      options.size ? { ...scene, settings: { ...scene.settings, size } } : scene,
      { optimize, fidelity, maxDeviation },
      base
    )
    try {
      return await session.render(path, options)
    } finally {
      await session.close()
    }
  }
  if (options.edit) throw Error("Apply Blender edits to a single 3D shot")
  return publishFile(path, async target => {
    const source = await sequence(scene, base, options)
    async function* rgba() {
      for (let i = start; i < end; i++) {
        const ctx = (await source.frame(i)).getContext("2d")
        yield Buffer.from(ctx.getImageData(0, 0, ...size).data.buffer)
      }
    }
    try {
      const before = performance.now()
      if (movie) {
        const { encodeFilm } = await import("./graphics/encoder.js")
        await encodeFilm(
          target,
          { source: base, audio: scene.audio, size, fps, start, count: end - start, over: options.over },
          rgba()
        )
      } else {
        const canvas = await source.frame(start)
        writeFileSync(target, canvas.toBuffer("image/png"))
      }
      const renderer = scene.settings.flat ? "canvas" : scene.cuts ? "film" : (options.renderer ?? "cycles")
      return {
        renderer: renderer as RenderResult["renderer"],
        size,
        fps,
        frames: end - start,
        samples: scene.settings.flat ? 1 : (options.samples ?? 32),
        renderedFrames: source.renderedFrames,
        renderMs: performance.now() - before,
        warnings: [...source.warnings],
      }
    } finally {
      await source.close()
    }
  })
}
