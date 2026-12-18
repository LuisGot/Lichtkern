import { clipAt } from "./timeline.js"
import { packed } from "./mesh.js"
import { registerHooks } from "node:module"
import { pathToFileURL } from "node:url"
import { dirname, resolve } from "node:path"
import { existsSync, readFileSync, statSync } from "node:fs"
import type { Scene, Group, Geometry, Bitmap, shot, film } from "./index.js"
import { applyShot, authored, factors, selectParts } from "./shot.js"

// A file outside a project can use the copy that shipped with this CLI.
// Installed dependencies and their own resolution errors take precedence.
registerHooks({
  resolve(id, context, next) {
    if (id !== "lichtkern" && !id.startsWith("lichtkern/")) return next(id, context)
    try {
      return next(id, context)
    } catch (error) {
      const e = error as NodeJS.ErrnoException & { url?: string }
      if (e.url || e.path || (e.code !== "ERR_MODULE_NOT_FOUND" && e.code !== "MODULE_NOT_FOUND")) throw error
      return next(id, { ...context, parentURL: import.meta.url })
    }
  },
})

type Film = ReturnType<typeof film>
export type SceneData = Pick<Scene, "settings" | "children" | "audio" | "lights"> & {
  cuts?: (Omit<Film["cuts"][number], "scene"> & { scene: SceneData })[]
}

// Avoid decimal conversion and a JS callback for every component of a dense mesh.
// Bindings and the scene compiler use native-endian 32-bit GPU values.
export function pack(mesh: Geometry) {
  function vectors(values: Geometry["positions"] | Geometry["uv"], width: number) {
    if (values === undefined) return
    if (values instanceof Float32Array) return values
    if (packed(values)) {
      if (values.length % width) throw Error("Expected " + width + " components per vertex")
      return new Float32Array(values)
    }
    const data = new Float32Array(width * values.length)
    for (let i = 0; i < values.length; i++) {
      if (values[i].length !== width) throw Error("Expected " + width + " components per vertex")
      data.set(values[i], i * width)
    }
    return data
  }
  const { positions, indices, normals, uv } = mesh
  if (!(indices instanceof Uint32Array) && indices.some(i => i >>> 0 !== i))
    throw Error("Use non-negative integer indices")
  return {
    ...mesh,
    positions: bytes(vectors(positions, 3)),
    normals: bytes(vectors(normals, 3)),
    uv: bytes(vectors(uv, 2)),
    indices: bytes(indices instanceof Uint32Array ? indices : new Uint32Array(indices)),
  }
}

function bytes(data?: Float32Array | Uint32Array | Uint8ClampedArray) {
  return data && Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64")
}

// Most height fields only animate one coordinate. Check its two neighbors
// bit for bit in every pose before omitting them from the scene stream.
function motion(base: Geometry, poses: Float32Array[]) {
  const full = () => ({ motion: poses.map(bytes) })
  if (!(base.positions instanceof Float32Array)) return full()
  const bits = (a: Float32Array) => new Uint32Array(a.buffer, a.byteOffset, a.length)
  const rest = bits(base.positions)
  let axis = -1
  for (const sample of poses) {
    if (sample.length !== rest.length) return full()
    const pose = bits(sample)
    for (let i = 0; i < pose.length; i++) {
      if (pose[i] === rest[i]) continue
      if (axis === -1) axis = i % 3
      if (i % 3 !== axis) return full()
    }
  }
  if (axis === -1) return full()
  const lane = new Float32Array(rest.length / 3)
  return {
    axis,
    motion: poses.map(p => {
      for (let i = 0; i < lane.length; i++) lane[i] = p[i * 3 + axis]
      return bytes(lane)
    }),
  }
}

function typefaces(font: unknown) {
  const names = Array.isArray(font) ? font : [font]
  if (!names.length || !names.every(name => typeof name === "string" && name.trim()))
    throw Error("Set font to a family, file or ordered list of either")
  return names as string[]
}

function localFont(dir: string, name: string) {
  const file = resolve(dir, name)
  if (existsSync(file) || /\.(ttf|otf|ttc|otc)$/i.test(name)) return file
}

