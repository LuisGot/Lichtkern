import { probe } from "./probe.js"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createCanvas, ImageData } from "@napi-rs/canvas"
import type { Video } from "../index.js"

// Decode sequentially once. Seeking backwards makes a fresh stream.
export function video(file: string, { at = 0, offset = 0, duration = Infinity }: Video, fps: number) {
  const { width, height, duration: total } = probe(file)
  const end = Math.min(duration, total - offset)
  if (!(offset >= 0 && end > 0 && Number.isFinite(at))) throw Error("Invalid video offset or duration")
  const canvas = createCanvas(width, height)
  const context = canvas.getContext("2d")
  const image = new ImageData(width, height)
  const bytes = Buffer.from(image.data.buffer)
  let current = -1
  let reader: ReturnType<typeof frames> | undefined

  async function* frames(start: number) {
    const proc = spawn(
      "ffmpeg",
      [
        "-nostdin",
        "-v",
        "error",
        "-i",
        file,
        "-an",
        "-vf",
        "fps=" + fps + ":round=up,trim=start_frame=" + start + ",setpts=PTS-STARTPTS",
        "-fps_mode",
        "passthrough",
        "-pix_fmt",
        "rgba",
        "-f",
        "rawvideo",
        "pipe:1",
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    )
    const done = once(proc, "close").catch(error => [error])
    let error = "",
      fill = 0
    proc.stderr.on("data", chunk => {
      error = (error + chunk).slice(-600)
    })
    try {
      for await (const chunk of proc.stdout) {
        let i = 0
        while (i < chunk.length) {
          const n = chunk.copy(bytes, fill, i)
          fill += n
          i += n
          if (fill !== bytes.length) continue
          fill = 0
          yield image
        }
      }
      if ((await done)[0] !== 0 || fill) throw Error(error || "Cannot decode " + file)
    } finally {
      proc.kill()
      await done
    }
  }

  return {
    async read(seconds: number) {
      const t = seconds - at
      if (t < -1e-8 || t >= end - 1e-8) return
      const frame = Math.floor((offset + Math.max(0, t)) * fps + 1e-6)
      if (frame < current || !reader) {
        await reader?.return(undefined)
        reader = frames(frame)
        current = frame - 1
      }
      while (current < frame) {
        if ((await reader.next()).done) return
        current++
        if (current === frame) context.putImageData(image, 0, 0)
      }
      return canvas
    },
    close: () => reader?.return(undefined),
  }
}
