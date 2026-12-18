import type { Track, Value } from "../index.js"
import { kernel } from "../kernel.js"

// Keep one window per authored curve. A still or a reverse seek can start anywhere.
export function clock(fps: number) {
  const windows = new Map<Track, { start: number; values: Float64Array }>()
  return function sample(value: Value, time: number, frame: number): number {
    if (typeof value === "number") return value
    if (typeof value === "function") return value(time, frame)
    const { keys, ease } = value
    if (time <= keys[0][0]) return keys[0][1]
    if (time >= keys[keys.length - 1][0]) return keys[keys.length - 1][1]
    let window = windows.get(value)
    if (!window || frame < window.start || frame - window.start >= window.values.length) {
      const packed = new Float64Array(keys.length * 2)
      for (let i = 0; i < keys.length; i++) {
        packed[2 * i] = keys[i][0]
        packed[2 * i + 1] = keys[i][1]
      }
      const count = Math.min(256, Math.ceil(keys[keys.length - 1][0] * fps) - frame + 1)
      const values = kernel().curve(packed, ease, frame, fps, count)
      window = { start: frame, values }
      windows.set(value, window)
    }
    return window.values[frame - window.start]
  }
}
