import { surfaces, unpack } from "./field.js"
import { kernel } from "../kernel.js"

type Point = readonly [x: number, y: number, z: number, radius: number]
type Path = { points: readonly Point[]; blend: number; sign: number }
type Curve = (t: number) => Point
type Stroke = (points: Point | readonly Point[] | Curve, blend?: number) => void

function point(p: Point): Point {
  if (!p || p.length !== 4 || !p.every(Number.isFinite) || !(p[3] > 0))
    throw Error("Use finite [x,y,z,radius] points with a positive radius")
  return [...p]
}

function sample(curve: Curve, spacing: number) {
  const points = [point(curve(0))]
  function append(t: number, a: Point, u: number, b: Point, depth: number) {
    const mid = (t + u) * 0.5,
      p = point(curve(mid))
    if (p.some((v, i) => Math.abs(v - (a[i] + b[i]) * 0.5) > 0.04 * spacing)) {
      if (depth === 12) throw Error("Use a continuous brush curve or pass individual points")
      append(t, a, mid, p, depth + 1)
      append(mid, p, u, b, depth + 1)
    } else points.push(b)
  }
  for (let i = 1; i <= 11; i++) append((i - 1) / 11, points.at(-1)!, i / 11, point(curve(i / 11)), 0)
  return points
}

/** Sweep a brush through [x,y,z,radius] points or a curve (t from 0 to 1). Add and cut in drawing order. */
export function sculpt(spacing: number, draw: (brush: { add: Stroke; cut: Stroke }) => void) {
  if (!(spacing > 0 && Number.isFinite(spacing))) throw Error("Use positive finite spacing")
  const strokes: Path[] = []
  function brush(sign: number): Stroke {
    return (path, blend = 0) => {
      if (!strokes.length && sign < 0) throw Error("Use add before cutting")
      if (!(blend >= 0 && Number.isFinite(blend))) throw Error("Use a nonnegative finite blend")
      const points =
        typeof path === "function"
          ? sample(path, spacing)
          : typeof path[0] === "number"
            ? [point(path as Point)]
            : (path as readonly Point[]).map(point)
      if (!points.length) throw Error("Provide at least one brush point")
      strokes.push({ points, blend, sign })
    }
  }
  draw({ add: brush(1), cut: brush(-1) })
  if (!strokes.length) throw Error("Use add to draw at least one stroke")

  return surfaces([spacing, strokes], () => {
    const paths = new Float64Array(strokes.length * 2)
    const coordinates = new Float64Array(strokes.reduce((n, s) => n + 4 * s.points.length, 0))
    let start = 0
    strokes.forEach(({ points, sign, blend }, i) => {
      paths[i * 2] = sign * points.length
      paths[i * 2 + 1] = blend
      for (const p of points) {
        coordinates.set(p, start)
        start += 4
      }
    })
    return [unpack(kernel().sculpt(spacing, paths, coordinates))]
  })[0]
}
