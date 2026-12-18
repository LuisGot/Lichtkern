import { applyShot, properties, selectParts, type Changes } from "./shot.js"
import { caller, type Override } from "./source.js"
import { modified, rectangle, rounded, solid, type Solid, type SolidOptions } from "./solid.js"
import { Mesh, type Geometry, type MeshSequence } from "./mesh.js"
import {
  keys,
  type Camera,
  type Transform,
  type Position,
  type Vec2,
  type Vec3,
  type Value,
} from "./motion.js"
import type {
  BlenderSession,
  BuildOptions,
  ExportOptions,
  ExportResult,
  RenderOptions,
  RenderResult,
} from "./output.js"
import type { Bitmap, Painting } from "./texture.js"

type Timing = { at?: number; offset?: number; duration?: number }
export type Video = Timing & { src: string }
type Still = { scene: Scene; frame: number }
export type Texture = string | Bitmap | Painting | Video | Scene | Still | { png: string }
export type Material = {
  /** Weight of the transparent finish over a lit surface, 0 to 1. */
  coat?: number
  /** Roughness of the clear layer, independent of the base. Defaults to 0.1. */
  coatRoughness?: number
  /** Fraction of light passing through this dielectric. */
  transmission?: number
  /** Index of refraction. Defaults to 1.5. */
  ior?: number
  /** Distance through the material in local units. Zero is a thin sheet. */
  thickness?: number
  /** A PNG, JPEG, video or live scene sampled at the surface UVs. */
  map?: Texture
  /** Tangent-space normal texture. Linear RGB, positive green goes along the bitangent. */
  normalMap?: string | Bitmap
  /** Linear RGB with occlusion, roughness and metallic. Roughness and metallic default to 1 as multipliers. */
  ormMap?: string | Bitmap
  /** An sRGB color in #RGB or #RRGGBB notation. */
  color?: string
  metallic?: Value
  roughness?: Value
  emission?: Value
  unlit?: boolean
  /** Defaults to false for translucent surfaces. */
  castShadow?: boolean
  /** Opacity from 0 to 1, applied to each visible surface. */
  opacity?: Value
}

export function metal(color = "#bbc2ca", roughness: Value = 0.28): Material {
  return { color, metallic: 1, roughness }
}

/** Clear by default. Omit thickness to use the shortest side of the mesh bounds. */
export function glass(
  color = "#ffffff",
  options: Pick<Material, "ior" | "thickness" | "roughness" | "transmission"> = {}
): Material {
  return { color, transmission: 1, roughness: 0.065, ...options }
}

/** Inline finish properties take precedence over a shared material. */
export type Part = Transform & Material & { name?: string; material?: Material }
function rims(bevel: number | Vec2): Vec2 {
  return typeof bevel === "number" ? [bevel, bevel] : bevel
}
type Round = Part & { segments?: number }

export type TextOptions = Part & {
  /** An em size, or exact [width, height] of the visible outlines. */
  size?: number | Vec2
  depth?: number
  /** File, family, or alternatives in preference order. */
  font?: string | readonly string[]
  weight?: number
  tracking?: number
}

export type Settings = {
  size?: Vec2
  camera?: Camera
  /** Hex color, "transparent", "sky" or a seamless "studio" for product shots. */
  background?: string | { studio: string; y?: number }
  sun?: {
    direction?: Vec3
    color?: string
    intensity?: number
    /** Angular diameter in degrees. Larger sources make distant shadows softer. */
    angle?: number
  }
  reflection?: {
    /** Reflect the scene on a horizontal plane at this height in Babylon and EEVEE. */
    y: number
    /** Zero disables the mirror. Positive values set Babylon mirror intensity. */
    strength?: number
  }
  fog?: { density: number; color?: string }
  ambient?: number
  exposure?: number
  /** A lower or higher contrast look on the rendered image, leaving materials unchanged. */
  contrast?: "low" | "high"
  bloom?: number
  unit?: "m" | "cm" | "mm"
  fps?: number
  /** Fraction of a frame exposed, centered on its timestamp. */
  shutter?: number
  duration?: number
}

type Node = {
  bounds?: MeshSequence["bounds"]
  name: string
  source?: string
  transform: Transform
  shape?: object
  material?: Material
  solid?: Solid
  blend?: "screen" | "multiply"
  overrides?: Override[]
  children?: Node[]
  unit?: Settings["unit"]
}

