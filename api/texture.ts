import { kernel } from "./kernel.js"
import type { SKRSContext2D } from "@napi-rs/canvas"
import type { Vec2 } from "./index.js"

/** Draw in pixels from the top left. The scene supplies the time in seconds and zero-based frame. */
export type Painting = {
  size: Vec2
  paint: (ctx: SKRSContext2D, time: number, frame: number) => void | Promise<void>
}

type Pixel = readonly [r: number, g: number, b: number, alpha?: number]
export type Bitmap = { width: number; height: number; rgba: Uint8ClampedArray }

function dimensions(size: number | Vec2): Vec2 {
  const shape: Vec2 = typeof size === "number" ? [size, size] : size
  if (shape.some(n => !Number.isSafeInteger(n) || n < 1) || shape[0] * shape[1] > 4096 * 4096)
    throw Error("Use positive texture dimensions up to 16 megapixels")
  return shape
}

/** Sample at pixel centers, top left first. Channels range from zero to one. */
export function texture(size: number | Vec2, pixel: (u: number, v: number) => Pixel): Bitmap {
  const [width, height] = dimensions(size)
  const rgba = new Uint8ClampedArray(width * height * 4)
  let i = 0
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const [r, g, b, a = 1] = pixel((x + 0.5) / width, (y + 0.5) / height)
      if (!Number.isFinite(r + g + b + a)) throw Error("Invalid texture channel at " + x + "," + y)
      rgba[i++] = r * 255
      rgba[i++] = g * 255
      rgba[i++] = b * 255
      rgba[i++] = a * 255
    }
  return { width, height, rgba }
}

/** Turn a tiling height field into a tangent-space normal map. Strength is measured in texels. */
export function bump(size: number | Vec2, height: (u: number, v: number) => number, strength = 1): Bitmap {
  const [w, h] = dimensions(size)
  const z = new Float32Array(w * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) z[y * w + x] = height((x + 0.5) / w, (y + 0.5) / h)

  const pixels = kernel().relief(z, w, strength)
  const rgba = new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength)
  return { width: w, height: h, rgba }
}
