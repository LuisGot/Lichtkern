import { packed } from "../mesh.js"
import {
  createCanvas,
  GlobalFonts,
  loadImage,
  Path2D,
  type Canvas,
  type Image,
  type SKRSContext2D,
} from "@napi-rs/canvas"
import { existsSync } from "node:fs"
import { dirname, resolve } from "node:path"
import {
  type Geometry,
  type Painting,
  type Scene,
  type TextOptions,
  type Texture,
  type Vec2,
} from "../index.js"
import type { SceneData } from "../loader.js"
import type { Quad } from "../track.js"
import { clock } from "./clock.js"
import { bytes, print } from "./pin.js"
import { kernel } from "../kernel.js"
import { video } from "./video.js"

type Node = SceneData["children"][number]
type Shape =
  | { kind: "polygon"; points: Vec2[] }
  | { kind: "line"; points: Vec2[]; width: number; closed: boolean }
  | { kind: "circle"; radius: number }
  | { kind: "path"; d: string; stroke?: number }
  | { kind: "panel"; size: Vec2; radius: number }
  | { kind: "pin"; size: Vec2; frames: readonly Quad[] }
  | ({ kind: "mesh" } & Geometry)
  | { kind: "morph"; poses: Geometry[] }
  | ({ kind: "text"; content: string } & Required<Pick<TextOptions, "size" | "weight" | "tracking">> &
      Pick<TextOptions, "font">)

function color(value: string) {
  if (!/^#?(?:[a-f\d]{3}){1,2}$/i.test(value)) throw Error("Use a hex color, received " + value)
  return value.startsWith("#") ? value : "#" + value
}

function family(font: TextOptions["font"], dir: string) {
  if (font === undefined) return "sans-serif"
  const choices = typeof font === "string" ? [font] : font
  for (const name of choices) {
    const file = resolve(dir, name)
    if (existsSync(file)) {
      if (!GlobalFonts.registerFromPath(file, file)) throw Error("Cannot open font " + name)
      return JSON.stringify(file)
    }
    if (["serif", "sans-serif", "monospace"].includes(name)) return name
    if (GlobalFonts.families.some(f => f.family.toLowerCase() === name.toLowerCase()))
      return JSON.stringify(name)
  }
  throw Error("Cannot find font " + choices.join(" or "))
}

function text(ctx: SKRSContext2D, shape: Extract<Shape, { kind: "text" }>, font: string) {
  const { size, weight, content, tracking } = shape
  const em = typeof size === "number" ? size : size[1]
  ctx.scale(1, -1)
  ctx.font = weight + " " + em + "px " + font
  ctx.letterSpacing = tracking + "px"
  const {
    actualBoundingBoxAscent: a,
    actualBoundingBoxDescent: d,
    actualBoundingBoxLeft: l,
    actualBoundingBoxRight: r,
  } = ctx.measureText(content)
  if (typeof size !== "number" && a + d > 0 && l + r > 0) ctx.scale(size[0] / (l + r), size[1] / (a + d))
  ctx.fillText(content, (l - r) * 0.5, (a - d) * 0.5)
}

function path(shape: Shape, pose: number) {
  if (shape.kind === "path") return new Path2D(shape.d)
  const p = new Path2D()
  switch (shape.kind) {
    case "circle":
      p.arc(0, 0, shape.radius, 0, 2 * Math.PI)
      break
    case "polygon":
    case "line":
      for (const [i, [x, y]] of shape.points.entries()) {
        if (i === 0) p.moveTo(x, y)
        else p.lineTo(x, y)
      }
      if (shape.kind === "polygon" || shape.closed) p.closePath()
      break
    case "panel": {
      const [w, h] = shape.size
      p.roundRect(-w / 2, -h / 2, w, h, shape.radius)
      break
    }
    case "mesh":
    case "morph": {
      const meshes = shape.kind === "morph" ? shape.poses : [shape]
      const i = Math.floor(pose),
        f = pose - i
      const { positions, indices } = meshes[i],
        other = meshes[i + 1]?.positions
      const at = (p: Geometry["positions"], j: number, k: number) => (packed(p) ? p[j * 3 + k] : p[j][k])
      const component = (j: number, k: number) =>
        at(positions, j, k) * (1 - f) + (f && other ? f * at(other, j, k) : 0)
      for (let k = 0; k < indices.length; k += 3) {
        const [a, b, c] = [indices[k], indices[k + 1], indices[k + 2]]
        p.moveTo(component(a, 0), component(a, 1))
        p.lineTo(component(b, 0), component(b, 1))
        p.lineTo(component(c, 0), component(c, 1))
        p.closePath()
      }
      break
    }
    default:
      throw Error("Use a 2D shape in a graphic")
  }
  return p
}

function bounds(shape: Shape) {
  if (shape.kind === "panel") return shape.size
  if (shape.kind === "circle") return [2 * shape.radius, 2 * shape.radius]
  if (shape.kind !== "polygon") throw Error("Map images onto a rectangle, polygon or circle")
  const xs = shape.points.map(p => p[0]),
    ys = shape.points.map(p => p[1])
  return [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)]
}

