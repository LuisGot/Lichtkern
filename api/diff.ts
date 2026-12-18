import { resolve } from "node:path"
import { kernel } from "./kernel.js"
import { inspect, type PartInfo } from "./inspect.js"
import { guard, inputs, readScene } from "./loader.js"
import { publishFile } from "./output.js"
import { trace } from "./source.js"
import type { args } from "./args.js"
import type { Vec2 } from "./index.js"

type Changes = {
  size: Vec2
  changed: number
  maxDelta: number
  tolerance: number
  bounds: readonly number[] | null
  peak: Vec2 | null
  part?: Pick<PartInfo, "path" | "source"> | null
  output?: string
}

export async function diff(files: string[], v: ReturnType<typeof args>["values"]): Promise<Changes> {
  const valid = ["output", "scene", "frame", "tolerance", "json", "check"]
  if (files.length !== 2 || !files[0] || Object.keys(v).some(k => !valid.includes(k)))
    throw Error("Use diff before.png after.png. See lichtkern help diff.")
  const tolerance = Number(v.tolerance ?? 0)
  if (!Number.isInteger(tolerance) || tolerance < 0 || tolerance > 255)
    throw Error("Use --tolerance from 0 to 255")
  if (v.frame !== undefined && !v.scene) throw Error("Use --frame with --scene")
  const [before, after] = files.map(file => resolve(file))
  const sources = new Set([before, after])
  if (v.json) console.log = console.info = console.debug = console.error
  trace()
  const source = v.scene && resolve(v.scene)
  const data = source ? await readScene(source) : undefined
  const scene = data?.scene
  if (scene && data && source) inputs(scene, data.file, sources.add(source).add(data.file))
  async function measure(output?: string) {
    const report: Changes = JSON.parse(
      kernel().compile("diff", JSON.stringify({ before, after, tolerance, output }))
    )
    if (scene && data && report.peak && report.changed) {
      const result = await inspect(
        scene,
        { frame: Number(v.frame ?? 0), size: report.size, pick: report.peak },
        data.file
      )
      const part = result.parts[0]
      report.part = part ? { path: part.path, source: part.source } : null
    }
    return report
  }
  if (!v.output) return measure()
  if (!v.output.endsWith(".png")) throw Error("Save a difference image as PNG")
  guard(sources, resolve(v.output))
  return publishFile(v.output, measure)
}
