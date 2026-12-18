import { resolve } from "node:path"
import { writeFileSync } from "node:fs"
import { openBlender } from "../blender.js"
import { guard, type Interval, type SceneData } from "../loader.js"
import { inspect, type Inspection } from "../inspect.js"
import { applyShot, type Changes } from "../shot.js"
import { dimensions, renderPlan } from "../timeline.js"
import { direct, render, sequence } from "../render.js"
import { publishFile } from "../output.js"
import type { RenderOptions, Vec2 } from "../index.js"
import { changes, replaceGeometry } from "./changes.js"
import type { Loaded } from "./load.js"

export type Command = Pick<RenderOptions, "renderer" | "size" | "samples" | "frames"> & {
  id?: string | number
  frame?: number
  output?: string
  pick?: Vec2
  shot?: Changes
  inspect?: string | Vec2
  fields?: string[]
}

export function still(options: RenderOptions & { output: string; pick?: Vec2 }) {
  type Session = Awaited<ReturnType<typeof openBlender>>
  let live: { data: Loaded; session: Session; model: SceneData } | undefined
  let tape: { data: Loaded; stream: Awaited<ReturnType<typeof sequence>> } | undefined
  let last:
    { model: SceneData; data: Loaded; shot?: Changes; frame: number; size: Vec2; output: string } | undefined

  async function close() {
    await live?.session.close()
    await tape?.stream.close()
    live = tape = undefined
  }

  return {
    close,
    async movie(cmd: Command, read: (range: Interval, samples: number) => Promise<Loaded>) {
      if (!last) throw Error("Render a proof first")
      const started = performance.now()
      const output = resolve(cmd.output!)
      guard(last.data.files, output)
      const { frames, size = last.size, samples = options.samples, renderer = options.renderer } = cmd
      const settings = { frames, size, samples, renderer }
      const plan = renderPlan(true, settings, dimensions(last.data.scene))
      // A lazy mesh in a still may contain just one pose. Don't animate that snapshot.
      let data = last.data
      if (data.sampledAt !== undefined) {
        const full = await read({ start: plan.start, end: plan.end }, plan.samples)
        guard(full.files, output)
        data = { ...full, scene: applyShot(full.scene, last.shot) }
      }
      const sameView = size[0] * last.size[1] === size[1] * last.size[0]
      const warm = live?.data === data && sameView && direct(data.scene, output) ? live.session : undefined
      const result = warm
        ? await warm.render(output, settings)
        : await render(data.scene, output, { ...options, ...settings }, data.base)
      return { event: "movie", ...result, reused: !!warm, ms: performance.now() - started }
    },
    async draw(data: Loaded, frame: number, cmd: Command, reload = false) {
      const started = performance.now()
      const { base, files } = data
      const scene = applyShot(data.scene, cmd.shot)
      if (cmd.shot) data = { ...data, scene }
      const { size, frames } = dimensions(scene, options.size)
      if (!Number.isSafeInteger(frame) || frame < 0 || frame >= frames)
        throw Error("Choose a frame within 0:" + frames)
      const output = resolve(cmd.output ?? options.output)
      if (!output.endsWith(".png")) throw Error("Preview to a PNG")
      guard(files, output)
      if (cmd.inspect !== undefined) {
        if (!last) throw Error("No saved frame")
        const {
          model,
          data: { base },
          frame,
          size,
          output,
        } = last
        const key = cmd.inspect
        const view = await inspect(
          model,
          { frame, size, ...(typeof key === "string" ? { find: key } : { pick: key }) },
          base
        )
        const pick =
          typeof key === "string"
            ? undefined
            : await (await import("../proof.js")).savedPixel(view, key, output)
        return { event: "inspect", frame, output, parts: view.parts, pick }
      }
      const at = cmd.pick ?? options.pick
      let model = scene,
        view: Inspection | undefined
      async function prepare(source: SceneData) {
        model = source
        if (at) view = await inspect(model, { pick: at, size, frame }, base)
      }
      let reused = false,
        updated: string[] | undefined
      const settings = { frame, renderer: options.renderer, samples: options.samples, size }
      let warnings: string[]
      if (scene.settings.flat || scene.cuts) {
        await prepare(scene)
        const previous = tape?.data === data ? tape.stream : undefined
        const stream = previous ?? (await sequence(scene, base, options))
        try {
          const image = await stream.frame(frame)
          await publishFile(output, async file => {
            writeFileSync(file, image.toBuffer("image/png"))
            return {}
          })
          warnings = [...stream.warnings]
        } catch (error) {
          if (!previous) await stream.close()
          throw error
        }
        reused = !!previous
        if (!previous) {
          await close()
          tape = { data, stream }
        }
      } else {
        const patch = live && !reload && live.data.base === base && changes(live.data.scene, scene, "blender")
        if (live && patch) {
          const edit = Object.keys(patch.parts).length ? patch.parts : undefined
          try {
            let next = live.model
            if (patch.solids) {
              const geometry = await live.session.remodel(patch.solids)
              updated = Object.keys(geometry)
              next = replaceGeometry(next, geometry)
            }
            await prepare(edit ? applyShot(next, { parts: edit }) : next)
            const result = await live.session.render(output, { ...settings, edit })
            live = { data, session: live.session, model }
            warnings = result.warnings
            reused = true
          } catch (error) {
            // A failed native edit can leave a partially changed stack. Keep
            // the last published image and inspectable model, discard the worker.
            await close()
            throw error
          }
        } else {
          const session = await openBlender(
            { ...scene, settings: { ...scene.settings, size } },
            options,
            base
          )
          try {
            await prepare(session.model)
            warnings = (await session.render(output, settings)).warnings
          } catch (error) {
            await session.close()
            throw error
          }
          await close()
          live = { data, session, model }
        }
      }
      last = { model, data, shot: cmd.shot, frame, size, output }
      const pick = at && view && (await (await import("../proof.js")).savedPixel(view, at, output))
      return {
        event: "frame",
        frame,
        size,
        output,
        pick,
        reused,
        updated,
        warnings,
        ms: performance.now() - started,
      }
    },
  }
}
