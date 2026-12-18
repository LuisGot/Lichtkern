export type Override = { source: string; fields: string[] }

// The CLI can come from a different installation than the scene. Share
// the request to trace, but skip each installation's own stack frames.
const tracing = Symbol.for("lichtkern.trace")
const runtime = globalThis as { [tracing]?: true }

export function trace() {
  runtime[tracing] = true
}

let locate: (() => string | undefined) | undefined
export function caller() {
  if (runtime[tracing]) return (locate ??= lookup())()
}

function lookup() {
  const { getCallSites } = process.getBuiltinModule("util")
  const { fileURLToPath } = process.getBuiltinModule("url")
  const internal = new URL(".", import.meta.url).href
  return () => {
    const site = getCallSites(10).find(
      s => s.scriptName.startsWith("file:") && !s.scriptName.startsWith(internal)
    )
    if (site) return fileURLToPath(site.scriptName) + ":" + site.lineNumber + ":" + site.columnNumber
  }
}
