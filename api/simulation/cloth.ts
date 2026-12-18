import { kernel } from "../kernel.js"
import { packed } from "../mesh.js"
import type { Geometry, Vec3 } from "../index.js"

type Fabric = {
  pins?: readonly number[]
  gravity?: Vec3
  floor?: number
  /** Resistance to folding, from 0 to 1. */
  bend?: number
}

/** A cut from any indexed sheet. Coordinates and velocities are in local units. */
export function cloth(
  sheet: Geometry,
  { pins = [], gravity = [0, -9.81, 0], floor = -Infinity, bend = 0.08 }: Fabric = {}
) {
  function finite(v: Vec3) {
    if (v.length !== 3 || !v.every(Number.isFinite)) throw Error("Use a finite three-component vector")
  }
  finite(gravity)
  if (floor !== -Infinity && !Number.isFinite(floor)) throw Error("Use a finite floor height")
  const { indices, uv, positions } = sheet
  if (!packed(positions)) positions.forEach(finite)
  const p = Float64Array.from(packed(positions) ? positions : positions.flat())
  const n = p.length / 3
  if (!Number.isInteger(n) || !p.every(Number.isFinite) || !indices.length || indices.length % 3)
    throw Error("Use a triangle mesh with finite positions")
  if (!(bend >= 0 && bend <= 1)) throw Error("Use a bend resistance from 0 to 1")
  function vertex(i: number) {
    if (!Number.isInteger(i) || i < 0 || i >= n) throw Error("Unknown cloth vertex " + i)
    return i
  }
  if (!(indices instanceof Uint32Array)) indices.forEach(vertex)
  const core = kernel()
  const fabric = core.fabric(
    p,
    indices instanceof Uint32Array ? indices : new Uint32Array(indices),
    bend,
    floor
  )
  if (!fabric) throw Error("Every cloth vertex must belong to a triangle with valid indices")
  function pin(i: number, at?: Vec3) {
    if (at) finite(at)
    core.pin(fabric!, vertex(i), true, at?.[0], at?.[1], at?.[2])
  }
  for (const id of pins) pin(id)
  let live: Float32Array | undefined
  function sample(out: Float32Array = new Float32Array(n * 3)) {
    core.vertices(fabric!, out)
    return out
  }
  return {
    /** Read this frame into a reusable buffer. Use pose() to keep a snapshot. */
    get positions() {
      live = sample(live)
      return live
    },
    pin,
    release(i: number) {
      core.pin(fabric, vertex(i), false)
    },
    kick(i: number, velocity: Vec3) {
      finite(velocity)
      core.kick(fabric, vertex(i), ...velocity)
    },
    step(seconds: number, acceleration: Vec3 = [0, 0, 0]) {
      if (!Number.isFinite(seconds) || seconds < 0) throw Error("Use a non-negative time step")
      finite(acceleration)
      core.cloth(
        fabric,
        seconds,
        gravity[0] + acceleration[0],
        gravity[1] + acceleration[1],
        gravity[2] + acceleration[2]
      )
    },
    pose() {
      return { positions: sample(), indices, uv, dynamic: true }
    },
  }
}
