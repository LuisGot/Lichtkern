// The last accepted import owns the cache. Never expose a shared buffer
// to a scene: callers can edit their geometry before passing it on.
export type Sequences = Map<string, unknown[]>
type Digest = (view: Uint8Array) => string
let cache: { previous: Sequences; next: Sequences; reused: number; digest: Digest } | undefined

export function previewSequences(previous: Sequences, digest: Digest) {
  return (cache = { previous, next: new Map<string, unknown[]>(), reused: 0, digest })
}

export function shared<T extends Float32Array | Uint32Array | Float64Array>(a: T) {
  const buf = new SharedArrayBuffer(a.byteLength)
  const copy =
    a instanceof Uint32Array
      ? new Uint32Array(buf)
      : a instanceof Float64Array
        ? new Float64Array(buf)
        : new Float32Array(buf)
  copy.set(a)
  return copy as T
}

export function generated<T, S>(
  input: unknown,
  build: () => T[],
  save: (value: T) => S,
  restore: (value: S) => T
): T[] {
  if (!cache) return build()
  const { digest } = cache
  const key = JSON.stringify(input, (_, v) => {
    if (ArrayBuffer.isView(v)) return digest(new Uint8Array(v.buffer, v.byteOffset, v.byteLength))
    if (typeof v !== "number") return v
    if (!Number.isFinite(v)) return String(v)
    return Object.is(v, -0) ? "-0" : v
  })
  const stored = cache.previous.get(key) as S[] | undefined
  if (stored) {
    cache.reused += stored.length
    cache.next.set(key, stored)
    return stored.map(restore)
  }
  const result = build()
  cache.next.set(key, result.map(save))
  return result
}
