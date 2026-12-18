import { randomUUID } from "node:crypto"
import { writeFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { resolve } from "node:path"
import { guard } from "../loader.js"
import { publishFile } from "../output.js"
import type { Command } from "./still.js"
import type { ScenePatch } from "../index.js"
import type { Result } from "../fields.js"

// Commands run in order. Only the local caller chooses the destination.
// A page can answer one pending query, never initiate a file write.
export function probe(clients: Set<ServerResponse>) {
  let pending: { token: string; accept: (request: IncomingMessage) => void } | undefined
  return {
    receive(request: IncomingMessage, response: ServerResponse, token: string) {
      if (!pending || token !== pending.token) return response.writeHead(404).end()
      pending.accept(request)
      pending = undefined
      request.setTimeout(10000, () => request.destroy())
      request.once("end", () => response.writeHead(204).end())
    },
    async query(revision: number, cmd: Command, files: Set<string>, patch?: ScenePatch) {
      const client = clients.values().next().value
      if (!client || clients.size !== 1) throw Error("Open the preview in one browser tab to inspect it")
      const key = cmd.inspect
      if (
        key !== undefined &&
        typeof key !== "string" &&
        !(Array.isArray(key) && key.length === 2 && key.every(Number.isSafeInteger))
      )
        throw Error("Inspect a name or an [x,y] pixel")
      const output = cmd.output !== undefined ? resolve(cmd.output) : undefined
      if (output && !output.endsWith(".png")) throw Error("Capture to a PNG")
      guard(files, output)
      const token = randomUUID()
      const { promise, resolve: accept, reject } = Promise.withResolvers<IncomingMessage>()
      pending = { token, accept }
      const disconnect = () => reject(Error("The preview tab disconnected"))
      const timer = setTimeout(() => reject(Error("The preview tab did not respond")), 10000)
      client.once("close", disconnect)
      try {
        client.write("data: " + JSON.stringify({ revision, token, key, patch }) + "\n\n")
        const response = await promise
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of response) {
          size += chunk.length
          if (size > (output ? 128 : 16) * 1024 * 1024) throw Error("Browser response too large")
          chunks.push(chunk)
        }
        const data = Buffer.concat(chunks)
        if (response.headers["content-type"] === "application/json") {
          const { error, parts, pick } = JSON.parse(data.toString()) as Result & { error?: string }
          if (error) throw Error(error)
          if (!output) return { event: "inspect", revision, parts, pick }
        }
        if (!output || !data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")))
          throw Error("Expected a browser PNG")
        const result = await publishFile(output, async target => {
          writeFileSync(target, data)
          return {}
        })
        return { event: "capture", revision, ...result }
      } finally {
        client.off("close", disconnect)
        clearTimeout(timer)
        pending = undefined
      }
    },
  }
}
