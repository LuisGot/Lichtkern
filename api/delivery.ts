import { snapshots } from "./textures.js"
import { bake } from "./bridge.js"
import { kernel } from "./kernel.js"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { bundle } from "./bundle.js"
import { encode, guard, inputs, type SceneData } from "./loader.js"
import type { ExportResult } from "./index.js"
import type { Override } from "./source.js"

const goals = ["auto", "size", "realtime", "export"] as const

function quantity(value: unknown, units: Record<string, number>, hint: string) {
  if (value === undefined) return
  const match = typeof value === "string" && value.trim().match(/^(\d+(?:\.\d+)?|\.\d+)\s*([a-z]+)$/i)
  const amount = match ? Number(match[1]) * units[match[2]] : NaN
  if (!Number.isFinite(amount) || (amount === 0 && match && /[1-9]/.test(match[1]))) throw Error(hint)
  return amount
}

type Options = {
  optimize?: string
  fidelity?: string
  maxDeviation?: string
  maxSize?: string
  renderer?: string
}
export function settings(options: Options) {
  const { optimize = "auto", fidelity = "exact" } = options
  const goal = goals.find(g => g === optimize)
  if (!goal) throw Error("Use --optimize auto, size, realtime or export")
  if (fidelity !== "exact" && fidelity !== "perceptual") throw Error("Use --fidelity exact or perceptual")
  const maxDeviation = quantity(
    options.maxDeviation,
    { mm: 0.001, cm: 0.01, m: 1 },
    "Use maxDeviation with mm, cm or m"
  )
  const maxSize = quantity(
    options.maxSize,
    { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, KiB: 1024, MiB: 1048576 },
    "Use maxSize with B, KB, MB, GB, KiB or MiB"
  )
  if (maxSize !== undefined && (!Number.isSafeInteger(maxSize) || maxSize < 1))
    throw Error("maxSize must be a positive whole number of bytes")
  const selected = goal === "auto" && maxSize !== undefined ? "size" : goal
  return { optimize: { goal: selected, fidelity, maxDeviation } as const, maxSize }
}

export function glbWarnings(scene: SceneData, fromBlender = false) {
  const { sun, camera, bloom, shutter, reflection, fog, background, exposure } = scene.settings
  const notes: string[] = []
  if (sun?.angle && sun.intensity !== 0)
    notes.push("The sun exports as a directional light without its angular size.")
  if (scene.lights.some(l => l.radius || l.shadow))
    notes.push("Local lights export without shadows or soft radii.")
  if (scene.lights.some(l => l.area))
    notes.push(fromBlender ? "GLB has no standard area lights." : "GLB represents area lights as spots.")
  if (scene.audio.length) notes.push("Audio is omitted from GLB.")
  if (camera?.aperture)
    notes.push(
      fromBlender ? "GLB omits lens aperture." : "Depth of field needs support for Lichtkern camera extras."
    )
  if (fog || reflection) notes.push("Fog and planar mirrors are render effects only.")
  if (bloom) notes.push("GLB omits bloom.")
  if (shutter) notes.push("GLB omits shutter motion blur.")
  if (exposure) notes.push("Set exposure in the viewer.")
  if (typeof background === "object" || background === "sky" || background === "studio")
    notes.push("The environment stays in the renderer.")
  return notes
}

function writer(scene: SceneData, base: string, frame?: number, stage?: "babylon" | "blender") {
  if (scene.cuts) throw Error("Export an individual scene")
  if (frame !== undefined && (!Number.isSafeInteger(frame) || frame < 0))
    throw Error("Use a non-negative frame index")
  const data = encode({ scene, frame: frame ?? 0, freeze: frame !== undefined, stage }, dirname(base))
  return (output: string, options?: ReturnType<typeof settings>) => {
    const extra = JSON.stringify({ output, ...options })
    return kernel().compile("export", data.slice(0, -1) + "," + extra.slice(1))
  }
}

// A renderer needs a real lens and key light even when the author relies on defaults.
export function stage(scene: SceneData, base: string, options: Options, frame?: number) {
  if (scene.cuts || (scene.settings.flat && options.renderer !== "babylon"))
    throw Error("Choose an individual 3D model for this renderer")
  const policy = settings(options)
  const write = writer(scene, base, frame, options.renderer === "babylon" ? "babylon" : "blender")
  const { unit = "m", background, ambient = 1, exposure = 0, sun, bloom, shutter } = scene.settings
  const meters = { m: 1, cm: 0.01, mm: 0.001 }
  const parts: Record<
    string,
    {
      source?: string
      overrides?: Override[]
      dynamic?: boolean
      unit?: string
      conversion?: number
      castShadow?: boolean
      rotation?: number[] | null
    }
  > = Object.create(null)
  function visit(nodes: SceneData["children"], prefix = "", local = unit) {
    for (const n of nodes) {
      const path = prefix + n.name
      const { rx = 0, ry = 0, rz = 0 } = n.transform
      const rotation = [rx, ry, rz]
      parts[path] = {
        source: n.source && basename(n.source),
        overrides: n.overrides?.map(({ source, fields }) => ({ source: basename(source), fields })),
        unit: local !== unit ? local : undefined,
        conversion: n.unit && n.unit !== local ? meters[n.unit] / meters[local] : undefined,
        castShadow: n.material?.castShadow,
        rotation: rotation.every(x => typeof x === "number") ? (rx || ry || rz ? rotation : undefined) : null,
        dynamic: (n.shape && "dynamic" in n.shape && n.shape.dynamic === true) || undefined,
      }
      if (n.children) visit(n.children, path + "/", n.unit ?? local)
    }
  }
  visit(scene.children)
  const info = {
    parts,
    flat: scene.settings.flat,
    unit: scene.settings.flat ? "px" : unit,
    meters: meters[unit],
    background:
      typeof background === "object" ? background.studio : background === "studio" ? "#2e3942" : background,
    studio: typeof background === "object" ? { y: background.y } : background === "studio" ? {} : undefined,
    ambient,
    exposure,
    contrast: scene.settings.contrast,
    angle: sun?.angle,
    lights: scene.lights.map(l => ({ radius: l.radius, area: l.area, shadow: !!l.shadow })),
    bloom,
    shutter,
    reflection: scene.settings.reflection,
    fog: scene.settings.fog,
  }
  return {
    info,
    write(path: string) {
      const result: ExportResult = JSON.parse(write(path, { ...policy, maxSize: undefined }))
      if (options.renderer === "babylon") {
        if (info.lights.some(l => l.area)) result.warnings.push("Babylon represents area lights as spots.")
        if (sun?.angle || info.lights.some(l => l.radius && l.shadow))
          result.warnings.push("Babylon approximates penumbra width with filtered shadow maps.")
        if (scene.settings.camera?.aperture) result.warnings.push("Babylon does not apply the lens aperture.")
        if (background === "sky") result.warnings.push("The browser uses a solid sky color.")
        if (shutter) result.warnings.push("The browser does not apply shutter motion blur.")
      } else if (info.reflection && (info.reflection.strength ?? 1) > 0) {
        result.warnings.push("In Blender surface materials control reflection strength.")
      }
      if (scene.audio.length) result.warnings.push("This renderer produces silent output.")
      return result
    },
  }
}

