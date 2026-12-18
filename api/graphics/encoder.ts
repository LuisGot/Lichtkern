import { spawn } from "node:child_process"
import { once } from "node:events"
import { dirname, resolve } from "node:path"
import { pipeline } from "node:stream/promises"
import type { SceneData } from "../loader.js"
import type { Vec2 } from "../index.js"

type Timeline = {
  source: string
  audio: SceneData["audio"]
  size: Vec2
  fps: number
  start: number
  count: number
  over?: string
  png?: boolean
}

// Stream RGBA or Blender PNGs on stdin. Audio and the background plate share the
// output clock even when exporting an interval in the middle of a cut.
export async function encodeFilm(output: string, timeline: Timeline, frames: AsyncIterable<Uint8Array>) {
  const { source, audio, size, fps, start, count, over } = timeline
  const args = [
    "-nostdin",
    "-v",
    "error",
    ...(timeline.png
      ? ["-f", "image2pipe", "-vcodec", "png"]
      : ["-f", "rawvideo", "-pix_fmt", "rgba", "-s", size.join("x")]),
    "-framerate",
    String(fps),
    "-i",
    "pipe:0",
  ]
  const filters: string[] = []
  const begin = start / fps,
    length = count / fps
  const scale = "scale=out_color_matrix=bt709:out_range=tv"
  let inputs = 1
  if (over) {
    args.push("-ss", String(begin), "-i", over)
    filters.push(
      "[1:v]fps=" + fps + ",scale=" + size.join(":") + ",format=yuv420p[base]",
      "[0:v]" + scale + ",format=yuva420p[ink]",
      "[base][ink]overlay=shortest=1:format=yuv420[v]"
    )
    inputs++
  }
  const sounds: string[] = []
  for (const { src, at = 0, duration = Infinity, offset = 0, volume = 1 } of audio) {
    if (!(offset >= 0 && volume >= 0 && duration > 0) || ![at, offset, volume].every(Number.isFinite))
      throw Error("Invalid sound timing or volume for " + src)
    const from = Math.max(at, begin)
    const span = Math.min(begin + length, at + duration) - from
    if (span <= 0) continue
    const delay = Math.round((from - begin) * 48000)
    const name = "[s" + inputs + "]"
    args.push("-ss", String(offset + from - at), "-t", String(span), "-i", resolve(dirname(source), src))
    filters.push(
      "[" +
        inputs +
        ":a]aresample=48000,asetpts=N/SR/TB,volume=" +
        volume +
        ",adelay=" +
        delay +
        "S:all=1" +
        name
    )
    sounds.push(name)
    inputs++
  }
  if (sounds.length) {
    const mix =
      sounds.length === 1 ? sounds[0] : sounds.join("") + "amix=inputs=" + sounds.length + ":normalize=0,"
    const samples = Math.round(length * 48000)
    filters.push(mix + "apad=whole_len=" + samples + ",atrim=end_sample=" + samples + ",asetpts=N/SR/TB[a]")
  }
  if (filters.length) args.push("-filter_complex", filters.join(";"))
  args.push("-map", over ? "[v]" : "0:v")
  if (sounds.length) args.push("-map", "[a]", "-c:a", "aac", "-b:a", "256k")
  const mov = output.endsWith(".mov")
  if (mov) args.push("-c:v", "prores_ks", "-profile:v", "4", "-pix_fmt", "yuva444p10le")
  else
    args.push(
      "-c:v",
      "libx264",
      "-crf",
      over ? "0" : "15",
      "-pix_fmt",
      "yuv420p",
      "-chroma_sample_location",
      over ? "left" : "center",
      // FFmpeg 7 does not forward the chroma location to x264's bitstream.
      "-x264-params",
      over ? "chromaloc=0" : "chromaloc=1",
      "-movflags",
      "+faststart"
    )
  if (!over) args.push("-vf", scale)
  args.push(
    "-color_range",
    "tv",
    "-color_primaries",
    "bt709",
    "-colorspace",
    "bt709",
    "-color_trc",
    "bt709",
    output
  )
  const child = spawn("ffmpeg", args, { stdio: ["pipe", "ignore", "pipe"] })
  const done = once(child, "close").catch(error => [error])
  let diagnostic = ""
  child.stderr.on("data", chunk => {
    diagnostic = (diagnostic + chunk).slice(-1800)
  })
  try {
    await pipeline(frames, child.stdin)
    const [code] = await done
    if (code !== 0) throw code instanceof Error ? code : Error("FFmpeg exited with " + code)
  } catch (error) {
    child.kill()
    await done
    throw Error(diagnostic.trim() || (error as Error).message)
  }
}
