import { kernel } from "../kernel.js"
import type { Group, Material, MeshSequence, Vec3 } from "../index.js"
import { generated, shared } from "./cache.js"
import { surfaces, unpack, type Surface } from "./field.js"
import { Mesh } from "../mesh.js"
import type { World } from "../play.js"

export type Particle = {
  x: number
  y: number
  z: number
  vx: number
  vy: number
  vz: number
  radius: number
  life: number
}

export type ParticleOptions = {
  radius?: number
  gravity?: Vec3
  floor?: number
  bounce?: number
  bounds?: readonly [Vec3, Vec3]
  /** One point makes a spherical obstacle. Multiple points make a tube with rounded ends. */
  colliders?: readonly { points: readonly Vec3[]; radius: number; bounce?: number }[]
  /** Project density, viscosity and cohesion over a two-diameter neighbourhood. */
  fluid?: boolean
}

type Frames = { fps?: number; spacing?: number; volume?: number }

function skin(points: Float64Array, spacing: number, volume?: number) {
  if (!(spacing > 0 && Number.isFinite(spacing))) throw Error("Use positive finite spacing")
  if (volume !== undefined && !(volume > 0 && Number.isFinite(volume)))
    throw Error("Use a positive finite volume")
  return unpack(kernel().skin(points, spacing, volume))
}

/** A fixed-size pool. New emissions replace the oldest slot when full. */
export function particles(count: number, options: ParticleOptions = {}) {
  const { gravity = [0, -9.81, 0], floor = -Infinity, radius = 0.025, bounce = 0.24, bounds, fluid } = options
  if (!Number.isSafeInteger(count) || count <= 0 || !(radius > 0) || !Number.isFinite(radius))
    throw Error("Use a positive particle count and radius")
  if (bounds?.[0].some((x, i) => bounds[1][i] - x < 2 * radius))
    throw Error("Particles do not fit in the bounds")
  if (!(bounce >= 0 && bounce <= 1)) throw Error("Use a bounce from 0 to 1")
  const [lo, hi] = bounds ?? [
    [-Infinity, -Infinity, -Infinity],
    [Infinity, Infinity, Infinity],
  ]
  const bodies: Particle[] = Array.from({ length: count }, () => ({
    x: 0,
    y: 0,
    z: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    radius,
    life: 0,
  }))
  let next = 0,
    left = 0
  const core = kernel()
  const solver = core.pool(
    count,
    !!fluid,
    new Float64Array([lo[0], Math.max(floor, lo[1]), lo[2]]),
    new Float64Array(hi),
    bounce
  )
  const colliders = options.colliders?.map(({ points, radius, bounce: response = bounce }) => {
    const path = new Float64Array(points.flat())
    core.barrier(solver, path, radius, response)
    return [path, radius, response]
  })
  const packed = new Float64Array(count * 8)

  // Keep the objects returned by emit() live across a batched simulation step.
  function pack() {
    for (let i = 0; i < count; i++) {
      const p = bodies[i],
        j = i * 8
      packed[j] = p.x
      packed[j + 1] = p.y
      packed[j + 2] = p.z
      packed[j + 3] = p.vx
      packed[j + 4] = p.vy
      packed[j + 5] = p.vz
      packed[j + 6] = p.radius
      packed[j + 7] = p.life
    }
    return packed
  }
  function update() {
    for (let i = 0; i < count; i++) {
      const p = bodies[i],
        j = i * 8
      p.x = packed[j]
      p.y = packed[j + 1]
      p.z = packed[j + 2]
      p.vx = packed[j + 3]
      p.vy = packed[j + 4]
      p.vz = packed[j + 5]
      p.life = packed[j + 7]
    }
  }

  function sample<T>(length: number, fps: number, read: (drops: Float64Array) => T) {
    if (!Number.isSafeInteger(length) || length <= 0 || !(fps > 0 && Number.isFinite(fps)))
      throw Error("Use a positive number of frames and positive fps")
    // The Rust solver only retains scratch space. Advance the packed copy
    // without changing the editable bodies or the interactive clock.
    pack()
    let carry = left
    return Array.from({ length }, (_, i) => {
      if (i) carry = core.advance(solver, packed, carry + 1 / fps, gravity[0], gravity[1], gravity[2])
      return read(core.drops(packed))
    })
  }
  const motion = () => [left, gravity, floor, radius, bounce, bounds, fluid, colliders, bodies]

  return {
    bodies,
    /** Mesh live drops. Optional enclosed volume in cubic scene units, within 0.5%. */
    skin(spacing = radius * 0.6, volume?: number) {
      return new Mesh(skin(core.drops(pack()), spacing, volume))
    },
    /** Materialize every mesh for direct vertex editing. */
    frames(length: number, { fps = 120, spacing = radius * 0.6, volume }: Frames = {}): Surface[] {
      return surfaces([length, fps, spacing, volume, ...motion()], () =>
        sample(length, fps, row => skin(row, spacing, volume))
      )
    },
    /** Capture the trajectory once. Mesh only the poses requested by scene.sequence(). */
    flow(length: number, { fps = 120, spacing = radius * 0.6, volume }: Frames = {}): MeshSequence {
      if (!(spacing > 0 && Number.isFinite(spacing))) throw Error("Use positive finite spacing")
      const states = generated(
        ["flow", length, fps, ...motion()],
        () => sample(length, fps, row => row),
        shared,
        values => values
      )
      const box = new Float64Array([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity])
      for (const row of states) core.include(row, spacing, box)
      return {
        length,
        bounds: [
          [box[0], box[1], box[2]],
          [box[3], box[4], box[5]],
        ],
        at(i) {
          if (!Number.isSafeInteger(i) || i < 0 || i >= length) throw Error("Pose index outside the flow")
          const row = states[i]
          return surfaces(["flow-skin", spacing, volume, row], () => [skin(row, spacing, volume)])[0]
        },
      }
    },
    emit([x, y, z]: Vec3, [vx, vy, vz]: Vec3 = [0, 0, 0], life = Infinity, size = radius) {
      if (!(life > 0 && size > 0 && Number.isFinite(size))) throw Error("Use a positive lifetime and radius")
      const particle = bodies[next]
      next = (next + 1) % count
      return Object.assign(particle, { x, y, z, vx, vy, vz, life, radius: size })
    },
    /** Override gravity in local units per second squared for just this step. */
    step(seconds: number, [gx, gy, gz]: Vec3 = gravity) {
      if (!Number.isFinite(seconds) || seconds < 0) throw Error("Use a non-negative time step")
      left = core.advance(solver, pack(), left + seconds, gx, gy, gz)
      update()
    },
    mount(group: Group, name: string, material: Material, segments = 8) {
      const pool = group.group(name)
      for (let i = 0; i < count; i++) pool.sphere(1, { name: String(i), segments, scale: 1e-6, material })
      return pool
    },
    draw(set: World["set"], path: string) {
      for (let i = 0; i < count; i++) {
        const { x, y, z, life, radius } = bodies[i]
        set(path + "/" + i, { x, y, z, scale: life ? Math.max(1e-6, radius * Math.min(1, life * 16)) : 1e-6 })
      }
    },
  }
}