export class Group {
  #host?: Scene
  #path?: string
  get #scene(): Scene | undefined {
    return this instanceof Scene ? this : this.#host
  }
  readonly children: Node[] = []

  group(name: string, transform: Transform = {}): Group {
    const group = new Group()
    group.#host = this.#scene
    group.#path = this.#path ? this.#path + "/" + name : name
    this.children.push({ name, transform, children: group.children, source: caller() })
    return group
  }

  /** A discrete sequence of meshes. Each pose can have different topology. */
  sequence(
    frames: readonly Geometry[] | MeshSequence,
    {
      fps = this.#scene?.settings.fps ?? 60,
      name = "Sequence" + (this.children.length + 1),
      ...part
    }: Part & { fps?: number } = {}
  ) {
    if (!Number.isSafeInteger(frames.length) || frames.length < 1 || !Number.isFinite(fps) || fps <= 0)
      throw Error("Supply meshes and a positive frame rate")
    const { transform, material } = properties(part)
    const group = this.group(name, transform)
    for (let i = 0; i < frames.length; i++) {
      const times: [number, number][] = i
        ? [
            [0, 0],
            [i / fps, 1],
          ]
        : [[0, 1]]
      if (i + 1 < frames.length) times.push([(i + 1) / fps, 0])
      const options = { material, visible: times.length === 1 || keys(times, "step") }
      if ("bounds" in frames) {
        let shape: object | undefined
        group.children.push({
          name: String(i),
          source: caller(),
          bounds: frames.bounds,
          ...properties(options),
          get shape() {
            if (!shape) {
              const { positions, indices, normals, uv, dynamic } = frames.at(i)
              shape = { kind: "mesh", positions, indices, normals, uv, dynamic: dynamic || undefined }
            }
            return shape
          },
        })
      } else group.mesh(frames[i], { name: String(i), ...options })
    }
    return this
  }

  /** Attach a light to this group. Its position and target move with the group. */
  light(
    position: Position,
    {
      color = "#ffffff",
      power = 1,
      radius = 0.1,
      to,
      angle,
      area,
      shadow = !!area,
      parent,
    }: Partial<Light> = {}
  ) {
    const scene = this.#scene
    if (!scene) throw Error("Create the group inside a model or graphic to attach a light")
    if (this.#path) parent = parent ? this.#path + "/" + parent : this.#path
    if (area) {
      if (!to) throw Error("Set a target with to for an area light")
      if (area.length !== 2 || area.some(n => !Number.isFinite(n) || n <= 0))
        throw Error("Use a positive width and height for the area light")
      angle ??= 150
    }
    scene.lights.push({ position, color, power, radius, to, angle, area, shadow, parent })
    return this
  }

  /** Place a model's parts in this group. The host supplies the camera, lights and clock. */
  place(
    asset: Scene,
    {
      name = "model" + (this.children.length + 1),
      only,
      ...transform
    }: Transform & { name?: string; only?: string } = {}
  ) {
    const children = only === undefined ? asset.children : selectParts(asset.children, only)
    const contains = (list: Node[]): boolean =>
      list === this.children || list.some(node => node.children && contains(node.children))
    if (contains(children)) throw Error("Placement cycle: a model cannot contain itself")
    const { unit = "m" } = asset.settings
    this.children.push({ name, source: caller(), transform, children, unit })
    return this
  }

  private add(kind: string, geometry: object, part: Part) {
    const { name = kind + (this.children.length + 1), ...options } = part
    this.children.push({ name, source: caller(), shape: { kind, ...geometry }, ...properties(options) })
    return this
  }

  private primitive(base: Solid["base"], bevel: number | Vec2, options: Part & SolidOptions) {
    const { union, cut, intersect, array, twist, subdivision, shell, name, ...part } = options
    const roundover = bevel !== 0 && (base.kind === "polygon" || base.kind === "box")
    if (roundover || modified(options)) {
      if (typeof bevel !== "number") throw Error("Use one bevel width for a Blender solid")
      const recipe = solid(base, bevel, { union, cut, intersect, array, twist, subdivision, shell })
      this.children.push({
        name: name ?? base.kind + (this.children.length + 1),
        source: caller(),
        solid: recipe,
        ...properties(part),
      })
      return this
    }
    const edge = base.kind === "cylinder" ? rims(bevel) : undefined
    return this.add(base.kind, { ...base, bevel: edge }, { name, ...part })
  }

  box(size: Vec3, { bevel = 0, ...part }: Part & SolidOptions & { bevel?: number } = {}) {
    return this.primitive({ kind: "box", size }, bevel, part)
  }

  sphere(radius: number, { segments = 48, ...part }: Round & SolidOptions = {}) {
    return this.primitive({ kind: "sphere", radius, segments }, 0, part)
  }

  cylinder(
    radius: number,
    height: number,
    { segments = 64, bevel = 0, ...part }: Round & SolidOptions & { bevel?: number | Vec2 } = {}
  ) {
    return this.primitive({ kind: "cylinder", radius, height, segments }, bevel, part)
  }

  torus(radius: number, tube: number, { segments = 64, ...part }: Round & SolidOptions = {}) {
    return this.primitive({ kind: "torus", radius, tube, segments }, 0, part)
  }

  /** Revolve [radius, height] pairs around Y, from bottom to top. */
  lathe(
    profile: readonly Vec2[],
    { segments = 64, bevel = 0, closed = false, ...part }: Round & { bevel?: number; closed?: boolean } = {}
  ) {
    return this.add("lathe", { profile, segments, bevel, closed }, part)
  }

  tube(
    points: readonly Vec3[],
    radius: number,
    { segments = 16, caps = true, bend = 0, ...part }: Round & { caps?: boolean; bend?: number } = {}
  ) {
    return this.add("tube", { points, radius, segments, caps, bend }, part)
  }

  /** Carry a rectangular size or a closed profile along a 3D path. */
  sweep(
    points: readonly Vec3[],
    section: Vec2 | readonly Vec2[],
    {
      bend = 0,
      bevel = 0,
      caps = true,
      up,
      ...part
    }: Part & {
      bend?: number
      bevel?: number
      caps?: boolean
      up?: Vec3
    } = {}
  ) {
    let profile = section
    if (typeof section[0] === "number") {
      const [w, h] = section as Vec2
      if (!(w > 0 && h > 0)) throw Error("Use a positive sweep width and height")
      profile = [
        [-w / 2, -h / 2],
        [w / 2, -h / 2],
        [w / 2, h / 2],
        [-w / 2, h / 2],
      ]
    }
    return this.add("sweep", { points, profile, bend, bevel, caps, up }, part)
  }

  image(src: Texture, size: Vec2, part: Part = {}) {
    return this.rect(size, { ...part, map: src, material: { unlit: true, ...part.material } })
  }

  video(src: string, size: Vec2, { at, offset, duration, ...part }: Part & Timing = {}) {
    return this.rect(size, {
      ...part,
      map: { src, at, offset, duration },
      material: { unlit: true, ...part.material },
    })
  }

  rect(
    [w, h]: Vec2,
    {
      bevel = 0,
      radius = 0,
      ...part
    }: Part & SolidOptions & { radius?: number; depth?: number; bevel?: number | Vec2 } = {}
  ) {
    if (!(w > 0 && h > 0 && radius >= 0 && radius <= Math.min(w, h) / 2))
      throw new Error("Rectangle dimensions must be positive and the radius must fit inside")
    if (modified(part)) {
      if (typeof bevel !== "number") throw Error("Use one bevel width for a Blender solid")
      return this.polygon(rectangle([w, h]), { ...part, radius, bevel })
    }
    const edge = rims(bevel)
    if (edge[0] !== 0 || edge[1] !== 0) {
      const { depth = 0, ...style } = part
      return this.add(
        "panel",
        { size: [w, h], radius: radius || Math.max(...edge), depth, bevel: edge },
        style
      )
    }
    return this.polygon(rectangle([w, h]), { ...part, radius })
  }

  circle(radius: number, { segments = 96, depth = 0, ...part }: Round & { depth?: number } = {}) {
    if (!(radius > 0 && Number.isInteger(segments) && segments >= 3))
      throw new Error("A circle needs a positive radius and at least three segments")
    return this.add("circle", { radius, segments, depth }, part)
  }

  /** A flat polyline with round joins and ends, measured in scene units. */
  line(
    points: readonly Vec2[],
    { width = 1, closed = false, ...part }: Part & { width?: number; closed?: boolean } = {}
  ) {
    return this.add("line", { points, width, closed }, part)
  }

  /** SVG path data, Y down inside the path. Set stroke for an open line or depth for a solid. */
  path(d: string, { stroke, depth = 0, ...part }: Part & { stroke?: number; depth?: number } = {}) {
    return this.add("path", { d, stroke, depth }, part)
  }

  /** Draw an XY outline or extrude it along Z. Blender handles a bevel or other modifiers. */
  polygon(
    points: readonly Vec2[],
    {
      depth = 0,
      bevel = 0,
      radius = 0,
      ...part
    }: Part & SolidOptions & { depth?: number; bevel?: number; radius?: number } = {}
  ) {
    return this.primitive(
      { kind: "polygon", points: rounded(points, radius), depth, smooth: radius > 0 },
      bevel,
      part
    )
  }

  text(
    content: string,
    { size = 1, depth = 0, font, weight = 400, tracking = 0, ...part }: TextOptions = {}
  ) {
    return this.add("text", { content, size, depth, font, weight, tracking }, part)
  }

  /** Sample a smooth surface over the unit square. U crossed with V points out. */
  surface(
    divisions: Vec2,
    sample: (u: number, v: number) => Vec3,
    { wrap = "", ...part }: Part & { wrap?: "" | "u" | "v" | "uv" } = {}
  ) {
    return this.mesh(new Mesh().surface(divisions, sample, { wrap }), part)
  }

  /** Blend successive meshes with matching topology. The first pose is zero. */
  morph(poses: readonly Geometry[], part: Part = {}) {
    return this.add(
      "morph",
      {
        poses: poses.map(({ positions, indices, normals, uv }) => ({
          kind: "mesh",
          positions,
          indices,
          normals,
          uv,
        })),
      },
      part
    )
  }

  mesh(
    { positions, indices, normals, uv, dynamic = false }: Geometry,
    options: Part & { dynamic?: boolean } = {}
  ) {
    const { dynamic: live = dynamic, ...part } = options
    return this.add("mesh", { positions, indices, normals, uv, dynamic: live || undefined }, part)
  }
}

