import { Mesh, packed, type Geometry } from "../mesh.js"
import { generated, shared } from "./cache.js"
import type { Vec3 } from "../motion.js"
import { kernel } from "../kernel.js"
import { unpack } from "./field.js"

type Solid =
  Vec3 | number | Geometry | { radius: number; thickness: number } | { surface: Geometry; thickness: number }
export type Fragment = { center: Vec3; volume: number; mesh: Mesh; site: number }

function sphere(radius: number) {
  if (!(radius > 0 && Number.isFinite(radius))) throw Error("Use a positive radius")
  return new Mesh().surface(
    [48, 24],
    (u, v) => {
      const a = u * Math.PI * 2,
        b = v * Math.PI - Math.PI / 2
      return [radius * Math.sin(a) * Math.cos(b), radius * Math.sin(b), radius * Math.cos(a) * Math.cos(b)]
    },
    { wrap: "u" }
  )
}

function vectors(data: Geometry["positions"]) {
  const values = Float64Array.from(packed(data) ? data : data.flat())
  if (values.length % 3 || !values.every(Number.isFinite)) throw Error("Use finite three-component vectors")
  return values
}

/** Voronoi pieces of a convex solid or a thin surface. Each local origin is the center of mass. */
export function fracture(solid: Solid, sites: readonly Vec3[]): Fragment[] {
  // Read mutable mesh getters once. Hash the bytes being cut, including
  // a sheet's normals, which determine its inner surface.
  const snapshot = ({ positions, normals, indices }: Geometry) => ({ positions, normals, indices })
  const shape =
    typeof solid !== "object"
      ? solid
      : "surface" in solid
        ? { surface: snapshot(solid.surface), thickness: solid.thickness }
        : "indices" in solid
          ? snapshot(solid)
          : "radius" in solid
            ? { radius: solid.radius, thickness: solid.thickness }
            : solid
  return generated(
    ["fracture", shape, sites],
    () => split(shape, sites),
    ({ center, volume, site, mesh }) => ({
      center: [...center] as Vec3,
      volume,
      site,
      p: shared(mesh.positions),
      n: shared(mesh.normals!),
      uv: mesh.uv && shared(mesh.uv),
      triangles: shared(mesh.indices),
    }),
    ({ center, volume, site, p, n, uv, triangles }) => {
      const mesh = new Mesh({
        positions: p.slice(),
        normals: n.slice(),
        indices: triangles.slice(),
        uv: uv?.slice(),
      })
      return { center: [...center] as Vec3, volume, site, mesh }
    }
  )
}

function split(solid: Solid, sites: readonly Vec3[]): Fragment[] {
  const hollow = typeof solid === "object" && "radius" in solid
  const sheet = typeof solid === "object" && "surface" in solid
  const ratio = hollow ? 1 - solid.thickness / solid.radius : 0
  if (hollow && !(ratio > 0 && ratio < 1)) throw Error("Use a wall thickness smaller than the radius")
  const thickness = sheet ? solid.thickness : 0
  if (sheet && !(thickness > 0 && Number.isFinite(thickness)))
    throw Error("Use a positive finite wall thickness")
  if (!sites.length || sites.some(s => s.length !== 3 || !s.every(Number.isFinite)))
    throw Error("Use finite fracture sites")

  const source = sheet
    ? solid.surface
    : hollow
      ? sphere(solid.radius)
      : typeof solid === "number"
        ? sphere(solid)
        : solid
  let positions, indices, normals
  if ("indices" in source) {
    positions = vectors(source.positions)
    if (!source.indices.length || source.indices.length % 3 || !source.indices.every(i => i >>> 0 === i))
      throw Error("Use triangle indices for the fracture mesh")
    indices = Uint32Array.from(source.indices)
    normals = source.normals ? vectors(source.normals) : new Float64Array()
  } else {
    if (source.length !== 3 || source.some(n => !(n > 0 && Number.isFinite(n))))
      throw Error("Use positive dimensions")
    positions = new Float64Array(source)
    indices = new Uint32Array()
    normals = new Float64Array()
  }
  const core = kernel()
  const parts = core.fracture(positions, indices, normals, vectors(sites), thickness, ratio)
  const info = new Float64Array(5)
  const result: Fragment[] = []
  for (let part = core.shard(parts, info); part; part = core.shard(parts, info)) {
    const [x, y, z, volume, site] = info
    const uv = sheet ? core.coords(part) : undefined
    const mesh = new Mesh({ ...unpack(part), uv })
    result.push({ mesh, center: [x, y, z], volume, site })
  }
  parts.free?.()
  return result
}
