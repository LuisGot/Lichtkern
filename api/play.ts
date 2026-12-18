import { controls, validateTake, type Pad, type Take, type Input } from "./input.js"
import { keys, type Vec3, type Value } from "./motion.js"
import { shot, type Scene, type Part } from "./scene.js"
import { authored, factors } from "./shot.js"
import type { Geometry } from "./mesh.js"

const fields = [
  "x",
  "y",
  "z",
  "rx",
  "ry",
  "rz",
  "scale",
  "emission",
  "metallic",
  "roughness",
  "morph",
  "visible",
] as const
export type Change = Partial<Record<Exclude<(typeof fields)[number], "visible">, number>> & {
  visible?: boolean
}
export type World = {
  set: (path: string, values: Change) => void
  /** Replace the local vertex positions of a dynamic mesh, preserving indices and UVs. */
  deform: (path: string, positions: Float32Array) => void
  look: (eye: Vec3, target: Vec3) => void
  light: (index: number, patch: { position?: Vec3; to?: Vec3; power?: number }) => void
  canvas?: HTMLCanvasElement
}
/**
 * Export as `play` alongside the default scene to make its HTML interactive.
 * Use `build --renderer babylon --take input.json` to film the same controls.
 * Return false after the last changed frame to wait for input in the browser.
 */
export type Play = (world: World) => (input: Input) => void | boolean

