type Part = Record<string, unknown>
type Pixel = { part: Part | null }
export type Result = { visible?: Part[]; parts?: Part[]; pick?: Pixel; picks?: Pixel[]; passes?: Result[] }

const names = new Set([
  "path",
  "source",
  "overrides",
  "unit",
  "local",
  "material",
  "min",
  "max",
  "pixels",
  "area",
  "at",
  "framing",
  "triangles",
  "idRgb",
  "hit",
  "normal",
  "uv",
  "depth",
  "blurDiameterPx",
])

// Limit only the part payload. A background hit, pixel color and sheet coordinates
// must stay distinguishable even when the caller only wants a name.
export function fields(keys: unknown) {
  if (!Array.isArray(keys) || !keys.length || keys.some(k => !names.has(k)))
    throw Error("Choose fields from " + [...names].join(", "))
  const keep = new Set(keys)
  function limit(part?: Part | null) {
    if (part) for (const key of Object.keys(part)) if (!keep.has(key)) delete part[key]
  }
  return function select(view: Result) {
    view.parts?.forEach(limit)
    view.visible?.forEach(limit)
    limit(view.pick?.part)
    view.picks?.forEach(p => limit(p.part))
    view.passes?.forEach(select)
  }
}
