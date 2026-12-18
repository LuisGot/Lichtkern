import { isDeepStrictEqual as same } from "node:util"
import { factors } from "../shot.js"
import type { SceneData } from "../loader.js"
import type { Solid } from "../solid.js"
import type { ScenePatch } from "../index.js"

type Nodes = SceneData["children"]
const defaults = {
  x: 0,
  y: 0,
  z: 0,
  rx: 0,
  ry: 0,
  rz: 0,
  scale: 1,
  metallic: 0,
  roughness: 0.45,
  color: "#dedbd5",
}

// Refuse a partial update if any change would also alter the graph, lighting,
// animation or texture bindings. A full rebuild is always the safe fallback.
export function changes(a: SceneData, b: SceneData, target: "babylon" | "blender") {
  if (a.cuts || b.cuts || !same(a.settings, b.settings) || !same(a.lights, b.lights)) return
  const patch: ScenePatch & { solids?: Record<string, Solid> } = {
    parts: Object.create(null),
    geometry: Object.create(null),
  }
  function visit(before: Nodes, after: Nodes, prefix = ""): boolean {
    if (before.length !== after.length) return false
    for (let i = 0; i < before.length; i++) {
      const { children, shape, solid, transform, material, ...node } = after[i]
      const {
        children: prev,
        shape: mesh,
        solid: previous,
        transform: pose,
        material: finish,
        ...old
      } = before[i]
      if (!same(node, old)) return false
      const path = prefix + node.name
      if (children || prev) {
        if (!children || !prev || !same(transform, pose) || !visit(prev, children, path + "/")) return false
        continue
      }
      if (!same(solid, previous)) {
        const { camera, background } = b.settings
        if (
          !solid ||
          !previous ||
          target !== "blender" ||
          !camera?.from ||
          !camera.to ||
          background === "studio" ||
          typeof background === "object"
        )
          return false
        ;(patch.solids ??= Object.create(null))[path] = solid
      }
      if (!same(shape, mesh)) {
        if (target !== "babylon" || !shape || !("positions" in shape) || typeof shape.positions !== "string")
          return false
        patch.geometry[path] = shape as ScenePatch["geometry"][string]
      }
      if (same(transform, pose) && same(material, finish)) continue
      const current: Record<string, unknown> = { ...transform, ...factors(material) }
      const original: Record<string, unknown> = { ...pose, ...factors(finish) }
      const edit: Record<string, number | string> = {}
      for (const field of new Set([...Object.keys(current), ...Object.keys(original)])) {
        if (same(current[field], original[field])) continue
        if (!Object.hasOwn(defaults, field)) return false
        if (target === "blender" && material?.ormMap && (field === "metallic" || field === "roughness"))
          return false
        const base =
          field === "color" && material?.transmission ? "#ffffff" : defaults[field as keyof typeof defaults]
        const value = current[field] ?? base
        if (typeof (original[field] ?? base) !== typeof base || typeof value !== typeof base) return false
        if (typeof value === "number") {
          if (!Number.isFinite(Math.fround(value))) return false
          if ((field === "metallic" || field === "roughness") && (value < 0 || value > 1)) return false
          if (field === "scale" && value <= 0) return false
        } else if (typeof value !== "string" || !/^#?(?:[a-f0-9]{3}){1,2}$/i.test(value)) return false
        if (field === "color" && (material?.map || material?.unlit || material?.emission)) return false
        if (["x", "y", "z", "rx", "ry", "rz", "scale"].includes(field) && !b.settings.camera) return false
        edit[field] = value as number | string
      }
      if (Object.keys(edit).length) patch.parts[path] = edit
    }
    return true
  }
  if (visit(a.children, b.children)) return patch
}

export function replaceGeometry(scene: SceneData, geometry: ScenePatch["geometry"]): SceneData {
  function visit(nodes: Nodes, prefix = ""): Nodes {
    return nodes.map(node => {
      const path = prefix + node.name
      if (node.children) return { ...node, children: visit(node.children, path + "/") }
      return Object.hasOwn(geometry, path) ? { ...node, shape: geometry[path] } : node
    })
  }
  return { ...scene, children: visit(scene.children) }
}
