import { hash } from "node:crypto"
import { previewSequences, type Sequences } from "../simulation/cache.js"
import { registerHooks } from "node:module"
import { fileURLToPath } from "node:url"
import { dirname, resolve } from "node:path"
import { parentPort, workerData } from "node:worker_threads"
import { inputs, readScene, sample, sampleMeshes, type Interval, type SceneData } from "../loader.js"
import { trace } from "../source.js"

export type Request = { source: string; take?: string; only?: string; web: boolean; samples?: number }
export type Loaded = { scene: SceneData; base: string; files: Set<string>; code?: string; sampledAt?: number }

// Each reload gets a fresh module graph. Keep only the data and sampled
// callbacks, so failed code and stale module state don't enter the session.
function portable(scene: SceneData) {
  function copy(
    value: unknown,
    key: string,
    clock: SceneData["settings"],
    cache: Map<unknown, unknown>
  ): unknown {
    if (!value || ArrayBuffer.isView(value)) return value
    if (cache.has(value)) return cache.get(value)
    if (typeof value === "function") {
      const curve = sample(value, key, clock.fps ?? 60, clock.duration ?? 1, true).value
      cache.set(value, curve)
      return curve
    }
    if (typeof value !== "object") return value
    if ("settings" in value && "children" in value) {
      cache = new Map()
      clock = (value as SceneData).settings
    }
    if (Array.isArray(value)) return value.map(v => copy(v, key, clock, cache))
    const result = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, copy(v, k, clock, cache)]))
    cache.set(value, result)
    return result
  }
  return copy(scene, "scene", scene.settings, new Map()) as SceneData
}

const {
  source,
  take,
  only,
  web,
  prior,
  samples = 32,
  frame,
} = workerData as Request & { prior: Sequences; frame: number | Interval }
const motion = previewSequences(prior, bytes => hash("sha256", bytes, "base64"))
const files = new Set([source])
if (take) files.add(take)
const root = dirname(import.meta.dirname)
function dependency(url: string) {
  if (!url.startsWith("file:") || url.includes("/node_modules/")) return
  const path = fileURLToPath(url)
  if (!path.startsWith(root + "/")) files.add(path)
}

registerHooks({
  resolve(id, context, next) {
    if (context.parentURL && id.startsWith(".")) dependency(new URL(id, context.parentURL).href)
    const result = next(id, context)
    dependency(result.url)
    return result
  },
})

trace()
try {
  const { scene: next, file: base, controller } = await readScene(source, only, take)
  inputs(next, base, files)
  const play = web ? controller : undefined
  const sourceView = web ? next : sampleMeshes(next, typeof frame === "number" ? [frame] : frame, samples)
  const data: Loaded = {
    base,
    files,
    scene: portable(sourceView),
    sampledAt: sourceView !== next && typeof frame === "number" ? frame : undefined,
  }
  parentPort!.postMessage({ ...data, play, cache: motion.next, reused: motion.reused })
} catch (error) {
  const err = error as Error & { url?: string; path?: string }
  if (err.url) dependency(err.url)
  if (err.path) files.add(resolve(err.path))
  parentPort!.postMessage({ error: err.message, files })
}
