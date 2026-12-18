import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync } from "node:fs"
import { dirname, extname, join, resolve } from "node:path"

import type { Take } from "./input.js"
import type { Hit } from "./player.js"
import type { Vec2 } from "./motion.js"

export type ExportOptions = {
  /** Use Babylon.js for an offline HTML scene. */
  renderer?: "babylon"
  optimize?: "auto" | "size" | "realtime" | "export"
  fidelity?: "exact" | "perceptual"
  /** Final file limit, e.g. "2MB". An oversized result never replaces the destination. */
  maxSize?: string
  /** Geometric error limit, e.g. "0.01mm". Only perceptual allows a change. */
  maxDeviation?: string
  /** Export one static frame instead of the full animation. */
  frame?: number
}

export type RenderOptions = Pick<ExportOptions, "optimize" | "fidelity" | "maxDeviation"> & {
  renderer?: "cycles" | "eevee"
  /** Composite the drawing over a local video. */
  over?: string
  /** Apply these edits in the render request. They persist in an open session. */
  edit?: Record<string, BlenderEdit>
  size?: Vec2
  samples?: number
  frame?: number
  /** Start inclusive, end exclusive, for an MP4. */
  frames?: Vec2
}

export type CaptureOptions = Omit<RenderOptions, "renderer" | "edit" | "over" | "samples"> & {
  /** Require a specific browser graphics API. By default Chrome can fall back to WebGL. */
  backend?: "webgpu" | "webgl"
  take?: Take
  /** Read the saved PNG pixel and the part behind any HTML overlay. */
  pick?: Vec2
}

/** A frame selects the PNG. The range selects movie frames. Model files retain the animation. */
export type BuildOptions = Pick<ExportOptions, "maxSize"> &
  (
    | (Omit<RenderOptions, "edit" | "over"> & {
        /** Override the movie settings for high-resolution PNGs in the same build. */
        still?: Pick<RenderOptions, "size" | "samples" | "renderer">
        backend?: never
        take?: never
        pick?: never
      })
    | (CaptureOptions & { renderer: "babylon"; samples?: never; still?: never })
  )

type ShapeEdit = {
  x?: number
  y?: number
  z?: number
  rx?: number
  ry?: number
  rz?: number
  scale?: number
  /** Modifier widths in the part's units, twist in degrees around the local Y axis. */
  bevel?: number
  thickness?: number
  twist?: number
  subdivision?: number
  array?: import("./solid.js").Repeat | null
}

export type BlenderEdit = ShapeEdit & {
  color?: string
  metallic?: number
  roughness?: number
  /** Move or reshape named Boolean operands without exposing them as visible parts. */
  tools?: Record<string, ShapeEdit>
}

/** Serializable changes for Player.edit. Mesh arrays contain base64-encoded f32 attributes and u32 indices. */
export type ScenePatch = {
  parts: Record<
    string,
    Pick<BlenderEdit, "x" | "y" | "z" | "rx" | "ry" | "rz" | "scale" | "color" | "metallic" | "roughness">
  >
  geometry: Record<string, { positions: string; indices: string; normals: string; uv: string }>
}

export type RenderResult = {
  output: string
  renderer: "cycles" | "eevee" | "canvas" | "film" | "babylon"
  /** Graphics API that produced a browser capture. */
  backend?: "WebGPU" | "WebGL"
  frames: number
  renderedFrames?: number
  fps: number
  size: Vec2
  samples: number
  bytes: number
  warnings: string[]
  renderMs: number
  /** Available on request for a browser still, in output pixels from the top left. */
  pick?: { at: Vec2; rgba: number[]; part: Hit | null }
}

/** Reuse a single imported scene and close it after the last operation. */
export interface BlenderSession {
  edit(parts: Record<string, BlenderEdit>): Promise<{ ms: number }>
  /** Collect edits since the previous sync. Material and pose edits omit geometry. */
  sync(): Promise<ScenePatch>
  render(
    path: string,
    options?: Pick<RenderOptions, "renderer" | "size" | "samples" | "frame" | "frames" | "edit">
  ): Promise<RenderResult>
  save(path: string): Promise<{ output: string; bytes: number; warnings: string[] }>
  close(): Promise<void>
  [Symbol.asyncDispose](): Promise<void>
}

export type ExportResult = {
  output: string
  bytes: number
  warnings: string[]
  meshes: number
  frames: number
  fps: number
  size: Vec2
  optimization: {
    goal: NonNullable<ExportOptions["optimize"]>
    fidelity: NonNullable<ExportOptions["fidelity"]>
    trianglesBefore: number
    triangles: number
    simplified: number
    estimatedMeshes: number
    boundMeters: number | null
  }
}

// A failed render or an oversize package never replaces an earlier delivery.
// Keep the staging area on the destination's filesystem for an atomic rename.
export async function publishFile<T>(path: string, write: (target: string) => Promise<T>, maxSize?: number) {
  const output = resolve(path)
  mkdirSync(dirname(output), { recursive: true })
  const dir = mkdtempSync(join(dirname(output), ".lichtkern-"))
  try {
    const target = join(dir, "result" + extname(output))
    const result = await write(target)
    const bytes = statSync(target).size
    if (!bytes) throw Error("Empty output for " + path)
    if (maxSize !== undefined && bytes > maxSize)
      throw Error("Output needs " + bytes + " bytes, above maxSize of " + maxSize + " bytes")
    renameSync(target, output)
    return { ...result, output, bytes }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
