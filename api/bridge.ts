import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import type { SceneData } from "./loader.js"
import type { Solid } from "./solid.js"

type Reply = { ms: number; warning?: string }
type Pending = { resolve: (reply: unknown) => void; reject: (error: Error) => void }
export type Bridge = Awaited<ReturnType<typeof connect>>

async function launch(bin: string, args: string[]) {
  const child = spawn(bin, args)
  await once(child, "spawn")
  return child
}

export function blenderCommand() {
  const configured = process.env.LICHTKERN_BLENDER
  const app = "/Applications/Blender.app/Contents/MacOS/Blender"
  const bin = configured || (process.platform === "darwin" && existsSync(app) ? app : "blender")
  const flags = ["--background", "--factory-startup", "--disable-autoexec", "--python-exit-code", "1"]
  return { bin, flags, configured }
}

// A short-lived worker for one export, or a persistent one for interactive changes.
// Blender writes its own status messages to stderr. Only the protocol uses stdout.
export async function connect() {
  const script = fileURLToPath(new URL("./blender/main.py", import.meta.url))
  const { bin, flags, configured } = blenderCommand()
  const child = await launch(bin, [...flags, "--python", script]).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
    const hint = "Set LICHTKERN_BLENDER to a Blender executable or install bpy for Python 3"
    if (configured) throw Error(hint, { cause: error })
    return launch("python3", [script]).catch(cause => {
      throw Error(hint, { cause })
    })
  })
  let log = "",
    closed: Error | undefined
  const pending: Pending[] = []
  child.stderr.on("data", chunk => {
    log = (log + chunk).slice(-1800)
  })
  child.stdin.on("error", () => child.kill())
  const done = new Promise<void>(resolve =>
    child.once("close", (code, signal) => {
      const reason = log.includes("No module named 'bpy'")
        ? "Install bpy or set LICHTKERN_BLENDER"
        : "Blender exited (" + (signal ?? code) + "). " + log.trim()
      closed = Error(reason)
      for (const p of pending) p.reject(closed)
      resolve()
    })
  )
  createInterface({ input: child.stdout }).on("line", line => {
    if (!line.startsWith("LK:")) return
    const p = pending.shift()
    if (!p) return
    try {
      const result = JSON.parse(line.slice(3))
      if (result.error) p.reject(Error(result.error))
      else p.resolve(result)
    } catch {
      p.reject(Error("Invalid Blender reply"))
    }
  })
  function send<T = Reply>(data: object) {
    return new Promise<T>((resolve, reject) => {
      if (child.stdin.writableEnded) throw Error("Blender session closed")
      if (closed) throw closed
      const line = JSON.stringify(data)
      pending.push({ resolve: reply => resolve(reply as T), reject })
      child.stdin.write(line + "\n")
    })
  }
  return {
    send,
    close() {
      child.stdin.end()
      return done
    },
  }
}

type Job = { label: string; scale: number; solid: Solid }
export type Solved = Map<string, object>

// Identity excludes position, animation, finish and source. A preview keeps only
// the previous generation, so editing one part doesn't revisit untouched solids.
export async function bake(scene: SceneData, link?: Bridge, previous?: Solved) {
  const scale = { m: 1, cm: 0.01, mm: 0.001 }[scene.settings.unit ?? "m"]
  const jobs = new Map<string, Job>()
  const cache: Solved = new Map()
  const recipes: Record<string, Solid> = Object.create(null)
  const parts: { key: string; node: SceneData["children"][number] }[] = []
  function visit(nodes: SceneData["children"], prefix = ""): SceneData["children"] {
    let copy: SceneData["children"] | undefined
    for (const [i, node] of nodes.entries()) {
      const path = prefix + node.name
      if (node.children) {
        const children = visit(node.children, path + "/")
        if (children !== node.children) (copy ??= nodes.slice())[i] = { ...node, children }
      }
      if (!node.solid) continue
      const { solid, ...target } = node
      const key = JSON.stringify([scale, solid], (name, value) => (name === "source" ? undefined : value))
      const found = previous?.get(key)
      if (found) cache.set(key, found)
      else if (!jobs.has(key)) {
        const label = node.source ? path + " (" + node.source + ")" : path
        jobs.set(key, { label, scale, solid })
      }
      recipes[path] = solid
      parts.push({ key, node: target })
      ;(copy ??= nodes.slice())[i] = target
    }
    return copy ?? nodes
  }
  const children = visit(scene.children)
  if (jobs.size) {
    const worker = link ?? (await connect())
    try {
      const { meshes } = await worker.send<{ meshes: object[] }>({ op: "solve", jobs: [...jobs.values()] })
      let i = 0
      for (const key of jobs.keys()) cache.set(key, meshes[i++])
    } finally {
      if (!link) await worker.close()
    }
  }
  for (const { node, key } of parts) node.shape = cache.get(key)!
  return { scene: parts.length ? { ...scene, children } : scene, recipes, cache }
}
