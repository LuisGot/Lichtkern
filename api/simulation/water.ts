import { kernel } from "../kernel.js"
import { Mesh } from "../mesh.js"
import type { Vec2 } from "../motion.js"

type Water = { grid?: Vec2; speed?: number; damping?: number }

/** A reflecting, damped wave tank in the XZ plane, centered at the origin. */
export function ripples([width, depth]: Vec2, { grid = [64, 64], speed = 2, damping = 1.6 }: Water = {}) {
  const [nx, nz] = grid
  if (
    ![width, depth, speed].every(n => Number.isFinite(n) && n > 0) ||
    !(damping >= 0 && Number.isFinite(damping))
  )
    throw Error("Use positive dimensions and speed with non-negative damping")
  if (!grid.every(v => Number.isSafeInteger(v) && v >= 2))
    throw Error("Use at least two divisions on each axis")
  if ((nx + 1) * (nz + 1) > 0xffffffff / 3) throw Error("Grid too large")
  if (!Number.isFinite(speed * Math.hypot(nx / width, nz / depth)))
    throw Error("Wave speed or grid scale out of range")
  const core = kernel()
  const tank = core.water(nx, nz, width, depth, speed, damping)
  const surface = new Mesh().surface(grid, (x, z) => [width * (x - 0.5), 0, depth * (0.5 - z)])
  let live: Float32Array | undefined
  function sample(out: Float32Array = surface.positions.slice()) {
    core.heights(tank, out)
    return out
  }
  return {
    /** Read this frame into a reusable buffer. Use pose() to keep a snapshot. */
    get positions() {
      live = sample(live)
      return live
    },
    /** Raise a crest of the given height. Its surrounding trough displaces the same volume. */
    drop(x: number, z: number, radius: number, height: number) {
      if (![x, z, radius, height].every(Number.isFinite) || !(radius > 0))
        throw Error("Use finite coordinates and a positive radius")
      core.drop(tank, x, z, radius, height)
    },
    height(x: number, z: number) {
      return core.height(tank, x, z)
    },
    step(seconds: number) {
      if (!Number.isFinite(seconds) || seconds < 0) throw Error("Use a non-negative time step")
      core.waves(tank, seconds)
    },
    pose() {
      return { positions: sample(), indices: surface.indices, uv: surface.uv, dynamic: true }
    },
  }
}
