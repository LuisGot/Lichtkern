import { graphic } from "lichtkern"

const { abs, cos, sin, sqrt, exp, max, min, pow } = Math
const size = [2160, 648] as const
const cx = 523,
  cy = 324,
  radius = 205
const scale = 1.6,
  left = cx + radius + 120,
  top = cy - 62 * scale

const banner = graphic({ size }, ctx => {
  // Rewind the sequence on every draw so stills and live previews agree.
  let seed = 865
  function random() {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return seed / 4294967296
  }
  const grid = Float32Array.from({ length: 65536 }, () => random() - 0.5)
  function noise(x: number, y: number) {
    const i = Math.floor(x),
      j = Math.floor(y),
      k = i + j * 256
    const u = x - i,
      v = y - j
    return (
      (grid[k & 65535] * (1 - u) + grid[(k + 1) & 65535] * u) * (1 - v) +
      (grid[(k + 256) & 65535] * (1 - u) + grid[(k + 257) & 65535] * u) * v
    )
  }

  const warp = (u: number, v: number) =>
    0.105 * noise(6 * u, 6 * v) +
    0.032 * noise(19 * u, 19 * v) +
    0.032 * noise(41 * u, 41 * v) +
    0.015 * noise(92 * u, 92 * v) +
    0.009 * noise(173 * u, 173 * v)
  const fault = (x: number, y: number) => 0.6 * x + y + 0.055 * sin(x * 12) + 0.031 * sin(x * 33)

  // Project a fractured hemisphere. The nearest two sites define each seam.
  const sites = Array.from({ length: 73 }, () => {
    const z = random(),
      r = sqrt(1 - z * z),
      a = random() * Math.PI * 2
    return { x: r * cos(a), y: r * sin(a), z, lift: pow(random(), 4) }
  })

  const image = ctx.createImageData(...size)
  const p = image.data
  for (let i = 0; i < p.length; i += 4) {
    const x = (((i / 4) % size[0]) - cx) / radius,
      y = (Math.floor(i / 4 / size[0]) - cy) / radius
    const r = Math.hypot(x, y),
      a = Math.atan2(y, x)
    const dust = random() + random() + random() - 1.5
    let light = 4 + dust * max(0.64, 2.8 - r)
    if (r < 3) {
      const grit = noise(x * 140, y * 140) + 0.5 * noise(x * 60, y * 60)
      const ray = (s: number) => noise(s * cos(a), s * sin(a))
      const drift = abs(fault(x, y))
      const trail = exp(-drift * 4)
      const edge = 1 + 0.018 * grit + 0.018 * ray(13)
      if (r > edge) {
        const beam = max(0, ray(7) + 0.4 * ray(37) + 0.35 * ray(108) + 0.18 * ray(240))
        const d = r - edge
        light +=
          (6 + 245 * beam * beam + 160 * trail * (0.35 + beam * 3.1)) * exp(-d * 3.4) +
          (16 + 150 * beam) * exp(-d * 28) +
          77 * exp(-d * 185)
      } else {
        const z = sqrt(max(0, 1 - r * r))
        const u = x + warp(x, y),
          v = y + warp(y, x + 9)
        let first = -2,
          second = -2,
          lift = 0,
          nextLift = 0
        for (const s of sites) {
          const dot = s.x * u + s.y * v + s.z * z
          if (dot > first) {
            nextLift = lift
            second = first
            first = dot
            lift = s.lift
          } else if (dot > second) {
            second = dot
            nextLift = s.lift
          }
        }
        const heat = max(lift, nextLift) * 0.8
        const slash = abs(fault(u, v) + 0.052 * sin(v * 19) + 0.02 * grit)
        const seam =
          min((first - second) * 4.3 - 0.029 * heat + 0.0015, slash - 0.047 * (1 + sin(11 * x) * 0.6)) +
          grit * 0.008
        const flank = max(0, -x * 0.45 - y * 0.68 + z * 0.32)
        const grain = grit * 7 + dust * 8
        const rim = exp(-z * 8)
        light += max(0, (4 + grain * 1.1 + 16 * lift) * flank + rim * (25 + grain * 3))
        if (seam < 0) light += (29 + 474 * pow(random(), 2.45)) * (0.4 + heat * 1.6 + trail * 0.8)
        else
          light +=
            (25 + 130 * heat + grain * 7 + 135 * trail) * exp(-seam * 300) +
            (1 + 14 * heat + grain * 0.65) * exp(-seam * 22)
      }
    }
    p[i] = p[i + 1] = p[i + 2] = light
    p[i + 3] = 255
  }
  ctx.putImageData(image, 0, 0)

  // Dust is densest near the rim and escapes along the main fracture.
  ctx.globalCompositeOperation = "lighter"
  ctx.fillStyle = "#ffffff"
  for (let i = 0; i < 32000; i++) {
    const a = random() * Math.PI * 2,
      d = pow(random(), 2.3) * random() * (1.2 + pow(cos(a + 0.6), 4))
    const r = radius * (0.997 + d),
      x = cx + cos(a) * r,
      y = cy + sin(a) * r
    const spot = pow(random(), 5) * (random() < 0.01 ? 5 : 1.55)
    ctx.globalAlpha = min(
      1,
      (0.16 + 0.76 * random()) *
        exp(-d * 1.9) *
        (0.15 + 0.95 * pow(cos(a + 0.58), 4) + 0.43 * pow(sin(a + 0.4), 4))
    )
    ctx.beginPath()
    ctx.arc(x, y, 0.23 + spot, 0, Math.PI * 2)
    ctx.fill()
  }
  // Scatter highlights over progressively wider radii before adding the wordmark.
  for (const [blur, gain] of [
    [3, 0.48],
    [12, 0.45],
    [38, 0.28],
    [95, 0.14],
  ]) {
    ctx.globalAlpha = gain
    ctx.filter = "blur(" + blur + "px)"
    ctx.drawImage(ctx.canvas, 0, 0)
  }
  // Light above the i, drawn after the wide bloom to keep its point sharp.
  ctx.filter = "none"
  ctx.globalAlpha = 1
  ctx.translate(left + 86 * scale, top + 10 * scale)
  const glow = ctx.createRadialGradient(0, 0, 2, 0, 0, 74)
  glow.addColorStop(0, "#ffffff")
  glow.addColorStop(0.23, "#ffffff5e")
  glow.addColorStop(0.5, "#ffffff19")
  glow.addColorStop(1, "#ffffff00")
  ctx.fillStyle = glow
  ctx.fillRect(-75, -75, 150, 150)
  ctx.fillStyle = "#fff"
  for (let i = 0; i < 420; i++) {
    const a = random() * Math.PI * 2,
      r = 12 + pow(random(), 2.75) * 78
    ctx.globalAlpha = (1 - r / 100) * random()
    ctx.beginPath()
    ctx.arc(cos(a) * r, sin(a) * r, 0.35 + random() * 1.25, 0, Math.PI * 2)
    ctx.fill()
  }
})

