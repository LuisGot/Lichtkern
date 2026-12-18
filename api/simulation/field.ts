import { generated, shared } from "./cache.js"
import { Mesh } from "../mesh.js"
import type { Vec3 } from "../motion.js"
import { kernel } from "../kernel.js"
import type { Surface as NativeSurface } from "../../dist/wasm/core.js"

export type Surface = { positions: Float32Array; normals: Float32Array; indices: Uint32Array }

export function surfaces(input: unknown, build: () => Surface[]): Surface[] {
  return generated(
    input,
    build,
    f => ({ positions: shared(f.positions), normals: shared(f.normals), indices: shared(f.indices) }),
    f => ({ positions: f.positions.slice(), normals: f.normals.slice(), indices: f.indices.slice() })
  )
}

type Bounds = readonly [Vec3, Vec3]

export function unpack(mesh: NativeSurface): Surface {
  const core = kernel()
  const positions = core.points(mesh),
    normals = core.normals(mesh),
    indices = core.triangles(mesh)
  mesh.free?.()
  return { positions, normals, indices }
}

/** Mesh the zero set of a scalar field. Negative values are inside. */
export function isosurface(
  bounds: Bounds,
  spacing: number,
  field: (x: number, y: number, z: number) => number
) {
  if (!(spacing > 0 && Number.isFinite(spacing))) throw Error("Use positive finite spacing")
  const [min, max] = bounds
  const size = min.map((v, i) => 1 + Math.ceil((max[i] - v) / spacing))
  const step = min.map((v, i) => (max[i] - v) / (size[i] - 1))
  const [nx, ny, nz] = size
  const count = nx * ny * nz
  if (!Number.isSafeInteger(count) || size.some(v => v < 2) || count > 16_777_216)
    throw Error("Use increasing bounds and at most 16 million field samples")
  const values = new Float32Array(count)
  const point = (k: number, j: number) => (j === size[k] - 1 ? max[k] : min[k] + j * step[k])
  let i = 0
  for (let z = 0; z < nz; z++)
    for (let y = 0; y < ny; y++)
      for (let x = 0; x < nx; x++) {
        values[i] = field(point(0, x), point(1, y), point(2, z))
        if (!Number.isFinite(values[i++])) throw Error("Use finite field values")
      }
  return new Mesh(
    unpack(kernel().contour(new Float64Array(min), new Float64Array(step), new Uint32Array(size), values))
  )
}
