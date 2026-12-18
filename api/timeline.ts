import type { SceneData } from "./loader.js"
import type { Vec2, RenderOptions } from "./index.js"

const pixelLimit = 128 * 1024 * 1024

function validateSize(size: Vec2) {
  if (
    !Array.isArray(size) ||
    size.length !== 2 ||
    size.some(n => !Number.isSafeInteger(n) || n < 1 || n > 65536) ||
    size[0] * size[1] > pixelLimit
  )
    throw Error("Choose a positive image size within 128 megapixels")
}

export function dimensions(scene: SceneData, requested?: Vec2) {
  const size = requested ?? scene.settings.size ?? [1280, 720]
  const { fps = 60, duration = 1 } = scene.settings
  const frames = Math.max(1, Math.round(fps * duration))
  if (!(fps > 0 && duration > 0) || !Number.isSafeInteger(frames))
    throw Error("Use a positive frame rate and duration")
  validateSize(size)
  return { size, fps, frames }
}

export function sheet([w, h]: Vec2, count: number, passes = 1) {
  if (count < 1 || count > 64) throw Error("Use 1 to 64 tiles")
  const columns = Math.ceil(Math.sqrt(count))
  const size: Vec2 = [columns * w, Math.ceil(count / columns) * h]
  if (size[0] * size[1] * passes > pixelLimit) throw Error("Choose a smaller tile or pass set")
  return { columns, size }
}

// Both the image and a pixel query must sample the same discrete source frame.
export function clipAt(scene: SceneData, frame: number) {
  const { fps, frames } = dimensions(scene)
  if (!Number.isSafeInteger(frame) || frame < 0 || frame >= frames)
    throw Error("Choose a frame within 0:" + frames)
  if (!scene.cuts) return { scene, frame }
  const index = scene.cuts.findLastIndex(c => c.start <= frame)
  const cut = scene.cuts[index]
  if (!cut) throw Error("Add a cut to the film")
  const local = dimensions(cut.scene)
  const seconds = cut.offset + (cut.hold ? 0 : (frame - cut.start) / fps)
  const at = Math.min(local.frames - 1, Math.round(seconds * local.fps))
  return { scene: cut.scene, frame: at, cut: index + 1, secondsInScene: at / local.fps }
}

export function sampleCount(n: number) {
  if (!Number.isSafeInteger(n) || n < 1 || n > 4096) throw Error("Use 1 to 4096 samples for rendering")
  return n
}

// Apply the same frame and output limits before starting a renderer or a preview job.
export function renderPlan(
  movie: boolean,
  options: RenderOptions,
  source: { frames: number; size: Vec2; renderer?: RenderOptions["renderer"] }
) {
  const {
    size = source.size,
    renderer = source.renderer ?? "cycles",
    samples = 32,
    frame = 0,
    frames,
  } = options
  if (renderer !== "cycles" && renderer !== "eevee") throw Error("Use cycles or eevee")
  if (movie ? options.frame !== undefined : frames !== undefined)
    throw Error("Use frame with PNG and frames with movies")
  if (frames !== undefined && (!Array.isArray(frames) || frames.length !== 2))
    throw Error("Use frames: [start, end]")
  const [start, end] = movie ? (frames ?? [0, source.frames]) : [frame, frame + 1]
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end > source.frames ||
    end <= start
  )
    throw Error("Choose frames within 0:" + source.frames)
  validateSize(size)
  if (movie && size.some(n => n < 4 || n % 2))
    throw Error("Use even video dimensions of at least four pixels")
  return { renderer, samples: sampleCount(samples), size, start, end }
}