export function sample(fn: Function, key: string, fps: number, duration: number, portable = false) {
  const count = Math.max(1, Math.round(fps * duration))
  if (!Number.isSafeInteger(count) || count > 1e6) throw Error("Curve exceeds a million frames")
  const first = fn(0, 0)
  const point = Array.isArray(first)
  const curves = Array.from({ length: point ? 3 : 1 }, () => ({
    data: new Float32Array(2 * (count + 1)),
    used: 0,
  }))
  let predicate = false
  // Sample a point only once per frame, even when it also drives another object.
  for (let frame = 0; frame <= count; frame++) {
    const t = frame / fps
    const value = frame === 0 ? first : fn(t, frame)
    if (point && (!Array.isArray(value) || value.length !== 3))
      throw Error("Invalid " + key + " at frame " + frame + ". Return [x, y, z]")
    for (let i = 0; i < curves.length; i++) {
      let x = point ? value[i] : value
      if (key === "visible" && typeof x === "boolean") {
        predicate = true
        x = Number(x)
      }
      if (!Number.isFinite(x) || !Number.isFinite(Math.fround(x)))
        throw Error("Invalid " + key + " at frame " + frame)
      x = Math.fround(x)
      const curve = curves[i],
        data = curve.data
      // A linear hold needs its two endpoints. A switch only needs its start.
      if (curve.used && Object.is(data[curve.used - 1], x)) {
        if (predicate) continue
        if (curve.used >= 4 && Object.is(data[curve.used - 3], x)) curve.used -= 2
      }
      data[curve.used++] = t
      data[curve.used++] = x
    }
  }
  const axes = curves.map(({ data, used }) => {
    if (used === 2) return Boolean(data[1])
    if (used === 4 && Object.is(data[1], data[3]) && !Object.is(data[1], -0)) return data[1]
    const keys = portable
      ? Array.from({ length: used / 2 }, (_, i) => [data[i * 2], data[i * 2 + 1]])
      : bytes(data.subarray(0, used))
    return { keys, ease: predicate ? "step" : "linear" }
  })
  return { value: point ? axes : axes[0], predicate }
}

export function encode<T extends { scene?: SceneData }>(value: T, directory = process.cwd()) {
  let fps = 60,
    duration = 1
  let images: object[] = []
  const textures = new Map<object, number>()
  const meshes = new Map<object, number>()
  let part = 0
  const tracks = new Map<Function, ReturnType<typeof sample>>()

  function texture(bitmap: Bitmap | { png: string }) {
    if (!textures.has(bitmap)) {
      textures.set(bitmap, images.length)
      if ("png" in bitmap) images.push(bitmap)
      else {
        const { width, height, rgba } = bitmap
        const opaque = rgba.every((x, i) => i % 4 !== 3 || x === 255)
        images.push({ width, height, rgba: bytes(rgba), opaque })
      }
    }
    return textures.get(bitmap)
  }
  return JSON.stringify(value, (key, v) => {
    // A cut keeps its own sampling clock, even when the film has another fps.
    if (key === "scene" && v?.settings) {
      const clock = v.settings[authored] ?? v.settings
      fps = clock.fps ?? 60
      duration = clock.duration ?? 1
      tracks.clear()
      textures.clear()
      meshes.clear()
      part = 0
      images = []
      return { ...v, images }
    }
    // Node order is depth first in both languages. Serialize each shared
    // mesh once, even when its instances have different materials.
    if (v?.transform && typeof v.name === "string") {
      const id = part++
      if (v.shape?.kind === "mesh" && !v.shape.dynamic) {
        const first = meshes.get(v.shape)
        if (first !== undefined) return { ...v, shape: undefined, instance: first }
        meshes.set(v.shape, id)
      }
    }
    if (key === "material") return factors(v)
    if (key === "normalMap" || key === "ormMap" || key === "map") {
      if (v?.png || v?.rgba) return texture(v)
      if (key !== "map" && (typeof v !== "string" || !v)) throw Error(key + " needs a PNG, JPEG or bitmap")
      if (typeof v === "string") return resolve(directory, v)
      if (v?.src) return { ...v, src: resolve(directory, v.src) }
      return v
    }
    if (key === "font" && v !== undefined) return typefaces(v).map(font => localFont(directory, font) ?? font)
    // A replay of deform() changes positions only. Keep the original indices
    // and UVs on the base mesh instead of sending them again with every pose.
    if (v?.kind === "morph" && v.poses[0]?.dynamic) {
      const [base, ...poses] = v.poses as Geometry[]
      if (
        poses.length &&
        poses.every(
          p =>
            p.indices === base.indices &&
            p.uv === base.uv &&
            !p.normals &&
            p.positions instanceof Float32Array
        )
      )
        return {
          ...pack(base),
          ...motion(
            base,
            poses.map(p => p.positions as Float32Array)
          ),
        }
    }
    // Dynamic meshes can already be packed in a saved shot.
    if (v?.kind === "mesh" && typeof v.positions !== "string") return pack(v)
    if (typeof v === "function") {
      if (!tracks.has(v)) tracks.set(v, sample(v, key, fps, duration))
      const track = tracks.get(v)!
      const point = key === "from" || key === "to" || key === "position"
      if (track.predicate && key !== "visible") throw Error("Invalid " + key + " from visibility predicate")
      if (key !== "scale" && Array.isArray(track.value) !== point)
        throw Error("Invalid " + key + (point ? ". Return [x, y, z]" : ". Return one number"))
      return track.value
    }
    if (typeof v === "number" && !Number.isFinite(v)) throw Error("Non-finite number in " + key)
    return v
  })
}

