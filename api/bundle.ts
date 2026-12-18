import { publishFile } from "./output.js"
import type { ExportResult } from "./index.js"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { readFileSync, realpathSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"

export async function controller(source: string) {
  source = realpathSync(source)
  const { build, transform } = await import("esbuild")
  const { parse } = await import("acorn")
  // The model is already compiled. Keep its constructor, local asset imports
  // and any build-only dependencies out of the controller's entry point.
  const { code } = await transform(readFileSync(source, "utf8"), { loader: "ts", sourcefile: source })
  const ast = parse(code, { sourceType: "module", ecmaVersion: "latest" })
  let entry = code
  for (const statement of ast.body) {
    if (
      statement.type === "ExportNamedDeclaration" &&
      statement.source &&
      statement.specifiers.some(s => s.exported.type === "Identifier" && s.exported.name === "play")
    ) {
      entry = code.slice(statement.start, statement.end)
      break
    }
    if (statement.type === "ExportDefaultDeclaration")
      entry = code.slice(0, statement.start) + code.slice(statement.end)
  }
  const result = await build({
    stdin: {
      contents: "import {play} from " + JSON.stringify(source) + ";globalThis.lichtkernPlay = play",
      resolveDir: dirname(source),
    },
    platform: "browser",
    loader: { ".wasm": "binary" },
    bundle: true,
    minify: true,
    write: false,
    format: "esm",
    target: "es2024",
    plugins: [
      {
        name: "scene-imports",
        setup(build) {
          build.onLoad({ filter: /.*/ }, args =>
            args.path === source ? { contents: entry, loader: "js", resolveDir: dirname(source) } : undefined
          )
          build.onResolve({ filter: /^lichtkern(\/track)?$/ }, ({ path, importer }) => {
            try {
              return { path: createRequire(importer).resolve(path) }
            } catch {
              return { path: createRequire(import.meta.url).resolve(path) }
            }
          })
          build.onResolve({ filter: /^file:/ }, ({ path }) => ({ path: fileURLToPath(path) }))
        },
      },
    ],
  })
  return result.outputFiles[0].text
}

function scripts(controller: string, compact: boolean) {
  const player = readFileSync(new URL("./babylon.js", import.meta.url), "utf8")
  const modules = controller ? [controller, player] : [player]
  const tag = (code: string) =>
    '<script type="module">' + code.replace(/<\/script/gi, "<\\/script") + "</script>"
  if (!compact) return modules.map(tag).join("\n")
  const loader = readFileSync(new URL("./compact.js", import.meta.url), "utf8")
  const packed = modules.map(code => gzipSync(code, { level: 9 }).toString("base64"))
  return tag(loader.replace("__MODULES__", JSON.stringify(packed)))
}

export type Player = {
  source?: string
  code?: string
  frame: number
  walk?: boolean
  babylon: object
}

export function bundle(
  output: string,
  write: (path: string) => ExportResult,
  player: Player,
  maxSize?: number,
  goal?: string
) {
  return publishFile(
    output,
    async target => {
      const path = join(dirname(target), "scene.glb")
      const result = write(path)
      if (player.frame >= result.frames) throw Error("Frame outside 0:" + result.frames)
      const { source, code: script, ...options } = player
      const code = script ?? (source ? await controller(source) : "")
      const settings = {
        frames: result.frames,
        fps: result.fps,
        size: result.size,
        ...options,
        orbit: !code && !options.walk,
        recordable: !!code || !!options.walk,
      }
      const data = gzipSync(readFileSync(path), { level: goal === "size" ? 9 : goal === "export" ? 1 : 6 })
      const page = readFileSync(new URL("./babylon.html", import.meta.url), "utf8")
      const values: Record<string, string> = {
        SCENE: data.toString("base64"),
        SETTINGS: JSON.stringify(settings).replaceAll("<", "\\u003c"),
        SCRIPTS: scripts(code, goal === "size"),
      }
      writeFileSync(
        target,
        page.replace(/__(SCENE|SETTINGS|SCRIPTS)__/g, (_, key) => values[key])
      )
      return result
    },
    maxSize
  )
}
