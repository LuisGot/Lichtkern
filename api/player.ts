import type { Change, Pad, ScenePatch, Vec2, Vec3, World } from "./index.js"
import type { Override } from "./source.js"

type Part = { path: string; source: string | null; overrides?: Override[]; unit: "m" | "cm" | "mm" | "px" }
export type Hit = Part & { hit: Vec3 }
export type Found = Part & {
  local: { x: number; y: number; z: number }
  visible: boolean
  triangles: number
  material: {
    color: string
    unlit: boolean
    metallic: number | null
    roughness: number | null
    opacity: number
  }
}
type Paint = Change & { color?: string }
type Edit = {
  parts?: Record<string, Paint>
  lights?: Record<number, Parameters<World["light"]>[1]>
  geometry?: ScenePatch["geometry"]
}

/** In browser output use const app = await window.lichtkern. Open with #paused for scripted draws. */
export interface Player<Scene = unknown, Engine = { readonly name: "WebGPU" | "WebGL" }> {
  readonly canvas: HTMLCanvasElement
  readonly options: {
    size: Vec2
    fps: number
    frames: number
    frame: number
    walk?: boolean
    recordable: boolean
  }
  /** Underlying Babylon objects. Narrow these to your installed Babylon version to use native APIs. */
  readonly scene: Scene
  readonly engine: Engine
  play(): void
  stop(): void
  /** Seek an authored frame. Optional camera is [eyeX, eyeY, eyeZ, targetX, targetY, targetZ]. */
  render(frame: number, camera?: readonly number[]): void
  /** Advance by dt seconds, apply Pad input and draw once. */
  step(dt: number, pad?: Pad, time?: number): boolean | void
  /** Wait for submitted GPU work to finish. */
  finish(): Promise<void>
  camera(): { from: Vec3; to: Vec3; focus: number } & (
    { fov: number; aperture: number; ortho?: never } | { ortho: number; fov?: never; aperture?: never }
  )
  project(point: Vec3): Vec2 | null
  /** Set the focus for recording. Blender applies lens blur in the film. */
  focus(distance?: number): void
  reset(): void
  set(path: string, patch: Paint): void
  /** Apply a Blender sync result, or batch part and light changes in one redraw. */
  edit(changes: Edit): void
  deform(path: string, positions: Float32Array): void
  find(text?: string): Found[]
  /** Pixel coordinates are integers measured from the top left. */
  pick(x: number, y: number): Hit | undefined
  /** Apply optional changes, draw once and read the actual pixel. */
  inspect(x: number, y: number, changes?: Edit): Promise<{ at: Vec2; part: Hit | null; rgba: number[] }>
  capture(): Promise<Blob>
}

declare global {
  interface Window {
    lichtkern: Promise<Player>
  }
}
