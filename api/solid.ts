import type { Vec2, Vec3 } from "./index.js"
import { caller } from "./source.js"

export function rectangle([w, h]: Vec2): Vec2[] {
  if (!(w > 0 && h > 0)) throw Error("Use positive rectangle dimensions")
  const x = w / 2,
    y = h / 2
  return [
    [-x, -y],
    [x, -y],
    [x, y],
    [-x, y],
  ]
}

// Round the outline before giving it depth. The circular arcs apply equally
// to a flat graphic, an extrusion or an editable cutter, in either winding.
export function rounded(points: readonly Vec2[], radius: number): readonly Vec2[] {
  if (radius === 0) return points
  if (!Number.isFinite(radius) || radius < 0) throw Error("Use a non-negative corner radius")
  if (points.length && points[0].every((v, i) => v === points.at(-1)![i])) points = points.slice(0, -1)
  const n = points.length
  if (n < 3) throw Error("Use at least three distinct corners")
  const edges = points.map(([x, y], i) => {
    const [u, v] = points[(i + 1) % n]
    const length = Math.hypot(u - x, v - y)
    if (!Number.isFinite(length) || !length) throw Error("Use distinct finite corners")
    return { x: (u - x) / length, y: (v - y) / length, length }
  })
  const arcs = edges.map((b, i) => {
    const a = edges[(i + n - 1) % n]
    const angle = Math.atan2(a.x * b.y - a.y * b.x, a.x * b.x + a.y * b.y)
    return { a, angle, offset: radius * Math.tan(Math.abs(angle) / 2) }
  })
  const result: Vec2[] = []
  for (const [i, { a, angle, offset }] of arcs.entries()) {
    const gap = a.length - offset - arcs[(i + n - 1) % n].offset
    const tolerance = a.length * 1e-10
    if (gap < -tolerance) throw Error("The corner radius must fit the adjacent edges")
    const [x, y] = points[i]
    if (!angle) {
      if (gap > tolerance) result.push([x, y])
      continue
    }
    const r = Math.sign(angle) * radius
    const cx = x - offset * a.x - r * a.y,
      cy = y - offset * a.y + r * a.x
    const start = Math.atan2(a.y, a.x) - (Math.sign(angle) * Math.PI) / 2
    const steps = Math.ceil((Math.abs(angle) * 32) / Math.PI)
    for (let j = gap > tolerance ? 0 : 1; j <= steps; j++) {
      const t = start + (angle * j) / steps
      result.push([cx + radius * Math.cos(t), cy + radius * Math.sin(t)])
    }
  }
  return result
}

export type Repeat = {
  /** Total number of copies, including the original. */
  count: number
} & (
  | {
      /** Translation per copy in the part's local axes. */
      offset: Vec3
    }
  | {
      /** Rotation per copy in XYZ degrees around a local point. */
      rotate: Vec3
      /** Center measured from the first copy's origin, in its local axes. */
      pivot: Vec3
    }
)

type Modifiers = {
  array?: Repeat
  /** Turn the shape around its local Y axis, in degrees. */
  twist?: number
  /** Catmull-Clark subdivision levels, from zero to four. */
  subdivision?: number
  /** Wall thickness in the part's units. */
  shell?: number
}

type ToolOptions = Modifiers & {
  name?: string
  x?: number
  y?: number
  z?: number
  rx?: number
  ry?: number
  rz?: number
  bevel?: number
}

type Extrusion = ToolOptions & { depth: number; radius?: number }

type Primitive =
  | { kind: "box"; size: Vec3 }
  | { kind: "polygon"; points: readonly Vec2[]; depth: number; smooth: boolean }
  | { kind: "cylinder"; radius: number; height: number; segments: number }
  | { kind: "sphere"; radius: number; segments: number }
  | { kind: "torus"; radius: number; tube: number; segments: number }

type Operation = "union" | "cut" | "intersect"
type Tool = ToolOptions & { shape: Primitive; operation: Operation; source?: string }

export type SolidOptions = Modifiers & {
  /** Add solids, then subtract cutters, then keep intersections. Tools are local to the part. */
  union?: (tools: Tools) => void
  cut?: (tools: Tools) => void
  intersect?: (tools: Tools) => void
}

export function modified({ union, cut, intersect, array, twist, subdivision, shell }: SolidOptions) {
  return !!(
    union ||
    cut ||
    intersect ||
    array ||
    twist !== undefined ||
    subdivision !== undefined ||
    shell !== undefined
  )
}

export type Solid = Modifiers & { base: Primitive; tools: Tool[]; bevel: number }

/** Volumes used by editable Blender Boolean modifiers. */
export class Tools {
  private operation: Operation
  private list: Tool[]

  constructor(operation: Operation, list: Tool[]) {
    this.operation = operation
    this.list = list
  }

  private add(shape: Primitive, options: ToolOptions) {
    this.list.push({ ...options, shape, operation: this.operation, source: caller() })
    return this
  }

  box(size: Vec3, options: ToolOptions = {}) {
    return this.add({ kind: "box", size }, options)
  }

  /** Extrude a closed XY outline equally in both Z directions. */
  polygon(points: readonly Vec2[], { depth, radius = 0, ...options }: Extrusion) {
    return this.add({ kind: "polygon", points: rounded(points, radius), depth, smooth: radius > 0 }, options)
  }

  rect(size: Vec2, options: Extrusion) {
    return this.polygon(rectangle(size), options)
  }

  cylinder(
    radius: number,
    height: number,
    { segments = 64, ...options }: ToolOptions & { segments?: number } = {}
  ) {
    return this.add({ kind: "cylinder", radius, height, segments }, options)
  }

  sphere(radius: number, { segments = 48, ...options }: ToolOptions & { segments?: number } = {}) {
    return this.add({ kind: "sphere", radius, segments }, options)
  }

  torus(
    radius: number,
    tube: number,
    { segments = 64, ...options }: ToolOptions & { segments?: number } = {}
  ) {
    return this.add({ kind: "torus", radius, tube, segments }, options)
  }
}

export function solid(base: Primitive, bevel: number, options: SolidOptions): Solid {
  const { union, cut, intersect, ...modifiers } = options
  const tools: Tool[] = []
  for (const [operation, build] of [
    ["union", union],
    ["cut", cut],
    ["intersect", intersect],
  ] as const) {
    if (!build) continue
    const start = tools.length
    build(new Tools(operation, tools))
    if (tools.length === start) throw Error("Add at least one tool to " + operation)
  }
  return { base, tools, bevel, ...modifiers }
}