/** Turn input or a recorded walk into ordinary part and camera curves. */
export function replay(
  base: Scene,
  play: Play | undefined,
  sample: Take | ((seconds: number, frame: number) => Pad) = () => ({}),
  options: { duration?: number; fps?: number } = {}
): Scene {
  const take = typeof sample === "function" ? undefined : sample
  if (take !== undefined) validateTake(take)
  const fps = take?.fps ?? options.fps ?? base.settings.fps ?? 60
  const duration = take ? take.frames.length / fps : (options.duration ?? base.settings.duration ?? 1)
  const frames = take ? take.frames.length : Math.round(fps * duration)
  if (frames < 1 || !Number.isSafeInteger(frames) || frames > 1e6) throw Error("Invalid replay duration")
  type Curve = [number, number][]
  const tracks = new Map<string | number, Map<string, Curve>>()
  function find(scene: Scene, path: string) {
    let list = scene.children
    let node
    for (const name of path.split("/")) {
      node = list.find(n => n.name === name)
      if (!node) throw Error("Unknown part " + path)
      list = node.children ?? []
    }
    return node!
  }
  function initial(path: string | number, key: string) {
    if (typeof path === "number") {
      const light = base.lights[path],
        index = Number(key)
      const point = index < 3 ? light.position : light.to
      const value = index === 6 ? light.power : typeof point !== "function" ? point?.[index % 3] : undefined
      if (typeof value === "number") return value
      throw Error("Set light " + path + " at the start of the replay")
    }
    if (path) {
      const node = find(base, path)
      const value = { ...node.transform, ...factors(node.material) } as Record<string, unknown>
      if (key === "visible" && (typeof value[key] === "boolean" || value[key] === undefined))
        return value[key] === false ? 0 : 1
      const start = value[key] ?? (key === "scale" ? 1 : key === "roughness" ? 0.45 : 0)
      if (
        typeof start === "number" &&
        (node.shape || key === "visible" || fields.indexOf(key as keyof Change) < 7)
      )
        return start
    }
    throw Error("Set " + (path ? path + "." + key : "the camera") + " at the start of the replay")
  }
  let frame = 0
  function save(path: string | number, key: string, value: number) {
    if (!Number.isFinite(value)) throw Error("Invalid " + key + " at frame " + frame)
    const channels = tracks.get(path) ?? new Map<string, Curve>()
    tracks.set(path, channels)
    let curve = channels.get(key)
    if (!curve) {
      curve = frame ? [[0, initial(path, key)]] : []
      channels.set(key, curve)
    }
    const last = curve.at(-1),
      time = frame / fps
    if (last && time === last[0]) last[1] = value
    else if (!last || value !== last[1]) {
      if (last && last[0] < (frame - 1) / fps) curve.push([(frame - 1) / fps, last[1]])
      curve.push([time, value])
    }
  }
  type Pose = Geometry & { kind: "mesh" }
  const poses = new Map<string, Pose[]>()
  const update = play?.({
    deform(path, positions) {
      let list = poses.get(path)
      if (!list) {
        const shape = find(base, path).shape as Pose | undefined
        if (shape?.kind !== "mesh" || !shape.dynamic) throw Error("Use a dynamic mesh for " + path)
        const p = shape.positions
        list = [{ ...shape, positions: p instanceof Float32Array ? p.slice() : new Float32Array(p.flat()) }]
        poses.set(path, list)
      }
      const last = list.at(-1)!.positions as Float32Array
      if (positions.length !== last.length)
        throw Error(
          "Invalid positions on " + path + " at frame " + frame + ". Expected " + last.length + " coordinates"
        )
      let i = 0
      while (i < positions.length && positions[i] === last[i] && Number.isFinite(positions[i])) i++
      if (i < positions.length) {
        for (; i < positions.length; i++)
          if (!Number.isFinite(positions[i]))
            throw Error(
              "Invalid positions on " +
                path +
                " at frame " +
                frame +
                ", vertex " +
                Math.floor(i / 3) +
                ", axis " +
                "xyz"[i % 3]
            )
        const { indices, uv } = list[0]
        if (!frame) list.length = 0
        list.push({ kind: "mesh", dynamic: true, indices, uv, positions: positions.slice() })
      }
      save(path, "morph", list.length - 1)
    },
    set(path, values) {
      for (const [k, v] of Object.entries(values)) save(path, k, typeof v === "boolean" ? Number(v) : v)
    },
    light(index, { position, to, power }) {
      if (!base.lights[index]) throw Error("Unknown light " + index)
      if (to && !base.lights[index].to) throw Error("Set an initial target for light " + index)
      position?.forEach((v, i) => save(index, String(i), v))
      to?.forEach((v, i) => save(index, String(i + 3), v))
      if (power !== undefined) save(index, "6", power)
    },
    look(eye, target) {
      ;[...eye, ...target].forEach((v, i) => save("", String(i), v))
    },
  })
  const input = controls()
  for (; frame < (take ? frames : frames + 1); frame++) {
    const pad = typeof sample === "function" ? sample(frame / fps, frame) : sample.frames[frame]
    update?.(input(frame / fps, frame ? 1 / fps : 0, pad))
    const camera = take?.frames[frame].camera
    if (camera !== undefined) {
      const values = [...camera.from, ...camera.to, camera.focus]
      values.forEach((v, i) => save("", String(i), v))
    } else if (!update) throw Error("Supply a play function or a camera at frame " + frame)
  }
  const parts: Record<string, Part> = Object.create(null)
  const pose: Value[] = []
  const lights = base.lights.map(l => ({ ...l }))
  for (const [path, axes] of tracks) {
    for (const [key, curve] of axes) {
      const value = curve.length === 1 ? curve[0][1] : keys(curve, key === "visible" ? "step" : "linear")
      if (typeof path === "number") {
        const lamp = lights[path],
          index = Number(key)
        if (index === 6) lamp.power = value
        else {
          const key = index < 3 ? "position" : "to"
          const point = lamp[key]!
          const copy: [Value, Value, Value] = typeof point === "function" ? [0, 0, 0] : [...point]
          copy[index % 3] = value
          lamp[key] = copy
        }
        continue
      }
      if (!path) {
        pose[Number(key)] = value
        continue
      }
      const part = (parts[path] ??= {})
      if (key === "emission" || key === "metallic" || key === "roughness") (part.material ??= {})[key] = value
      else Object.assign(part, { [key]: value })
    }
  }
  const [x, y, z, a, b, c, focus] = pose
  const scene = shot(base, {
    parts,
    camera: pose.length
      ? { from: [x, y, z], to: [a, b, c], ...(focus === undefined ? {} : { focus }) }
      : base.settings.camera,
  })
  for (const [path, list] of poses) {
    find(scene, path).shape = list.length > 1 ? { kind: "morph", poses: list } : list[0]
  }
  if (take && !(authored in scene.settings)) Object.assign(scene.settings, { [authored]: base.settings })
  Object.assign(scene.settings, { fps, duration })
  scene.lights.splice(0, lights.length, ...lights)
  return scene
}
