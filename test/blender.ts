import { execFileSync, spawnSync } from "node:child_process"

import { blenderCommand } from "../dist/bridge.js"

const { bin, flags, configured } = blenderCommand()
const standalone = configured || spawnSync(bin, ["--version"]).status === 0

export function blenderTest() {
  if (standalone)
    return (source: string, ...files: string[]) => {
      execFileSync(
        bin,
        [
          ...flags,
          "--python-expr",
          "import sys\nsys.argv=sys.argv[sys.argv.index('--'):]\n" + source,
          "--",
          ...files,
        ],
        { stdio: "pipe" }
      )
    }
  if (
    spawnSync("python3", ["-c", 'from importlib.util import find_spec; exit(find_spec("bpy") is None)'])
      .status === 0
  )
    return (source: string, ...files: string[]) => {
      execFileSync("python3", ["-c", source, ...files], { stdio: "pipe" })
    }
}