// Sample the image at output resolution before replacing each visible pixel.
function stamp(ctx: SKRSContext2D, image: Canvas | Image, path: Path2D, w: number, h: number, index: number) {
  const { a, b, c, d, e, f } = ctx.getTransform()
  const dx = (Math.abs(a * w) + Math.abs(c * h)) / 2,
    dy = (Math.abs(b * w) + Math.abs(d * h)) / 2
  const x = Math.max(0, Math.floor(e - dx)),
    y = Math.max(0, Math.floor(f - dy))
  const width = Math.min(ctx.canvas.width, Math.ceil(e + dx)) - x
  const height = Math.min(ctx.canvas.height, Math.ceil(f + dy)) - y
  if (width <= 0 || height <= 0) return
  const mask = createCanvas(width, height).getContext("2d")
  mask.antialias = "none"
  mask.setTransform(a, b, c, d, e - x, f - y)
  mask.clip(path)
  mask.scale(1, -1)
  mask.drawImage(image, -w / 2, -h / 2, w, h)
  const pixels = mask.getImageData(0, 0, width, height).data
  const dest = ctx.getImageData(x, y, width, height)
  kernel().stamp(bytes(pixels), bytes(dest.data), index)
  ctx.putImageData(dest, x, y)
}

type Picture = (time: number) => Promise<Canvas | Image | undefined>

