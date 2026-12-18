import { kernel } from "./kernel.js"
import { probe } from "./graphics/probe.js"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { graphic, type Material, type Scene } from "./scene.js"
import { caller } from "./source.js"
import type { Vec2 } from "./motion.js"

/** Pixel coordinates from the top left, clockwise from the first corner. */
export type Quad = readonly [Vec2, Vec2, Vec2, Vec2]
export type Plane = { src: string; size: Vec2; fps: number; frames: readonly Quad[] }

/** Follow a textured, rigid plane from frame zero. No tracking markers needed. */
export async function trackPlane(
  source: string | URL,
  corners: Quad,
  { fps }: { fps?: number } = {}
): Promise<Plane> {
  const src = source instanceof URL ? fileURLToPath(source) : resolve(source)
  const { width, height, fps: rate } = probe(src)
  fps ??= rate
  if (!(fps > 0 && Number.isFinite(fps))) throw Error("Provide a positive frame rate")
  const track = await kernel().track(src, width, height, fps, new Float64Array(corners.flat()))
  const frames: Quad[] = []
  for (let i = 0; i < track.length; i += 8) {
    frames.push([
      [track[i], track[i + 1]],
      [track[i + 2], track[i + 3]],
      [track[i + 4], track[i + 5]],
      [track[i + 6], track[i + 7]],
    ])
  }
  return { src, size: [width, height], fps, frames }
}

/** Replace the insert without having to track again. */
export function cornerPin(
  { src, size, fps, frames }: Plane,
  insert: string | Scene,
  { blend, ...material }: Material & { blend?: "multiply" | "screen" } = {}
) {
  if (!frames.length) throw Error("A plane needs at least one frame")
  if (blend && blend !== "multiply" && blend !== "screen") throw Error("Use multiply or screen")
  const scene = graphic({ size, fps, duration: frames.length / fps })
  scene.video(src, size, { name: "Plate" })
  // Compositing needs only the current quad. The model compiler tessellates
  // the surface when a shot actually needs geometry.
  const last = frames.length - 1
  scene.children.push({
    name: "Insert",
    source: caller(),
    transform: last ? { morph: t => Math.min(last, t * fps) } : {},
    shape: { kind: "pin", size, frames },
    material: { ...material, map: insert },
    blend,
  })
  return scene
}
