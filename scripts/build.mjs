import { execFileSync } from "node:child_process"
import { chmodSync, copyFileSync, cpSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { build } from "esbuild"
import { fileURLToPath } from "node:url"

process.chdir(fileURLToPath(new URL("../", import.meta.url)))
rmSync("dist", { recursive: true, force: true })
await import("./compiler.mjs")
execFileSync(process.execPath, ["node_modules/typescript/bin/tsc"], { stdio: "inherit" })
await import("./help.mjs")

cpSync("blender", "dist/blender", {
  recursive: true,
  filter: path => path === "blender" || path.endsWith(".py"),
})
chmodSync("dist/cli.js", 0o755)

const babylon = await build({
  entryPoints: ["browser/babylon.js"],
  bundle: true,
  minify: true,
  write: false,
  format: "esm",
  target: "es2024",
  legalComments: "eof",
})
const notices = ["core/license.md", "core/NOTICE.md", "loaders/license.md"]
  .map(path => readFileSync("node_modules/@babylonjs/" + path, "utf8"))
  .join("\n")
copyFileSync("browser/compact.js", "dist/compact.js")
writeFileSync("dist/babylon.js", babylon.outputFiles[0].contents)
const page = readFileSync("browser/web.html", "utf8")
writeFileSync("dist/babylon.html", page + "\n<!--\n" + notices.replaceAll("-->", "-- >") + "\n-->")
