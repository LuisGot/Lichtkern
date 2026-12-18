import { execFileSync } from "node:child_process"

export function probe(file: string) {
  const meta = JSON.parse(
    execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height,duration,avg_frame_rate:stream_side_data=rotation:format=duration",
        "-of",
        "json",
        file,
      ],
      { encoding: "utf8" }
    )
  )
  const stream = meta.streams[0]
  if (!stream) throw Error("No video track in " + file)
  let width: number = stream.width,
    height: number = stream.height
  if (stream.side_data_list?.some((v: { rotation?: number }) => v.rotation && v.rotation % 180))
    [width, height] = [height, width]
  const [num, den] = stream.avg_frame_rate.split("/").map(Number)
  return { width, height, fps: num / den, duration: Number(stream.duration ?? meta.format.duration) }
}