// One outline per letter, with the same angled cut at the ends of the strokes.
const type = banner.group("Lichtkern", { x: left - size[0] / 2, y: size[1] / 2 - top, scale })
type.path("M0 7L17 0V82Q17 94 29 94H71L64 110H28Q0 110 0 82Z")
type.path(
  "M78 43L94 36V110H78Z M86 -17C88 4 89 8 109 10C89 12 88 15 86 37C84 15 83 12 63 10C83 8 84 4 86 -17Z"
)
type.path("M181 54L166 61A23 23 0 1 0 166 83L181 90A40 40 0 1 1 181 54Z")
type.path("M193 7L209 0V44Q218 32 235 32Q264 32 264 64V110H248V66Q248 47 231 47Q209 47 209 70V110H193Z")
type.path(
  "M282 15L298 8V34H330L323 49H298V80Q298 95 313 95H332L325 110H310Q282 110 282 82V49H269L276 34H282Z"
)
type.path("M341 7L357 0V110H341Z M360 70L391 34H412L380 70L414 110H393Z")
type.path(
  "M495 77H433Q436 97 457 97Q470 97 478 86L492 93Q480 112 457 112C402 112 402 32 456 32Q497 32 495 77Z M434 64H478Q474 46 456 46Q438 46 434 64Z"
)
type.path("M506 34H522V46Q531 30 558 33L551 49Q522 47 522 74V110H506Z")
type.path("M564 34H580V44Q589 32 606 32Q635 32 635 64V110H619V66Q619 47 602 47Q580 47 580 70V110H564Z")
export default banner