type Sound = Timing & { volume?: number }

type Light = {
  /** Attach to a part by path relative to the group. Position and target are local to the part. */
  parent?: string
  color: string
  power: Value
  radius: number
  /** Rectangular light width and height in local units. Requires a target. GLB and Babylon use a spot. */
  area?: Vec2
  /** Enable shadows from this light. On by default for an area light. */
  shadow?: boolean
  /** Aim a spot at this point. Its full opening angle defaults to 60 degrees. */
  to?: Position
  angle?: number
}

export class Scene extends Group {
  /** Inspect bounds, framing or a single pixel without rendering a frame. */
  async inspect(
    options: import("./inspect.js").InspectOptions = {}
  ): Promise<import("./inspect.js").Inspection> {
    const { inspect }: typeof import("./inspect.js") = await import(
      new URL("./inspect.js", import.meta.url).href
    )
    return inspect(this, options)
  }

  /** Open a local Blender session for editing named parts and repeated renders. */
  async blender(
    options: Pick<ExportOptions, "optimize" | "fidelity" | "maxDeviation"> = {}
  ): Promise<BlenderSession> {
    const { openBlender }: typeof import("./blender.js") = await import(
      new URL("./blender.js", import.meta.url).href
    )
    return openBlender(this, options)
  }

  /** Render an image or video with the local tools in Node. */
  async render(
    path: string,
    options: RenderOptions | (import("./capture.js").CaptureOptions & { renderer: "babylon" }) = {}
  ): Promise<RenderResult> {
    if (options.renderer === "babylon") {
      const { capture }: typeof import("./capture.js") = await import(
        new URL("./capture.js", import.meta.url).href
      )
      return capture(this, path, options)
    }
    const { render }: typeof import("./render.js") = await import(
      new URL("./render.js", import.meta.url).href
    )
    return render(this, path, options)
  }