export function drawing(scene: SceneData, base: string, size: Vec2, indices?: Map<string, number>) {
  const [width, height] = size
  const canvas = createCanvas(width, height)
  const ctx = canvas.getContext("2d")
  if (indices) ctx.antialias = "none"
  const dir = dirname(base)
  const { background = "transparent", fps = 60, camera } = scene.settings
  const sample = clock(fps)
  const images = new Map<Texture, Picture>()
  const cleanup: (() => unknown)[] = []
  const paths = new Map<Shape, Path2D>()
  const fonts = new Map<Shape, string>()

  function picture(map: Texture): Picture {
    if (typeof map === "string") {
      const bitmap = loadImage(resolve(dir, map))
      return () => bitmap
    }
    if ("rgba" in map) {
      const canvas = createCanvas(map.width, map.height)
      const ctx = canvas.getContext("2d")
      const data = ctx.createImageData(map.width, map.height)
      data.data.set(map.rgba)
      ctx.putImageData(data, 0, 0)
      return async () => canvas
    }
    if ("png" in map) {
      const bitmap = loadImage(Buffer.from(map.png, "base64"))
      return () => bitmap
    }
    if ("src" in map) {
      const source = video(resolve(dir, map.src), map, fps)
      cleanup.push(source.close)
      return source.read
    }
    const child = "scene" in map ? map.scene : map
    const render = childImage(child, base, fps)
    cleanup.push(render.close)
    let last = -1,
      image: Canvas | Image
    return async time => {
      const childFPS = "paint" in child ? fps : (child.settings.fps ?? 60)
      const frame = "scene" in map ? map.frame : Math.floor(time * childFPS + 1e-6)
      if (frame !== last) {
        image = await render.frame(frame)
        last = frame
      }
      return image
    }
  }

  async function draw(node: Node, time: number, frame: number, prefix: string): Promise<void> {
    const id = prefix + node.name
    const { transform: t, material: m = {} } = node
    const value = (v: Parameters<typeof sample>[0]) => sample(v, time, frame)
    if (t.visible !== undefined) {
      const v =
        typeof t.visible === "function"
          ? t.visible(time, frame)
          : typeof t.visible === "boolean"
            ? t.visible
            : value(t.visible)
      if (Number(v) < 0.5) return
    }
    ctx.save()
    try {
      ctx.translate(value(t.x ?? 0), value(t.y ?? 0))
      if (t.rz !== undefined) ctx.rotate((Math.PI * value(t.rz)) / 180)
      if (t.scale !== undefined) {
        const raw = typeof t.scale === "function" ? t.scale(time, frame) : t.scale
        if (Array.isArray(raw)) ctx.scale(value(raw[0]), value(raw[1]))
        else {
          const s = value(raw as number)
          ctx.scale(s, s)
        }
      }
      if (node.children) {
        for (const child of node.children) await draw(child, time, frame, id + "/")
        return
      }
      const shape = node.shape as Shape
      const opacity = value(m.opacity ?? 1)
      if (!(opacity >= 0 && opacity <= 1)) throw Error("Opacity must be in 0..1")
      if (!opacity) return
      ctx.globalAlpha = indices ? 1 : opacity
      const index = indices?.get(id)
      ctx.fillStyle = ctx.strokeStyle = index
        ? `rgb(${index & 255},${index >> 8},0)`
        : color(m.color ?? "#ffffff")
      if (shape.kind === "text") {
        if (!fonts.has(shape)) fonts.set(shape, family(shape.font, dir))
        return text(ctx, shape, fonts.get(shape)!)
      }
      let image
      if (m.map) {
        if (!images.has(m.map)) images.set(m.map, picture(m.map))
        image = await images.get(m.map)!(time)
        if (!image) return
        if (shape.kind === "pin") {
          const [w, h] = shape.size
          ctx.translate(-w / 2, h / 2)
          ctx.scale(1, -1)
          const corners = shape.frames[Math.min(frame, shape.frames.length - 1)]
          return print(ctx, image, corners, node.blend, index)
        }
      }
      const geometry = paths.get(shape) ?? path(shape, value(t.morph ?? 0))
      if (shape.kind !== "morph") paths.set(shape, geometry)
      const stroke = shape.kind === "line" ? shape.width : shape.kind === "path" ? shape.stroke : 0
      if (shape.kind === "path") ctx.scale(1, -1)
      if (image) {
        const [w, h] = bounds(shape)
        if (index) return stamp(ctx, image, geometry, w, h, index)
        ctx.clip(geometry)
        ctx.scale(1, -1)
        ctx.drawImage(image, -w / 2, -h / 2, w, h)
      } else if (stroke) {
        ctx.lineWidth = stroke
        ctx.lineCap = ctx.lineJoin = "round"
        ctx.stroke(geometry)
      } else ctx.fill(geometry)
    } catch (error) {
      if (node.children) throw error
      throw Error(id + (node.source ? " (" + node.source + ")" : "") + ": " + (error as Error).message)
    } finally {
      ctx.restore()
    }
  }

  return {
    async frame(frame: number) {
      const time = frame / fps
      ctx.resetTransform()
      ctx.clearRect(0, 0, width, height)
      if (!indices && typeof background === "string" && background !== "transparent") {
        ctx.fillStyle = color(background)
        ctx.fillRect(0, 0, width, height)
      }
      const ortho = sample(camera?.ortho ?? height, time, frame)
      const from = camera?.from ?? [0, 0, 0]
      const [x, y] = typeof from === "function" ? from(time, frame) : from.map(v => sample(v, time, frame))
      ctx.translate(width / 2, height / 2)
      ctx.scale(height / ortho, -height / ortho)
      ctx.translate(-x, -y)
      for (const node of scene.children) await draw(node, time, frame, "")
      ctx.resetTransform()
      return canvas
    },
    async close() {
      await Promise.all(cleanup.map(fn => fn()))
    },
  }
}

export function childImage(
  scene: Scene | Painting,
  base: string,
  fps: number
): { frame: (f: number) => Promise<Canvas | Image>; close: () => Promise<void> } {
  if ("paint" in scene) {
    const canvas = createCanvas(...scene.size)
    const ctx = canvas.getContext("2d")
    return {
      async frame(at) {
        ctx.reset()
        await scene.paint(ctx, at / fps, at)
        return canvas
      },
      async close() {},
    }
  }
  const size = scene.settings.size ?? [1280, 720]
  if (scene.settings.flat) return drawing(scene, base, size)
  let session: Awaited<ReturnType<Scene["blender"]>> | undefined
  let dir: string
  return {
    async frame(frame) {
      const { openBlender } = await import("../blender.js")
      const { mkdtempSync } = await import("node:fs")
      const { tmpdir } = await import("node:os")
      dir ??= mkdtempSync(resolve(tmpdir(), "lichtkern-"))
      session ??= await openBlender(scene, {}, base)
      const file = resolve(dir, "frame.png")
      await session.render(file, { frame, renderer: "cycles" })
      return loadImage(file)
    },
    async close() {
      const { rmSync } = await import("node:fs")
      await session?.close()
      if (dir) rmSync(dir, { recursive: true, force: true })
    },
  }
}
