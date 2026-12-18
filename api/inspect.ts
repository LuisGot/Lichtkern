import { clipAt, dimensions, sheet } from "./timeline.js"
import { dirname, resolve } from "node:path"
import { bake } from "./bridge.js"
import { encode, inputs, sampleMeshes, type SceneData } from "./loader.js"
import { kernel } from "./kernel.js"
import { snapshots } from "./textures.js"
import type { Camera, Vec2, Vec3 } from "./index.js"
import type { Override } from "./source.js"

export type View = "camera" | "front" | "back" | "left" | "right" | "top" | "bottom"
export type Tile = readonly [frame: number, view: View]
export type InspectOptions = {
  size?: Vec2
  frame?: number
  find?: string
  /** Pixel from the top left. The result lists frontmost intersections first. */
  pick?: Vec2
}
export type PartInfo = {
  path: string
  source?: string
  idRgb: Vec3
  min: Vec3
  max: Vec3
  pixels: readonly number[] | null
  framing: "inside" | "cropped" | "outside"
  triangles: number
  hit?: Vec3
  normal?: Vec3
  depth?: number
  blurDiameterPx?: number
  uv?: Vec2
  local?: Record<string, unknown>
  material?: Record<string, unknown>
  unit?: string
  overrides?: Override[]
}
export type Inspection = {
  parts: PartInfo[]
  frame: number | null
  frames: number
  size: Vec2
  fps: number
  unit: string
  camera?: Camera
  tile?: { index: number; frame: number; view: View; at: Vec2 } | null
  cut?: number
  secondsInScene?: number
}

export async function inspect(
  scene: SceneData,
  options: InspectOptions & { tiles?: Tile[]; optimize?: object } = {},
  base = resolve("scene.ts")
): Promise<Inspection> {
  const { tiles, frame = 0, pick } = options
  const { size, frames, fps } = dimensions(scene, options.size)
  const { columns, size: canvas } = sheet(size, tiles?.length ?? 1)
  if (pick && (pick.length !== 2 || pick.some((n, i) => !Number.isSafeInteger(n) || n < 0 || n >= canvas[i])))
    throw Error("Choose a pixel inside the canvas")
  inputs(scene, base)
  let tile: Inspection["tile"]
  if (tiles) {
    if (!pick) throw Error("Pick a pixel on the sheet")
    if (tiles.some(([n]) => !Number.isSafeInteger(n) || n < 0 || n >= frames))
      throw Error("Choose frames within 0:" + frames)
    const [w, h] = size
    const index = Math.floor(pick[1] / h) * columns + Math.floor(pick[0] / w)
    if (!tiles[index])
      return {
        parts: [],
        unit: scene.settings.flat ? "px" : (scene.settings.unit ?? "m"),
        frame: null,
        frames,
        fps,
        size,
        tile: null,
      }
    const [at, view] = tiles[index]
    tile = { index, frame: at, view, at: [pick[0] % w, pick[1] % h] }
  }
  const at = tile?.frame ?? frame
  const shot = clipAt(scene, at)
  const sampled = sampleMeshes(shot.scene, [shot.frame], 1)
  const snapshot = await snapshots(sampled, base, shot.frame)
  const prepared = await bake(snapshot.scene)
  const data = encode(
    {
      scene: prepared.scene,
      size,
      frame: shot.frame,
      pick: tile?.at ?? pick,
      view: tile?.view,
      find: options.find,
      optimize: options.optimize,
    },
    dirname(base)
  )
  const result = JSON.parse(kernel().compile("inspect", data))
  return { ...result, frame: at, frames, fps, tile, cut: shot.cut, secondsInScene: shot.secondsInScene }
}
