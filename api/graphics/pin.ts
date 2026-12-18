import { createCanvas, type SKRSContext2D, type Image, type Canvas } from "@napi-rs/canvas"
import type { Quad } from "../track.js"
import { kernel } from "../kernel.js"

export function bytes(data: Uint8ClampedArray) {
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
}

export function print(
  context: SKRSContext2D,
  source: Canvas | Image,
  corners: Quad,
  blend?: "multiply" | "screen",
  index?: number
) {
  const { width: w, height: h } = source
  const transform = context.getTransform()
  const target = corners.map(([x, y]) => [
    transform.a * x + transform.c * y + transform.e,
    transform.b * x + transform.d * y + transform.f,
  ])
  const xs = target.map(p => p[0]),
    ys = target.map(p => p[1])
  const left = Math.max(0, Math.floor(Math.min(...xs))),
    top = Math.max(0, Math.floor(Math.min(...ys)))
  const width = Math.min(context.canvas.width, Math.ceil(Math.max(...xs))) - left
  const height = Math.min(context.canvas.height, Math.ceil(Math.max(...ys))) - top
  if (width <= 0 || height <= 0) return
  const canvas = "getContext" in source ? source : createCanvas(w, h)
  const ctx = canvas.getContext("2d")
  if (canvas !== source) ctx.drawImage(source, 0, 0)
  const pixels = ctx.getImageData(0, 0, w, h).data
  const image = context.getImageData(left, top, width, height)
  kernel().imprint(
    bytes(pixels),
    bytes(image.data),
    new Float64Array(target.flat()),
    new Uint32Array([w, width, left, top]),
    context.globalAlpha,
    blend ?? "",
    index ?? 0
  )
  context.putImageData(image, left, top)
}
