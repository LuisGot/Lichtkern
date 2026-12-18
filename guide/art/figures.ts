import { graphic } from "lichtkern"

type Row = [label: string, value: number]

function figure(title: string, unit: string, before: Row, after: Row, scale = 1) {
  return graphic({ size: [1200, 612] }, ctx => {
    ctx.scale(3, 3)
    ctx.fillStyle = "#090909"
    ctx.fillRect(0, 0, 400, 204)
    const font = '"Helvetica Neue", Arial, sans-serif'
    ctx.fillStyle = "#fafafa"
    ctx.font = "500 21px " + font
    ctx.fillText(title, 24, 39)
    ctx.font = "16px " + font
    ctx.fillStyle = "#bdbdbd"
    ctx.fillText(unit, 24, 62)
    ctx.textAlign = "right"
    ctx.font = "500 38px " + font
    ctx.fillStyle = "#fafafa"
    ctx.fillText("−" + Math.round(100 * (1 - after[1] / before[1])) + "%", 376, 53)

    let seed = 865
    function random() {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
      return seed / 4294967296
    }
    function bar([label, value]: Row, y: number, ink: string) {
      ctx.save()
      ctx.fillStyle = ink
      ctx.font = "16px " + font
      ctx.textAlign = "left"
      ctx.fillText(label, 24, y)
      ctx.textAlign = "right"
      ctx.fillText(scale === 1 ? String(value) : (value / scale).toFixed(2), 376, y)

      // Keep a hard end at the measured length. Only the dust spills past it.
      const width = (352 * value) / before[1]
      ctx.translate(24, y + 17)
      ctx.shadowColor = ink
      ctx.shadowBlur = 24
      ctx.fillRect(0, -1.65, width, 3.3)
      ctx.shadowBlur = 0
      const glow = ctx.createRadialGradient(width, 0, 0, width, 0, 21)
      glow.addColorStop(0, "#ffffffaa")
      glow.addColorStop(0.35, "#ffffff26")
      glow.addColorStop(1, "#ffffff00")
      ctx.fillStyle = glow
      ctx.fillRect(width - 21, -21, 42, 42)
      ctx.fillStyle = ink
      for (let i = 0; i < 950; i++) {
        const x = i < 420 ? random() * width : width + (random() - 0.6) * random() * 58
        const dy = (random() + random() - 1) * (i < 420 ? 9 : 17)
        ctx.globalAlpha = random() * (1 - Math.abs(dy) / 19)
        ctx.beginPath()
        ctx.arc(x, dy, 0.22 + random() ** 5 * 0.96, 0, 2 * Math.PI)
        ctx.fill()
      }
      ctx.restore()
    }
    bar(before, 96, "#bdbdbd")
    bar(after, 156, "#fafafa")
  })
}

await figure("Drilled plate", "Lines of code", ["Blender Python", 20], ["Lichtkern", 7]).render(
  "guide/art/plate.png"
)
await figure(
  "Paddle game",
  "Offline HTML · MB",
  ["Default", 3_472_558],
  ["Optimize for size", 1_107_420],
  1e6
).render("guide/art/catch.png")
