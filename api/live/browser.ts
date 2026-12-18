import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { createServer, type ServerResponse } from "node:http"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bake, connect, type Bridge, type Solved } from "../bridge.js"
import { deliver } from "../delivery.js"
import type { ExportOptions, Vec2 } from "../index.js"
import type { Loaded } from "./load.js"
import { changes } from "./changes.js"
import { probe } from "./probe.js"

async function bundle(data: Loaded, version: number, frame: number, config: ExportOptions, walk?: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "lichtkern-"))
  try {
    const target = join(dir, "preview.html")
    const { warnings } = await deliver(data.scene, target, config, data.base, {
      frame,
      walk,
      code: data.code,
    })
    const html = readFileSync(target, "utf8")
    return {
      warnings,
      html: html.replace(
        "</body>",
        `<script>
let current=${version}
const events=new EventSource("events")
events.onmessage=async e=>{
  const {revision,patch,token,key}=JSON.parse(e.data)
  if (token) {
    const json=data=>new Blob([JSON.stringify(data)],{type:"application/json"})
    let body
    try {
      if (revision!==current+(patch?1:0)) throw Error("The preview is reloading")
      const app=await window.lichtkern
      if (key===undefined) body=await app.capture()
      else if (typeof key==="string") body=json({parts:app.find(key)})
      else body=json({pick:await app.inspect(...key,patch)})
      current=revision
    } catch (error) { body=json({error:error.message}) }
    await fetch("reply/"+token,{method:"POST",body})
    return
  }
  if (revision===current) return
  if (patch && revision===current+1) {
    current=revision
    try { (await window.lichtkern).edit(patch); return }
    catch (error) { console.warn(error) }
  }
  location.reload()
}
</script></body>`
      ),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function browser(options: ExportOptions & { size?: Vec2; walk?: boolean }) {
  const clients = new Set<ServerResponse>()
  const requests = probe(clients)
  let page: (() => ReturnType<typeof bundle>) | undefined
  let revision = 0,
    warnings: string[] = []
  const route = "/" + randomUUID() + "/"
  const server = createServer((req, res) => {
    res.setHeader("Cache-Control", "no-store")
    if (req.headers.host !== host) return res.writeHead(403).end()
    const prefix = route + "reply/"
    if (req.method === "POST" && req.headers.origin === "http://" + host && req.url?.startsWith(prefix))
      return requests.receive(req, res, req.url.slice(prefix.length))
    if (req.method !== "GET") return res.writeHead(403).end()
    if (req.url === route && page) {
      page().then(
        ({ html }) => {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
          res.end(html)
        },
        () => res.writeHead(500).end("Unable to load preview")
      )
      return
    }
    if (req.url !== route + "events") return res.writeHead(404).end()
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    res.write("data: " + JSON.stringify({ revision }) + "\n\n")
    clients.add(res)
    res.once("close", () => clients.delete(res))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw Error("No loopback port")
  const host = "127.0.0.1:" + address.port
  const url = "http://" + host + route
  let cache: Solved | undefined, link: Bridge | undefined, last: Loaded | undefined
  return {
    query(cmd: import("./still.js").Command, files: Set<string>) {
      return requests.query(revision, cmd, files)
    },
    async draw(data: Loaded, frame: number, force: boolean, pick?: Vec2) {
      const t = performance.now()
      const { size, walk, ...config } = options
      const input = size ? { ...data.scene, settings: { ...data.scene.settings, size } } : data.scene
      const hasTools = (nodes: typeof input.children): boolean =>
        nodes.some(n => n.solid || (n.children && hasTools(n.children)))
      if (hasTools(input.children)) link ??= await connect()
      const solved = await bake(input, link, cache)
      const next = { ...data, scene: solved.scene }
      const patch =
        !force && last && last.base === data.base && last.code === data.code
          ? changes(last.scene, solved.scene, "babylon")
          : undefined
      const version = revision + 1
      // Only a new client or a structural edit needs a complete application.
      // Keep new connections and interrupted event streams on the latest revision.
      let content: ReturnType<typeof bundle> | undefined
      const fresh = () => (content ??= bundle(next, version, frame, config, walk))
      let verified
      if (pick) {
        if (!patch)
          throw Error("This shot reloads the scene. Send it first, then inspect the reloaded player")
        const result = await requests.query(version, { inspect: pick }, data.files, patch)
        if (!("pick" in result) || !result.pick) throw Error("Missing browser pixel")
        verified = result.pick
      } else if (!patch) warnings = (await fresh()).warnings
      page = fresh
      revision = version
      if (!verified || clients.size > 1) {
        const message = "data: " + JSON.stringify({ revision, patch }) + "\n\n"
        for (const client of clients) client.write(message)
      }
      last = next
      cache = solved.cache
      return {
        event: "ready",
        pick: verified,
        url,
        revision,
        updated: patch && [...new Set([...Object.keys(patch.parts), ...Object.keys(patch.geometry)])],
        warnings,
        ms: performance.now() - t,
      }
    },
    async close() {
      server.close()
      for (const client of clients) client.end()
      server.closeAllConnections()
      await link?.close()
    },
  }
}
