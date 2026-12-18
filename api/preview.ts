import { createInterface } from "node:readline"
import { fields, type Result } from "./fields.js"
import { sources } from "./live/watch.js"
import { applyShot } from "./shot.js"
import { still, type Command } from "./live/still.js"
import { browser } from "./live/browser.js"
import type { Loaded } from "./live/load.js"
import type { options } from "./args.js"

type Preview = ReturnType<typeof options> & { only?: string; walk?: boolean; json?: boolean }

function command(line: string): Command {
  const data = JSON.parse(line)
  if (!data || typeof data !== "object" || Array.isArray(data)) throw Error("Use a JSON object")
  return data
}

export async function preview(source: string, cfg: Preview) {
  const { output, size, renderer, samples, walk, pick, only, take, json } = cfg
  const options = {
    size,
    optimize: cfg.optimize.goal,
    fidelity: cfg.optimize.fidelity,
    maxDeviation: cfg.config.maxDeviation,
  }
  const png = output ? still({ ...options, renderer, samples, pick, output }) : undefined
  const web = !output ? await browser({ ...options, walk }) : undefined
  let frame = cfg.frame ?? 0
  let current: Loaded | undefined
  let queue = Promise.resolve()
  const watcher = sources({ source, take, only, samples, web: !!web }, changed =>
    schedule(undefined, changed)
  )

  function emit(data: {
    event: string
    message?: string
    output?: string
    url?: string
    id?: Command["id"]
    warnings?: string[]
  }) {
    if (json) return process.stdout.write(JSON.stringify(data) + "\n")
    if (data.event === "error") return console.error(data.message)
    for (const warning of data.warnings ?? []) console.error(warning)
    console.log(data.url ?? data.output ?? data)
  }
  function schedule(line?: string, changed?: Set<string>) {
    queue = queue.then(async () => {
      let id: Command["id"]
      try {
        const cmd = line ? command(line) : {}
        id = cmd.id
        const movie = png && /\.(mp4|mov)$/.test(cmd.output ?? "")
        const allowed = movie
          ? ["id", "output", "frames", "size", "samples", "renderer"]
          : ["id", "frame", "output", "pick", "shot", "inspect", "fields"]
        for (const key of Object.keys(cmd))
          if (!allowed.includes(key)) throw Error("Unknown preview option " + key)
        if (movie) {
          emit({ ...(await png!.movie(cmd, watcher.read)), id })
          return
        }
        if (cmd.shot !== undefined && (!cmd.shot || typeof cmd.shot !== "object" || Array.isArray(cmd.shot)))
          throw Error("Send a shot as an object")
        const select = cmd.fields ? fields(cmd.fields) : cfg.select
        if (web && line) {
          const actions = [cmd.shot, cmd.output, cmd.inspect].filter(x => x !== undefined)
          if (
            actions.length !== 1 ||
            cmd.frame !== undefined ||
            (cmd.pick !== undefined && (!cmd.shot || !Array.isArray(cmd.pick)))
          )
            throw Error("Send one shot, inspect or output to the browser. Use preview -o for frame commands")
          if (!cmd.shot) {
            if (!current) throw Error("No running preview")
            const result = await web.query(cmd, current.files)
            select?.(result as Result)
            emit({ ...result, id })
            return
          }
        }
        const next = cmd.frame ?? frame
        const seek = current?.sampledAt !== undefined && current.sampledAt !== next
        const data = changed || !current || seek ? await watcher.read(next) : current
        const force = !!changed && [...changed].some(file => !/\.[cm]?[jt]sx?$/.test(file))
        const result = web
          ? await web.draw({ ...data, scene: applyShot(data.scene, cmd.shot) }, next, force, cmd.pick)
          : await png!.draw(data, next, cmd, force)
        select?.(result as Result)
        current = data
        if (result.event === "frame") frame = next
        const reusedSamples = ("reused" in data && data.reused) || undefined
        emit({ ...result, id, ...(changed && reusedSamples ? { reusedSamples } : {}) })
      } catch (error) {
        emit({ event: "error", id, message: (error as Error).message })
      }
    })
  }
  schedule()
  const lines = createInterface({ input: process.stdin, terminal: false })
  const stop = () => lines.close()
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  try {
    for await (const line of lines) {
      if (line.trim() === "quit") break
      if (line.trim()) schedule(line)
    }
    await queue
  } finally {
    watcher.close()
    process.off("SIGINT", stop)
    process.off("SIGTERM", stop)
    await png?.close()
    await web?.close()
  }
}
