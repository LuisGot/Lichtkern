import { kernel } from "./kernel.js"
import type { Vec2, Vec3 } from "./motion.js"

type Packed = readonly number[] | Float32Array
type Attribute<T> = readonly T[] | Packed

export function packed(values: Attribute<Vec2 | Vec3>): values is Packed {
  return values instanceof Float32Array || typeof values[0] === "number"
}

export type Geometry = {
  /** Keep vertex order for live edits, even with --optimize. */
  dynamic?: boolean
  positions: Attribute<Vec3>
  indices: readonly number[] | Uint32Array
  normals?: Attribute<Vec3>
  uv?: Attribute<Vec2>
}
function reserve<T extends Float32Array | Uint32Array>(array: T, size: number): T {
  if (array.length >= size) return array
  const n = Math.max(size, array.length * 2)
  const result = array instanceof Float32Array ? new Float32Array(n) : new Uint32Array(n)
  result.set(array)
  return result as T
}

/** Build an indexed surface a vertex and a triangle or quad at a time. */
export class Mesh implements Geometry {
  #p: Float32Array
  #n?: Float32Array
  #uv?: Float32Array
  #index: Uint32Array
  #count = 0
  #used = 0

  /** Adopt existing typed buffers for further editing. */
  constructor(data?: {
    positions: Float32Array
    normals?: Float32Array
    indices: Uint32Array
    uv?: Float32Array
  }) {
    if (
      data &&
      (data.positions.length % 3 ||
        data.indices.length % 3 ||
        (data.normals && data.normals.length !== data.positions.length) ||
        (data.uv && data.uv.length !== (data.positions.length / 3) * 2))
    )
      throw Error("Use one normal and UV per vertex, and three indices per triangle")
    this.#p = data?.positions.length ? data.positions : new Float32Array(192)
    this.#n = data?.normals
    this.#uv = data?.uv
    this.#index = data?.indices.length ? data.indices : new Uint32Array(384)
    this.#count = (data?.positions.length ?? 0) / 3
    this.#used = data?.indices.length ?? 0
  }

  get positions() {
    return this.#p.subarray(0, this.#count * 3)
  }
  get normals() {
    return this.#n?.subarray(0, this.#count * 3)
  }
  get uv() {
    return this.#uv?.subarray(0, this.#count * 2)
  }
  get indices() {
    return this.#index.subarray(0, this.#used)
  }

  #reserve(count: number) {
    this.#p = reserve(this.#p, count * 3)
    if (this.#n) this.#n = reserve(this.#n, this.#p.length)
    if (this.#uv) this.#uv = reserve(this.#uv, (this.#p.length / 3) * 2)
  }

  /** Return this vertex's zero-based index. Omit normals to compute them from faces. */
  vertex(point: Vec3, normal?: Vec3, uv?: Vec2) {
    const i = this.#count,
      offset = i * 3
    if (!i) {
      if (normal) this.#n = new Float32Array(this.#p.length)
      if (uv) this.#uv = new Float32Array(128)
    }
    if (!!normal !== !!this.#n || !!uv !== !!this.#uv)
      throw Error("Provide the same attributes at every vertex")
    if (offset >= this.#p.length) this.#reserve(i + 1)
    this.#p[offset] = point[0]
    this.#p[offset + 1] = point[1]
    this.#p[offset + 2] = point[2]
    if (normal) {
      this.#n![offset] = normal[0]
      this.#n![offset + 1] = normal[1]
      this.#n![offset + 2] = normal[2]
    }
    if (uv) {
      this.#uv![2 * i] = uv[0]
      this.#uv![2 * i + 1] = uv[1]
    }
    return this.#count++
  }

  face(a: number, b: number, c: number, d?: number) {
    if (a >>> 0 !== a || b >>> 0 !== b || c >>> 0 !== c || (d !== undefined && d >>> 0 !== d))
      throw Error("Use non-negative integer indices")
    this.#index = reserve(this.#index, this.#used + 6)
    this.#index[this.#used++] = a
    this.#index[this.#used++] = b
    this.#index[this.#used++] = c
    if (d !== undefined) {
      this.#index[this.#used++] = a
      this.#index[this.#used++] = c
      this.#index[this.#used++] = d
    }
  }

  /** Sample a smooth surface over the unit square. U crossed with V points out. */
  surface(
    [u, v]: Vec2,
    sample: (u: number, v: number) => Vec3,
    { wrap = "" }: { wrap?: "" | "u" | "v" | "uv" } = {}
  ) {
    const loopX = wrap.includes("u"),
      loopY = wrap.includes("v")
    if (!Number.isInteger(u) || !Number.isInteger(v) || u < (loopX ? 3 : 1) || v < (loopY ? 3 : 1))
      throw Error("Use positive surface divisions, at least three around a loop")
    const row = u + 1
    const width = loopX ? u : row,
      height = loopY ? v : v + 1
    const count = (u + 1) * (v + 1)
    if (!Number.isSafeInteger(count) || count > 16_777_216)
      throw Error("Use at most 16 million surface samples")
    if (this.#count && (!this.#n || !this.#uv)) throw Error("Provide the same attributes at every vertex")
    const samples = new Float64Array(3 * width * height)
    for (let i = 0; i < width * height; i++) {
      const p = sample((i % width) / u, Math.floor(i / width) / v)
      samples[3 * i] = p[0]
      samples[3 * i + 1] = p[1]
      samples[3 * i + 2] = p[2]
    }
    const start = this.#count,
      end = start + count,
      limit = this.#used + 6 * u * v
    this.#reserve(end)
    this.#n ??= new Float32Array(this.#p.length)
    this.#uv ??= new Float32Array((this.#p.length / 3) * 2)
    this.#index = reserve(this.#index, limit)
    this.#used += kernel().patch(
      samples,
      new Uint32Array([u, v, width, height, start]),
      this.#p.subarray(3 * start, 3 * end),
      this.#n.subarray(3 * start, 3 * end),
      this.#uv.subarray(2 * start, 2 * end),
      this.#index.subarray(this.#used, limit)
    )
    this.#count = end
    return this
  }
}

/** A random-access mesh sequence with fixed local bounds for framing and shadows. */
export type MeshSequence = {
  length: number
  bounds: readonly [Vec3, Vec3]
  at(index: number): Geometry
}