  /** Write multiple outputs together, sharing the evaluated model and one Blender session. */
  async build(paths: string[], options: BuildOptions = {}): Promise<(ExportResult | RenderResult)[]> {
    const { build }: typeof import("./build.js") = await import(new URL("./build.js", import.meta.url).href)
    return build(this, paths, options)
  }

  /** Write a GLB, Blender file or standalone model viewer from Node. */
  async export(path: string, options?: ExportOptions): Promise<ExportResult> {
    // Keep the filesystem and native executable out of browser controllers.
    const { deliver }: typeof import("./delivery.js") = await import(
      new URL("./delivery.js", import.meta.url).href
    )
    return deliver(this, path, options)
  }

  /** Freeze a frame for an image, a material map or a film cut. */
  frame(frame: number): Still {
    if (!Number.isSafeInteger(frame) || frame < 0) throw Error("Use a non-negative frame index")
    return { scene: this, frame }
  }

  readonly lights: (Light & { position: Position })[] = []

  readonly audio: (Sound & { src: string })[] = []

  sound(src: string, options: Sound = {}) {
    this.audio.push({ src, at: 0, offset: 0, volume: 1, ...options })
    return this
  }

  constructor(readonly settings: Settings & { flat?: boolean } = {}) {
    super()
  }
}

