import { film, graphic, smooth } from "lichtkern"

const size = [1280, 720] as const
const intro = graphic({ size, background: "#101010" })
  .circle(80, { x: smooth(-420, 420), color: "#ff522b" })
const title = graphic({ size, background: "#ff522b" })
  .text("Cut", { size: 220, weight: 700, color: "#101010" })

export default film({ size, fps: 24 }).cut(intro).cut(title)
