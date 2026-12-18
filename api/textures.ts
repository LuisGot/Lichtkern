import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import type { SceneData } from "./loader.js"
import type { Painting, Scene, Texture, Video } from "./index.js"

type Nodes = SceneData["children"]
type Moving = Scene | Video | Painting
type Feed = { source: Moving; paths: string[] }
type FilmMap = { paths: string[]; file: string }

async function open(source: Moving, base: string, fps: number) {
  const { createCanvas } = await import("@napi-rs/canvas")
  if ("src" in source) {
    const { video } = await import("./graphics/video.js")
    const clip = video(resolve(dirname(base), source.src), source, fps)
    return {
      async frame(at: number) {
        const image = await clip.read(at / fps)
        return (image ?? createCanvas(1, 1)).toBuffer("image/png")
      },
      close: clip.close,
    }
  }
  if ("audio" in source && source.audio.length) throw Error("Use a scene without sound as a texture")
  const { childImage } = await import("./graphics/canvas.js")
  const stream = childImage(source, base, fps)
  const { fps: rate = 60, duration = 1 } = "paint" in source ? { fps, duration: Infinity } : source.settings
  return {
    async frame(at: number) {
      const i = Math.floor((at * rate) / fps + 1e-6)
      if (i < 0 || i >= Math.max(1, Math.round(duration * rate)))
        throw Error("Texture frame outside the scene")
      const image = await stream.frame(i)
      if ("toBuffer" in image) return image.toBuffer("image/png")
      const canvas = createCanvas(image.width, image.height)
      canvas.getContext("2d").drawImage(image, 0, 0)
      return canvas.toBuffer("image/png")
    },
    close: stream.close,
  }
}

// A portable model embeds a still. Blender can also use a temporary image
// sequence for the exact range of frames being rendered.
export async function snapshots(scene: SceneData, base: string, frame?: number, blender = false) {
  const sources = new Map<Texture, Promise<Texture>>()
  const feeds = new Map<Moving, Feed>()
  const { fps = 60 } = scene.settings
  async function capture(source: Moving | { scene: Scene; frame: number }) {
    const fixed = "scene" in source
    const stream = await (fixed
      ? open(source.scene, base, source.scene.settings.fps ?? 60)
      : open(source, base, fps))
    try {
      return { png: (await stream.frame(fixed ? source.frame : (frame ?? 0))).toString("base64") }
    } finally {
      await stream.close()
    }
  }
  async function visit(nodes: Nodes, prefix = ""): Promise<Nodes> {
    let copy: Nodes | undefined
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i],
        source = node.material?.map
      const path = prefix + node.name
      if (
        source &&
        typeof source === "object" &&
        !("png" in source || "rgba" in source) &&
        (blender || !("src" in source))
      ) {
        if (!sources.has(source)) sources.set(source, capture(source))
        const map = await sources.get(source)!
        if (frame === undefined && !("scene" in source)) {
          if (!feeds.has(source)) feeds.set(source, { source, paths: [] })
          feeds.get(source)!.paths.push(path)
        }
        ;(copy ??= nodes.slice())[i] = { ...node, material: { ...node.material, map } }
      } else if (node.children) {
        const children = await visit(node.children, path + "/")
        if (children !== node.children) (copy ??= nodes.slice())[i] = { ...node, children }
      }
    }
    return copy ?? nodes
  }
  const children = await visit(scene.children)

  async function withFrames<T>(
    tmp: string,
    start: number,
    end: number,
    render: (images?: FilmMap[]) => Promise<T>
  ) {
    if (!feeds.size || (start === 0 && end === 1)) return render()
    const dir = mkdtempSync(join(tmp, "textures-"))
    const maps: FilmMap[] = []
    try {
      for (const { source, paths } of feeds.values()) {
        const stream = await open(source, base, fps)
        const name = (i: number) => join(dir, maps.length + "-" + String(i).padStart(6, "0") + ".png")
        try {
          for (let f = start; f < end; f++) writeFileSync(name(f - start + 1), await stream.frame(f))
          maps.push({ paths, file: name(1) })
        } finally {
          await stream.close()
        }
      }
      return await render(maps)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  return {
    scene: children === scene.children ? scene : { ...scene, children },
    animated: feeds.size > 0,
    withFrames,
  }
}