export async function deliver(
  scene: SceneData,
  path: string,
  options: Options & { frame?: number } = {},
  base = resolve("scene.ts"),
  player?: Omit<import("./bundle.js").Player, "babylon">
): Promise<ExportResult> {
  const output = resolve(path)
  if (!/\.(glb|blend|html)$/.test(output)) throw Error("Export to .glb, .blend or .html")
  for (const key of Object.keys(options))
    if (!["frame", "optimize", "fidelity", "maxSize", "maxDeviation", "renderer"].includes(key))
      throw Error("Unknown export option " + key)
  const policy = settings(options)
  guard(inputs(scene, base), output)
  if (output.endsWith(".blend") && options.renderer === undefined) {
    const { openBlender } = await import("./blender.js")
    const session = await openBlender(
      scene,
      {
        frame: options.frame,
        optimize: policy.optimize.goal,
        fidelity: policy.optimize.fidelity,
        maxDeviation: options.maxDeviation,
      },
      base,
      { maxSize: policy.maxSize }
    )
    try {
      return { ...session.info, ...(await session.save(output)) }
    } finally {
      await session.close()
    }
  }
  const textures = await snapshots(scene, base, options.frame)
  scene = (await bake(textures.scene)).scene
  if (options.renderer && (options.renderer !== "babylon" || !output.endsWith(".html")))
    throw Error("Use renderer babylon with an HTML output")
  if (output.endsWith(".html")) {
    const model = stage(scene, base, { ...options, renderer: "babylon" }, options.frame)
    const result = await bundle(
      output,
      model.write,
      { frame: 0, ...player, babylon: model.info },
      policy.maxSize,
      policy.optimize.goal
    )
    if (textures.animated) result.warnings.push("Scene textures are captured at their first frame.")
    return result
  }
  const write = writer(scene, base, options.frame)
  const result: ExportResult = JSON.parse(write(output, policy))
  result.warnings.push(...glbWarnings(scene))
  if (textures.animated) result.warnings.push("Scene textures are captured at their first frame.")
  return result
}

export function compare(scene: SceneData, base: string, frame: number | undefined, options: Options) {
  const { maxSize } = settings(options)
  const write = writer(scene, base, frame)
  const folder = mkdtempSync(join(tmpdir(), "lichtkern-"))
  try {
    const output = join(folder, "trial.glb")
    const profiles = [undefined, ...goals].map(goal =>
      goal ? { ...settings({ ...options, optimize: goal }), maxSize: undefined } : undefined
    )
    const runs = profiles.length
    const times = profiles.map((): number[] => [])
    const results: ExportResult[] = []
    write(output) // Discard cold executable startup.
    for (let round = 0; round < runs; round++) {
      for (let i = 0; i < profiles.length; i++) {
        const index = (round + i) % profiles.length
        const start = performance.now()
        const result = write(output, profiles[index])
        times[index].push(performance.now() - start)
        if (!round) results[index] = JSON.parse(result)
      }
    }
    const original = results[1].optimization.trianglesBefore
    const variants = results.map(({ bytes, optimization, warnings }, index) => {
      const ms = times[index].sort((a, b) => a - b)[Math.floor(runs / 2)]
      const stats = optimization ?? {
        goal: "reference",
        fidelity: "exact",
        trianglesBefore: original,
        triangles: original,
        simplified: 0,
        estimatedMeshes: 0,
        boundMeters: 0,
      }
      const goal = index === 0 ? "reference" : goals[index - 1]
      return {
        ...stats,
        goal,
        effectiveGoal: stats.goal,
        bytes,
        fits: maxSize === undefined || bytes <= maxSize,
        ms,
        warnings: [...warnings, ...glbWarnings(scene)],
      }
    })
    const eligible = variants.filter(v => v.fits && v.goal !== "reference")
    const best = (field: "ms" | "bytes") =>
      eligible.toSorted((a, b) => a[field] - b[field])[0]?.effectiveGoal ?? null
    return { variants, runs, maxSize, smallest: best("bytes"), fastest: best("ms") }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}
