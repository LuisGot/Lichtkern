import { mkdtempSync, rmSync, statSync, watch, type FSWatcher } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { Worker } from "node:worker_threads"
import { controller } from "../bundle.js"
import type { Sequences } from "../simulation/cache.js"
import type { Interval } from "../loader.js"
import type { Loaded, Request } from "./load.js"

function stamp(file: string) {
  const s = statSync(file, { throwIfNoEntry: false, bigint: true })
  return s && s.ino + ":" + s.mtimeNs + ":" + s.size
}

export function sources(request: Request, notify: (files: Set<string>) => void) {
  const watchers = new Map<string, FSWatcher>()
  const files = new Map<string, string | undefined>()
  const changed = new Set<string>()
  let prior: Sequences = new Map()
  let timer: NodeJS.Timeout | undefined

  // Watch parent directories to survive editors replacing a file by rename.
  function check(file: string) {
    const next = stamp(file)
    if (!files.has(file) || files.get(file) === next) return
    files.set(file, next)
    changed.add(file)
    clearTimeout(timer)
    timer = setTimeout(() => {
      notify(new Set(changed))
      changed.clear()
    }, 15)
  }
  function follow(paths: Set<string>) {
    const dirs = new Set<string>()
    for (const file of paths) {
      const dir = dirname(file)
      dirs.add(dir)
      if (!files.has(file)) files.set(file, stamp(file))
      if (watchers.has(dir) || !statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue
      const watcher = watch(dir, (_, name) => {
        if (name) check(resolve(dir, name))
        else for (const file of files.keys()) check(file)
      })
      watchers.set(dir, watcher)
    }
    for (const [dir, watcher] of watchers)
      if (!dirs.has(dir)) {
        watcher.close()
        watchers.delete(dir)
      }
    for (const file of files.keys()) if (!paths.has(file)) files.delete(file)
  }
  follow(new Set([request.source]))
  // Reuse compiled dependencies across isolated workers for this preview only.
  const cache =
    process.env.NODE_COMPILE_CACHE || process.env.NODE_DISABLE_COMPILE_CACHE
      ? undefined
      : mkdtempSync(join(tmpdir(), "lichtkern-"))
  return {
    async read(frame: number | Interval, samples = request.samples) {
      const worker = new Worker(new URL("./load.js", import.meta.url), {
        workerData: { ...request, prior, frame, samples },
        env: cache ? { ...process.env, NODE_COMPILE_CACHE: cache } : undefined,
        stdout: true,
      })
      worker.stdout.pipe(process.stderr, { end: false })
      try {
        const data = await new Promise<
          Loaded & { error?: string; cache: Sequences; reused: number; play?: string }
        >((resolve, reject) => {
          worker.once("error", reject)
          worker.once("exit", () => reject(Error("Scene ended before returning a model")))
          worker.once("message", resolve)
        })
        follow(data.error ? new Set([...files.keys(), ...data.files]) : data.files)
        if (data.error) throw Error(data.error)
        // Keep the browser compiler warm without retaining the scene module graph.
        if (data.play) data.code = await controller(data.play)
        prior = data.cache
        return data
      } finally {
        await worker.terminate()
      }
    },
    close() {
      clearTimeout(timer)
      for (const watcher of watchers.values()) watcher.close()
      if (cache) rmSync(cache, { force: true, recursive: true })
    },
  }
}
