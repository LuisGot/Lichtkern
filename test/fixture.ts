import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TestContext } from "node:test"

export function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "lichtkern-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

export const api = new URL("../dist/index.js", import.meta.url)

export function run(...args: string[]) {
  return execFileSync(process.execPath, ["dist/cli.js", ...args], { encoding: "utf8", stdio: "pipe" })
}

export function glbJSON(bytes: Buffer) {
  return JSON.parse(bytes.toString("utf8", 20, 20 + bytes.readUInt32LE(12)))
}

export function pixels(path: string) {
  return execFileSync("ffmpeg", ["-v", "error", "-i", path, "-f", "rawvideo", "-pix_fmt", "rgba", "-"])
}

export async function reply(stream: AsyncIterator<string>) {
  const item = await stream.next()
  if (item.done) throw Error("Preview closed before sending its next event")
  return JSON.parse(item.value)
}

export type Runtime = import("lichtkern").Player<
  import("@babylonjs/core/scene.js").Scene,
  import("@babylonjs/core/Engines/abstractEngine.js").AbstractEngine
>
