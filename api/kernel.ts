import { createRequire } from "node:module"
import type { Vec2, Vec3 } from "./motion.js"

type Kernels = typeof import("../dist/wasm/core.js") & {
  compile(command: "diff" | "inspect" | "export", input: string): string
  mask(
    pixels: Uint8Array,
    width: number,
    parts: number
  ): {
    index: number
    idRgb: Vec3
    area: number
    pixels: [number, number, number, number]
    at: Vec2
  }[]
  track(
    source: string,
    width: number,
    height: number,
    fps: number,
    corners: Float64Array
  ): Promise<Float64Array>
}
let instance: Kernels | undefined

/** Load the Node binding only for scenes using a numerical kernel. */
export function kernel(): Kernels {
  return (instance ??= createRequire(import.meta.url)(`./${process.platform}-${process.arch}.node`))
}
