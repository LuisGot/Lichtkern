import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { graphic } from "lichtkern"
import { run, workspace } from "./fixture.ts"

test("diff reports changed pixels and the part behind the strongest change", async t => {
  const dir = workspace(t)
  const file = join(dir, "screen.ts"),
    old = join(dir, "before.png"),
    current = join(dir, "after.png")
  const heat = join(dir, "changes.png")
  writeFileSync(
    file,
    `import {graphic} from "lichtkern"
    export default graphic({size:[24,16],background:"#000"})
      .rect([4,8],{name:"Pixel",x:4,color:"#ee1811"})`
  )
  await graphic({ size: [24, 16], background: "#000" })
    .rect([4, 8], { x: 4, color: "#ec1811" })
    .render(old)
  run("render", file, "-o", current)
  function diff(...args: string[]) {
    const { status, stdout } = spawnSync(
      process.execPath,
      ["dist/cli.js", "diff", old, current, "--json", ...args],
      { encoding: "utf8" }
    )
    return { status, ...JSON.parse(stdout) }
  }
  const exact = diff("--check", "-o", heat, "--scene", file)
  assert.equal(exact.status, 1, exact.message)
  assert.deepEqual(exact.bounds, [14, 4, 4, 8])
  assert.equal(exact.changed, 32)
  assert.equal(exact.maxDelta, 2)
  assert.equal(exact.part.path, "Pixel")
  assert.match(exact.part.source, /screen\.ts:3:/)
  const data = readFileSync(heat)
  assert.equal(data.readUInt32BE(16), 24)
  const within = diff("--check", "--tolerance", "2")
  assert.equal(within.status, 0)
  assert.equal(within.bounds, null)
  assert.equal(within.changed, 0)
  assert.equal(within.maxDelta, 2)
  assert.match(diff("-o", old).message, /overwrite/)
  await graphic({ size: [12, 8] })
    .rect([4, 8])
    .render(current)
  assert.match(diff("-o", heat).message, /size/i)
  assert.ok(data.equals(readFileSync(heat)))
})
