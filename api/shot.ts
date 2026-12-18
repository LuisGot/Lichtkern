import type { Material, Part, Settings, Group, Transform } from "./index.js"
import type { SceneData } from "./loader.js"

// A recorded take can last longer than the callbacks baked into the player.
// A settings spread keeps the sampling clock, JSON leaves it out.
export const authored = Symbol.for("lichtkern.authored")

export type Changes = Omit<Settings, "fps" | "duration" | "unit"> & {
  parts?: Record<string, Omit<Part, "name">>
}

const pose = { x: 1, y: 1, z: 1, rx: 1, ry: 1, rz: 1, scale: 1, visible: 1, morph: 1 } satisfies Record<
  keyof Transform,
  1
>

// Packed occlusion, roughness and metallic maps use factors, not absolute values.
export function factors(paint?: Material) {
  return paint?.ormMap ? { ...paint, metallic: paint.metallic ?? 1, roughness: paint.roughness ?? 1 } : paint
}

export function properties({ material, ...options }: Omit<Part, "name">) {
  const transform: Record<string, unknown> = {}
  let paint: Record<string, unknown> | undefined
  for (const [key, value] of Object.entries(options)) {
    if (value === undefined) continue
    if (Object.hasOwn(pose, key)) transform[key] = value
    else (paint ??= { ...material })[key] = value
  }
  return { transform, material: paint ?? material }
}

export function selectParts(children: Group["children"], only: string): Group["children"] {
  // Keep parent transforms so an isolated export lines up with its assembly.
  const path = only.split("/")
  function select(nodes: Group["children"], depth = 0): Group["children"] {
    const part = nodes.filter(node => node.name && node.name === path[depth])
    if (part.length !== 1) throw Error((part.length ? "Ambiguous" : "Unknown") + " part " + only)
    if (depth + 1 === path.length) return part
    return [{ ...part[0], children: select(part[0].children ?? [], depth + 1) }]
  }
  return select(children)
}

// Always apply a shot to the base scene, even after a successful previous take.
export function applyShot(base: SceneData, changes?: Changes, only?: string, origin?: string): SceneData {
  if (!changes) return base
  if (base.cuts) throw Error("Use shot on an individual scene")
  const { camera, sun, parts, ...rest } = changes
  const settings = { ...base.settings, ...rest }
  if (camera && !only) settings.camera = { ...settings.camera, ...camera }
  if (sun) settings.sun = { ...settings.sun, ...sun }
  if (!parts) return { ...base, settings }

  const edits = new Map(Object.entries(parts))
  const ancestors = new Set<string>()
  for (const path of edits.keys()) {
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) ancestors.add(path.slice(0, i))
  }
  function visit(nodes: Group["children"], prefix: string, inherited?: Material): Group["children"] {
    return nodes.map(node => {
      const path = prefix + node.name
      const change = edits.get(path)
      if (!change && !inherited && !ancestors.has(path)) return node
      const { transform, material } = properties(change ?? {})
      edits.delete(path)
      const paint = inherited && material ? { ...inherited, ...material } : (inherited ?? material)
      // Spreading a lazy sequence would evaluate every frame just to apply a finish.
      const part: typeof node = node.bounds
        ? (Object.defineProperties({}, Object.getOwnPropertyDescriptors(node)) as typeof node)
        : { ...node }
      if (change) part.transform = { ...node.transform, ...transform }
      if (node.children) part.children = visit(node.children, path + "/", paint)
      else {
        if (paint) part.material = { ...node.material, ...paint }
        if (origin) {
          const fields = [...Object.keys(transform), ...Object.keys(paint ?? {})]
          if (fields.length) {
            // Keep the original creation site and only the overrides still in effect.
            const kept = (node.overrides ?? [])
              .map(o => ({
                source: o.source,
                fields: o.fields.filter(key => !fields.includes(key)),
              }))
              .filter(o => o.fields.length)
            part.overrides = [...kept, { source: origin, fields }]
          }
        }
      }
      return part
    })
  }
  const children = visit(base.children, "")
  for (const path of edits.keys()) {
    if (!only || path.startsWith(only + "/")) throw Error("Unknown part " + path)
  }
  return { ...base, settings, children }
}