/** A path-based shot inherits assets and controls from its base module. */
export async function readScene(
  source: string,
  only?: string,
  take?: string
): Promise<{ scene: SceneData; file: string; controller?: string }> {
  const entry = await import(pathToFileURL(source).href)
  const value: Scene | ReturnType<typeof shot> = entry.default
  const shotFile = value && typeof value === "object" && "base" in value ? value : undefined
  const file = shotFile ? resolve(dirname(source), shotFile.base) : source
  const base = shotFile ? await import(pathToFileURL(file).href) : entry
  const play = entry.play === undefined ? base.play : entry.play
  if (play !== undefined && typeof play !== "function") throw Error("Export play as a function")

  // Bake a take on the whole model. A controller may move other parts even
  // when the user requests a single one from the resulting animation.
  const part = take ? undefined : only
  const model = selectScene(base.default, part)
  const scene = applyShot(model, shotFile?.settings, part, shotFile?.origin)
  if (!take) {
    const controller = !only && play ? (entry.play === undefined ? file : source) : undefined
    return { file, scene, controller }
  }
  if (scene.cuts) throw Error("For --take, export a single scene as default")
  const data = JSON.parse(readFileSync(take, "utf8"))
  if (!data) throw Error("Expected a take with fps and frames")
  const { replay } = await import("./play.js")
  const { Scene } = await import("./scene.js")
  const animation = replay(Object.assign(new Scene(scene.settings), scene), play, data)
  return { file, scene: selectScene(animation, only) }
}

function selectScene(scene: Scene | Film, only?: string): SceneData {
  if (scene && typeof scene === "object" && "cuts" in scene) {
    if (only) throw Error("Use --only on an individual scene")
    if (!scene.cuts.length) throw Error("Add a cut to the film")
    return { ...scene, children: [], lights: [] }
  }
  if (!Array.isArray(scene?.children)) throw Error("Export a model, graphic or film as the default")
  if (only !== undefined) {
    const settings = scene.settings.flat ? scene.settings : { ...scene.settings, camera: undefined }
    const lights = scene.lights.filter(
      ({ parent }) =>
        !parent || parent === only || parent.startsWith(only + "/") || only.startsWith(parent + "/")
    )
    return { ...scene, settings, lights, children: selectParts(scene.children, only) }
  }
  return scene
}

export type Interval = { start: number; end: number }
type Selection = number[] | Interval

// A movie covers one continuous interval. Sheets may have gaps between exposures.
function meshWindow(settings: SceneData["settings"], frames: Selection, samples: number) {
  const fps = Math.fround(settings.fps ?? 60)
  const half = samples > 1 ? Math.fround((0.5 * Math.fround(settings.shutter ?? 0)) / fps) : 0
  const time = (i: number) => Math.fround(Math.fround(i) / fps)
  const span = (first: number, last = first) => [
    Math.fround(time(first) - half),
    Math.fround(time(last) + half),
  ]
  const windows = Array.isArray(frames) ? frames.map(i => span(i)) : [span(frames.start, frames.end - 1)]
  return (node: Group["children"][number]) => {
    const v = node.transform.visible
    if (!v || typeof v !== "object" || v.ease !== "step") return true
    return v.keys.some(
      ([at, on], j) =>
        on &&
        windows.some(([lo, hi]) => hi >= Math.fround(at) && lo < Math.fround(v.keys[j + 1]?.[0] ?? Infinity))
    )
  }
}

