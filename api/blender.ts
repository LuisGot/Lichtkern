import { renderPlan } from "./timeline.js"
import { snapshots } from "./textures.js"
import { publishFile } from "./output.js"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { bake, connect } from "./bridge.js"
import { glbWarnings, stage } from "./delivery.js"
import { guard, inputs, type SceneData } from "./loader.js"
import type { Solid } from "./solid.js"
import type { ScenePatch, Camera, BlenderSession, ExportOptions, ExportResult } from "./index.js"

type Session = BlenderSession & {
  info: ExportResult
  model: SceneData
  remodel(solids: Record<string, Solid>): Promise<ScenePatch["geometry"]>
  image(
    target: string,
    names: string[],
    frame: number,
    options: Shot,
    camera?: Camera
  ): Promise<{ warning?: string }>
}
type ModelOptions = Pick<ExportOptions, "optimize" | "fidelity" | "maxDeviation" | "frame">
type Shot = NonNullable<Parameters<Session["render"]>[1]>
type Project = Pick<ExportResult, "frames" | "size" | "fps"> & { renderer?: Shot["renderer"] }

function request(path: string, settings: Shot, info: Project) {
  const movie = path.endsWith(".mp4")
  if (!movie && !path.endsWith(".png")) throw Error("Render a .png or .mp4 with Blender")
  return renderPlan(movie, settings, info)
}

type Engine = { nativeMovie: boolean }
type Draw = (
  target: string,
  job: ReturnType<typeof request>,
  edit?: Shot["edit"]
) => Promise<{ ms: number; warning?: string }>

async function renderFile(
  path: string,
  settings: Shot,
  info: Project,
  engine: Engine,
  draw: Draw,
  notes: string[] = []
) {
  const job = request(path, settings, info)
  const { renderer, samples, size, start, end } = job
  const frames = end - start,
    { fps } = info
  const warnings = new Set(notes)
  let renderMs = 0
  return publishFile(path, async target => {
    async function render(file: string, range = job) {
      const { ms, warning } = await draw(file, range, range.start === start ? settings.edit : undefined)
      renderMs += ms
      if (warning) warnings.add(warning)
    }
    if (!engine.nativeMovie && path.endsWith(".mp4")) {
      // Blender 4 writes untagged BT.601. Convert from the source RGB once.
      const { encodeFilm } = await import("./graphics/encoder.js")
      async function* png() {
        const file = join(dirname(target), "frame.png")
        for (let i = start; i < end; i++) {
          await render(file, { ...job, start: i, end: i + 1 })
          yield readFileSync(file)
        }
      }
      await encodeFilm(target, { source: path, audio: [], size, fps, start, count: frames, png: true }, png())
    } else await render(target)
    return { renderer, samples, size, frames, fps, renderMs, warnings: [...warnings] }
  })
}

export async function renderProject(source: string, path: string, settings: Shot) {
  guard(new Set([source]), resolve(path))
  const link = await connect()
  try {
    const info = await link.send<Project & Engine>({ op: "project", source })
    return await renderFile(path, settings, info, info, (target, job) =>
      link.send({ op: "render", target, ...job })
    )
  } finally {
    await link.close()
  }
}

export async function openBlender(
  scene: SceneData,
  options: ModelOptions = {},
  base = resolve("scene.ts"),
  project?: { maxSize?: number }
): Promise<Session> {
  const sources = inputs(scene, base)
  const tmp = mkdtempSync(join(tmpdir(), "lichtkern-"))
  let link: Awaited<ReturnType<typeof connect>> | undefined
  async function close() {
    await link?.close()
    rmSync(tmp, { recursive: true, force: true })
  }
  try {
    const source = join(tmp, "scene.glb")
    link = await connect()
    const { scene: compiled, recipes } = await bake(scene, link)
    const textures = await snapshots(compiled, base, options.frame, true)
    const model = stage(textures.scene, base, options, options.frame)
    const result = model.write(source)
    const { size, fps, frames, warnings } = result
    if (textures.animated && project) warnings.push("Scene textures are captured at their first frame.")
    const { send } = link
    const engine = await send<Engine>({
      op: "open",
      source,
      fps,
      frames,
      size,
      recipes,
      settings: model.info,
    })
    return {
      info: result,
      model: compiled,
      close,
      [Symbol.asyncDispose]: close,
      image(target, layers, frame, options, camera) {
        const job = request(target, { ...options, frame, frames: undefined }, result)
        return textures.withFrames(tmp, frame, frame + 1, images =>
          send({ op: "render", ...job, target, images, layers, camera })
        )
      },
      remodel: solids => send({ op: "remodel", solids }),
      edit: parts => send({ op: "edit", parts }),
      sync: () => send({ op: "sync" }),
      async save(path) {
        if (!/\.(blend|glb)$/.test(path)) throw Error("Save a .blend or .glb model")
        guard(sources, resolve(path))
        const saved = await publishFile(path, target => send({ op: "save", target }), project?.maxSize)
        const notes = path.endsWith(".glb") ? [...warnings, ...glbWarnings(scene, true)] : warnings
        return { ...saved, warnings: notes }
      },
      async render(path, settings = {}) {
        guard(sources, resolve(path))
        return renderFile(
          path,
          settings,
          result,
          engine,
          (target, job, edit) =>
            textures.withFrames(tmp, job.start, job.end, images =>
              send({ op: "render", target, ...job, edit, images })
            ),
          warnings
        )
      },
    }
  } catch (e) {
    await close()
    throw e
  }
}
