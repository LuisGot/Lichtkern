import { constants, copyFileSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const topics = {
  fader: "Animate a slider",
  plate: "Drill a row of holes",
  phase: "Draw a moving poster",
  film: "Cut between two shots",
  catch: "Play a paddle game with the pointer",
  tide: "Move water and cloth together",
}

export function example(name?: string, json?: boolean, output?: string) {
  if (!name && output) throw Error("Choose an example to copy. Run lichtkern example to list them.")
  if (!name)
    return console.log(
      json
        ? JSON.stringify(topics)
        : Object.entries(topics)
            .map(([k, v]) => k.padEnd(8) + v)
            .join("\n")
    )
  if (!Object.hasOwn(topics, name))
    throw Error(`Unknown example "${name}". Run lichtkern example to list them.`)
  const entry = name + ".ts"
  const file = join(import.meta.dirname, "../examples", entry)
  if (!output) {
    const source = readFileSync(file, "utf8")
    return process.stdout.write(json ? JSON.stringify({ entry, source }) + "\n" : source)
  }
  const single = output.endsWith(".ts")
  if (!single) mkdirSync(output)
  const path = single ? output : join(output, entry)
  copyFileSync(file, path, constants.COPYFILE_EXCL)
  console.log(json ? JSON.stringify({ entry: path, files: [path] }) : path)
}