// Retain the part slots so IDs, group paths and later instances agree with a full render.
export function sampleMeshes(scene: SceneData, frames: Selection, samples: number): SceneData {
  if (scene.cuts) {
    const byCut = scene.cuts.map((): number[] => [])
    if (Array.isArray(frames))
      for (const n of frames) {
        const shot = clipAt(scene, n)
        byCut[shot.cut! - 1].push(shot.frame)
      }
    const cuts = scene.cuts.map((cut, i) => {
      let selection: Selection = byCut[i]
      if (!Array.isArray(frames)) {
        const first = Math.max(frames.start, cut.start)
        const end = Math.min(frames.end, scene.cuts![i + 1]?.start ?? Infinity)
        if (first < end)
          selection = { start: clipAt(scene, first).frame, end: clipAt(scene, end - 1).frame + 1 }
      }
      const sampled = sampleMeshes(cut.scene, selection, samples)
      return sampled === cut.scene ? cut : { ...cut, scene: sampled }
    })
    return cuts.some((c, i) => c !== scene.cuts![i]) ? { ...scene, cuts } : scene
  }
  const keep = meshWindow(scene.settings, frames, samples)
  function select(nodes: Group["children"]): Group["children"] {
    let children
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]
      if (node.children) {
        const next = select(node.children)
        if (next !== node.children) (children ??= nodes.slice())[i] = { ...node, children: next }
      } else if (node.bounds && !keep(node)) {
        const { name, transform, source, material, bounds } = node
        ;(children ??= nodes.slice())[i] = { name, transform, source, material, bounds }
      }
    }
    return children ?? nodes
  }
  const children = select(scene.children)
  return children === scene.children ? scene : { ...scene, children }
}

const valid = new Set([
  "color",
  "metallic",
  "roughness",
  "opacity",
  "unlit",
  "emission",
  "castShadow",
  "ior",
  "coat",
  "coatRoughness",
  "transmission",
  "thickness",
  "map",
  "normalMap",
  "ormMap",
])
export function inputs(scene: SceneData, source: string, files = new Set([source])) {
  files.add(source)
  const active = new Set<SceneData>(),
    done = new Set<SceneData>()
  function assets(nodes: Group["children"], prefix = "") {
    for (const node of nodes) {
      const { material, children } = node
      const path = prefix + node.name
      for (const field of Object.keys(material ?? {})) {
        if (valid.has(field)) continue
        const loc = node.overrides?.find(o => o.fields.includes(field))?.source ?? node.source
        throw Error("Unknown material property " + field + " on " + path + (loc ? " (" + loc + ")" : ""))
      }
      const shape = node.bounds ? undefined : node.shape
      for (const map of [material?.map, material?.normalMap, material?.ormMap]) {
        if (typeof map === "string") files.add(resolve(dirname(source), map))
        else if (map && typeof map === "object") {
          if ("src" in map) files.add(resolve(dirname(source), map.src))
          else if ("scene" in map) visit(map.scene)
          else if ("settings" in map) visit(map)
        }
      }
      if (shape && "font" in shape && shape.font !== undefined) {
        for (const name of typefaces(shape.font)) {
          const path = localFont(dirname(source), name)
          if (path) files.add(path)
        }
      }
      if (children) assets(children, path + "/")
    }
  }
  function visit(view: SceneData) {
    if (active.has(view)) throw Error("Texture cycle: a scene cannot contain itself")
    if (done.has(view)) return
    active.add(view)
    for (const cut of view.cuts ?? []) visit(cut.scene)
    assets(view.children)
    for (const track of view.audio ?? []) files.add(resolve(dirname(source), track.src))
    active.delete(view)
    done.add(view)
  }
  visit(scene)
  return files
}

export function guard(files: Set<string>, output?: string) {
  if (!output) return
  const destination = statSync(output, { throwIfNoEntry: false })
  for (const file of files) {
    const input = destination && statSync(file, { throwIfNoEntry: false })
    if (
      file === output ||
      (input && destination && input.dev === destination.dev && input.ino === destination.ino)
    )
      throw Error("Output would overwrite an input file")
  }
}