/** Reframe, relight or restyle named parts while keeping the base scene intact. */
export function shot(base: Scene, settings: Changes): Scene
export function shot(base: string, settings: Changes): { base: string; settings: Changes; origin?: string }
export function shot(base: string | Scene, settings: Changes) {
  const origin = settings.parts && caller()
  if (typeof base === "string") return origin ? { base, settings, origin } : { base, settings }
  const view = applyShot(base, settings, undefined, origin)
  return Object.assign(new Scene(view.settings), {
    children: [...view.children],
    lights: [...view.lights],
    audio: [...view.audio],
  })
}

/** Centered 3D geometry. Y up, degrees, meters unless unit is "cm" or "mm". */
export function model(settings?: Settings) {
  return new Scene(settings)
}

/** Draw back to front in pixels, Y up. Optional first layer uses a fresh top-left Skia context per frame. */
export function graphic(
  { size = [1280, 720], ...settings }: Omit<Settings, "camera"> = {},
  paint?: Painting["paint"]
) {
  const height = size[1]
  const scene = new Scene({
    background: "transparent",
    ...settings,
    size,
    flat: true,
    camera: { from: [0, 0, height], to: [0, 0, 0], ortho: height },
  })
  if (paint) scene.image({ size, paint }, size, { name: "Canvas" })
  return scene
}

export class Film {
  readonly cuts: { start: number; offset: number; scene: Scene; hold?: boolean }[] = []
  readonly audio: Scene["audio"] = []
  readonly settings: { fps: number; size?: Vec2; duration: number }

  constructor({ fps = 60, size }: Pick<Settings, "fps" | "size">) {
    this.settings = { fps, size, duration: 0 }
  }

  /** Render a cut or the whole film using one output clock. */
  async render(path: string, options: RenderOptions = {}) {
    const { render }: typeof import("./render.js") = await import(
      new URL("./render.js", import.meta.url).href
    )
    return render({ ...this, children: [], lights: [] }, path, options)
  }

  /** Append motion or hold a single frame. Offset and duration are in seconds. */
  cut(source: Scene | Still, options: Omit<Timing, "at"> = {}) {
    const { fps } = this.settings
    const hold = "scene" in source
    const scene = hold ? source.scene : source
    const length = scene.settings.duration ?? 1
    const rate = scene.settings.fps ?? 60
    if (hold && (options.offset !== undefined || source.frame >= Math.round(length * rate)))
      throw Error("Use a frame inside the scene without an offset")
    const offset = hold ? source.frame / rate : (options.offset ?? 0)
    const duration = options.duration ?? (hold ? 1 : length - offset)
    const frames = Math.round(duration * fps)
    if (!(
      offset >= 0 &&
      Number.isSafeInteger(frames) &&
      frames >= 1 &&
      (hold || offset + duration <= length + 1e-8)
    ))
      throw Error("Cut offset and duration must fit within the scene")
    const start = Math.round(this.settings.duration * fps)
    this.cuts.push({ start, offset, scene, hold: hold || undefined })
    this.settings.duration = (start + frames) / fps
    if (hold) return this
    for (const track of scene.audio) {
      const at = track.at ?? 0
      const begin = Math.max(offset, at)
      const end = Math.min(offset + frames / fps, at + (track.duration ?? Infinity))
      if (end > begin)
        this.sound(track.src, {
          volume: track.volume ?? 1,
          duration: end - begin,
          at: start / fps + begin - offset,
          offset: (track.offset ?? 0) + begin - at,
        })
    }
    return this
  }

  sound(src: string, options: Sound = {}) {
    this.audio.push({ src, at: 0, offset: 0, volume: 1, ...options })
    return this
  }
}

/** Cut between models and graphics directly on one timeline. */
export function film(options: Pick<Settings, "fps" | "size"> = {}) {
  return new Film(options)
}
