import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { createCanvas, loadImage, type Canvas } from "@napi-rs/canvas"
import { settings } from "./delivery.js"
import { inspect, type Inspection, type Tile } from "./inspect.js"
import { guard, type SceneData } from "./loader.js"
import { mask } from "./mask.js"
import { clipAt, dimensions, sheet } from "./timeline.js"
import { sequence } from "./render.js"
import type { RenderOptions, Vec2 } from "./index.js"

type Options = RenderOptions & { pick?: Vec2; tiles?: Tile[]; series?: number[]; passes?: string[] }
const passNames = ["beauty", "normal", "depth", "albedo", "occlusion", "reflection", "emission", "id"]

function pixel(view: Inspection, at: Vec2, canvas: Canvas) {
  const rgba = Array.from(canvas.getContext("2d").getImageData(...at, 1, 1).data)
  return { at, rgba, tile: view.tile, part: view.parts[0] ?? null }
}

export async function savedRgba(source: string | Buffer, [x, y]: Vec2) {
  const image = await loadImage(source)
  const ctx = createCanvas(1, 1).getContext("2d")
  ctx.drawImage(image, x, y, 1, 1, 0, 0, 1, 1)
  return Array.from(ctx.getImageData(0, 0, 1, 1).data)
}

export async function savedPixel(view: Inspection, at: Vec2, path: string) {
  return { at, rgba: await savedRgba(path, at), tile: view.tile, part: view.parts[0] ?? null }
}

function targets(path: string, names: string[], series: number[] | undefined, inputs: Set<string>) {
  const files = new Map<string, string>()
  const dir = dirname(path)
  if (/[{](pass|frame)[}]/.test(dir)) throw Error("Keep {frame} and {pass} in the file name")
  for (const name of names) {
    if (!passNames.includes(name))
      throw Error("Unknown pass " + name + ". Choose from " + passNames.join(", "))
    for (const frame of series ?? [0]) {
      const file = path.replaceAll("{pass}", name).replaceAll("{frame}", String(frame).padStart(6, "0"))
      guard(inputs, file)
      if (files.has(file)) throw Error("Use a unique path for each pass and frame")
      if (statSync(file, { throwIfNoEntry: false })?.isDirectory())
        throw Error("Output is a directory: " + file)
      files.set(file, "")
    }
  }
  mkdirSync(dir, { recursive: true })
  const tmp = mkdtempSync(join(dir, ".lichtkern-"))
  let next = 0
  return {
    add(name: string, frame: number, canvas: Canvas) {
      const file = path.replaceAll("{pass}", name).replaceAll("{frame}", String(frame).padStart(6, "0"))
      const temp = join(tmp, next++ + ".png")
      writeFileSync(temp, canvas.toBuffer("image/png"))
      files.set(file, temp)
    },
    commit() {
      for (const [file, temp] of files) renameSync(temp, file)
    },
    close() {
      rmSync(tmp, { recursive: true, force: true })
    },
  }
}

/** A group of PNGs is staged next to its destination. Render failures leave
 * the previous set intact and repeated frames share one Blender session. */
export async function proof(
  scene: SceneData,
  base: string,
  path: string,
  options: Options,
  inputs: Set<string>
) {
  const {
    size: [w, h],
    frames: total,
  } = dimensions(scene, options.size)
  const { tiles, series, frame = 0, passes = ["beauty"], pick } = options
  const requests: Tile[] = tiles ?? (series ?? [frame]).map(n => [n, "camera"])
  if (requests.some(([n]) => !Number.isSafeInteger(n) || n < 0 || n >= total))
    throw Error("Choose frames within 0:" + total)
  const { columns, size } = sheet([w, h], tiles?.length ?? 1, passes.length)
  if (pick && (pick[0] >= size[0] || pick[1] >= size[1])) throw Error("Picked pixel lies outside the canvas")
  const layers = passes.filter(p => p !== "beauty")
  if (layers.length && options.renderer === "eevee") throw Error("Use Cycles for render passes")
  const optimize = settings(options).optimize
  const results = passes.map(pass => ({
    pass,
    output: path.replaceAll("{pass}", pass),
    samples: pass === "id" || scene.settings.flat ? 1 : (options.samples ?? 32),
    ...(series && pick ? { picks: [] as ReturnType<typeof pixel>[] } : {}),
    ...(pick && !series ? { pick: undefined as ReturnType<typeof pixel> | undefined } : {}),
    ...(pass === "id" ? { visible: undefined as ReturnType<typeof mask> | undefined } : {}),
  }))
  const sheets = tiles ? passes.map(() => createCanvas(...size)) : undefined
  const start = performance.now()
  const files = targets(resolve(path), passes, series, inputs)
  let active: Awaited<ReturnType<typeof sequence>> | undefined
  let last: ReturnType<typeof mask> | undefined
  try {
    const source = (active = await sequence(scene, base, options, layers))
    for (const [i, [at, view]] of requests.entries()) {
      const before = source.renderedFrames
      await source.frame(at, view)
      const rendered = source.renderedFrames - before
      const query =
        pick && !tiles
          ? await inspect(source.model, { pick, frame: at, size: [w, h], optimize }, base)
          : undefined
      for (const [j, result] of results.entries()) {
        const image = source.outputs.get(result.pass)!
        if (result.pass === "id") {
          if (rendered) last = mask(image, clipAt(scene, at).scene)
          if (!tiles && !series) result.visible = last
        }
        if (sheets)
          sheets[j].getContext("2d").drawImage(image, (i % columns) * w, Math.floor(i / columns) * h)
        else files.add(result.pass, at, image)
        if (query && pick && !tiles) {
          const hit = pixel(query, pick, image)
          if (series) result.picks!.push(hit)
          else result.pick = hit
        }
      }
    }
    if (sheets) {
      const view = pick && (await inspect(source.model, { pick, tiles, size: [w, h], frame, optimize }, base))
      for (const [i, result] of results.entries()) {
        files.add(result.pass, frame, sheets[i])
        if (view && pick) result.pick = pixel(view, pick, sheets[i])
      }
    }
    files.commit()
    const { renderedFrames, warnings } = source
    const info = {
      size,
      frames: requests.length,
      renderedFrames,
      renderMs: performance.now() - start,
      warnings: [...warnings],
    }
    return results.length === 1 ? { ...info, ...results[0] } : { ...info, passes: results }
  } finally {
    files.close()
    await active?.close()
  }
}
