import test from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { run, workspace } from "./fixture.ts"

test("each listed example is a standalone scene", () => {
  const names = Object.keys(JSON.parse(run("example", "--json")))
  assert.deepEqual(names.map(name => name + ".ts").sort(), readdirSync("examples").sort())
  for (const name of names) {
    const source = readFileSync("examples/" + name + ".ts", "utf8")
    assert.doesNotMatch(source, /from ["']\./)
  }
  for (const bad of ["../package", "constructor"]) assert.throws(() => run("example", bad))
})

test("copy to a file or directory without overwriting existing work", t => {
  const dir = workspace(t)
  const folder = join(dir, "a film")
  const { entry } = JSON.parse(run("example", "film", "-o", folder, "--json"))
  assert.equal(entry, join(folder, "film.ts"))
  assert.throws(() => run("example", "film", "-o", folder))
  assert.throws(() => run("example", "phase", "-o", entry))
  assert.equal(readFileSync(entry, "utf8"), run("example", "film"))
  const file = join(dir, "scene.ts")
  assert.equal(run("example", "fader", "-o", file).trim(), file)
  assert.equal(readFileSync(file, "utf8"), run("example", "fader"))
})
