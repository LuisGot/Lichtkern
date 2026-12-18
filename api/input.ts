import type { Vec3 } from "./motion.js"

export type Pad = {
  /** Held keyboard codes, e.g. ["KeyW","Space"]. */
  keys?: readonly string[]
  /** Physical presses since the last frame, in order, without auto-repeat. */
  presses?: readonly { code: string; key: string }[]
  /** Coordinates are normalized from the top left. */
  pointer?: { x: number; y: number; down: boolean }
  /** Includes repeats, backspace and newline. */
  text?: string
}

/** One input or free camera pose per frame, starting at time zero. */
export type Take = {
  fps: number
  frames: readonly (Pad & { camera?: { from: Vec3; to: Vec3; focus: number } })[]
}
/** Controller time and dt in seconds. Use keyboard codes for down, pressed and released. */
export type Input = Required<Pick<Pad, "pointer" | "text" | "presses">> & {
  time: number
  dt: number
  down: (code: string) => boolean
  pressed: (code: string) => boolean
  released: (code: string) => boolean
}

export function keyText(key: string) {
  return key === "Backspace" ? "\b" : key === "Enter" ? "\n" : [...key].length === 1 ? key : ""
}

export function controls() {
  let previous = new Set<string>()
  return (time: number, dt: number, pad: Pad): Input => {
    const held = new Set(pad.keys)
    const presses = pad.presses ?? []
    let text = pad.text ?? ""
    for (const { code, key } of presses) {
      held.add(code)
      if (pad.text === undefined) text += keyText(key)
    }
    const last = previous
    previous = held
    return {
      time,
      dt,
      pointer: pad.pointer ?? { x: 0.5, y: 0.5, down: false },
      text,
      presses,
      down: k => held.has(k),
      pressed: k => held.has(k) && (!last.has(k) || presses.some(p => p.code === k)),
      released: k => !held.has(k) && last.has(k),
    }
  }
}

export function validateTake(take: Take) {
  if (!take || !Array.isArray(take.frames) || !Number.isFinite(take.fps) || take.fps <= 0)
    throw Error("A take needs a positive fps and an array of frames")
  for (const [frame, pad] of take.frames.entries()) {
    const { keys, text, pointer, presses, camera } = pad ?? {}
    if (
      !pad ||
      typeof pad !== "object" ||
      Array.isArray(pad) ||
      (keys !== undefined && (!Array.isArray(keys) || keys.some(k => typeof k !== "string"))) ||
      (presses !== undefined &&
        (!Array.isArray(presses) ||
          presses.some(p => !p || typeof p.code !== "string" || typeof p.key !== "string"))) ||
      (text !== undefined && typeof text !== "string") ||
      (pointer !== undefined &&
        (!pointer ||
          !Number.isFinite(pointer.x) ||
          !Number.isFinite(pointer.y) ||
          typeof pointer.down !== "boolean"))
    )
      throw Error("Invalid input at frame " + frame)
    if (camera !== undefined) {
      const point = (p: Vec3) => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite)
      if (
        !camera ||
        !point(camera.from) ||
        !point(camera.to) ||
        !Number.isFinite(camera.focus) ||
        camera.focus <= 0
      )
        throw Error("Invalid camera at frame " + frame)
    }
  }
}
