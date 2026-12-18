import { graphic } from "lichtkern"

const poster = graphic({ size: [800, 1000], background: "#f6f1e4", duration: 4 })
poster.text("Phase", { y: 358, size: 156, weight: 700, color: "#161518" })
poster.circle(246, { y: -102, color: "#ff451d" })

for (let i = 0; i < 36; i++)
  poster.path("M280 0a280 84 0 1 1-560 0a280 84 0 1 1 560 0Z", {
    y: -102,
    rz: t => 5 * i + 55 * Math.sin(i / 12 + t * Math.PI / 2),
    stroke: 3,
    color: "#161518",
  })

export default poster
