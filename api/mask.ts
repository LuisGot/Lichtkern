import type { Canvas } from "@napi-rs/canvas"
import { kernel } from "./kernel.js"
import type { SceneData } from "./loader.js"
import { bytes } from "./graphics/pin.js"

// Both renderers number the scene in depth-first order, including groups.
function palette(scene: SceneData) {
  const parts: { path: string; source?: string }[] = []
  function visit(nodes: SceneData["children"], prefix = "") {
    for (const node of nodes) {
      const path = prefix + node.name
      parts.push({ path, source: node.source })
      if (node.children) visit(node.children, path + "/")
    }
  }
  visit(scene.children)
  return parts
}

export function indices(scene: SceneData) {
  const parts = palette(scene)
  if (parts.length > 65535) throw Error("Isolate a branch to render this ID mask")
  return new Map(parts.map(({ path }, i) => [path, i + 1]))
}

export function mask(canvas: Canvas, scene: SceneData) {
  const ctx = canvas.getContext("2d")
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height)
  const parts = palette(scene)
  const visible = kernel().mask(bytes(image.data), canvas.width, parts.length)
  ctx.putImageData(image, 0, 0)
  return visible.map(({ index, ...region }) => ({ ...parts[index], ...region }))
}
