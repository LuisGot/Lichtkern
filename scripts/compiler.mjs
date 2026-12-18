import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, join } from "node:path"

// Panic locations survive release builds.
const home = homedir()
const flags = process.env.CARGO_ENCODED_RUSTFLAGS?.split("\x1f") ?? process.env.RUSTFLAGS?.split(/\s+/) ?? []
for (const [prefix, alias] of [
  [home, "~"],
  [process.env.CARGO_HOME, "cargo"],
  [process.env.RUSTUP_HOME, "rustup"],
]) {
  if (prefix) flags.push("--remap-path-prefix=" + prefix + "=" + alias)
}

const options = {
  stdio: "inherit",
  env: {
    ...process.env,
    PATH: process.env.PATH + delimiter + join(home, ".cargo", "bin"),
    CARGO_ENCODED_RUSTFLAGS: flags.filter(Boolean).join("\x1f"),
  },
}
const folder = process.env.CARGO_TARGET_DIR ?? "build"

const target = "wasm32-unknown-unknown"
const library =
  { darwin: "liblichtkern_core.dylib", win32: "lichtkern_core.dll" }[process.platform] ??
  "liblichtkern_core.so"

// Mach-O records the absolute build path as the dylib ID unless set explicitly.
const native =
  process.platform === "darwin"
    ? ["rustc", "--locked", "--release", "--lib", "--", "-C", "link-arg=-Wl,-install_name,@rpath/core.node"]
    : ["build", "--locked", "--release"]
execFileSync("cargo", native, options)
mkdirSync("dist", { recursive: true })
copyFileSync(join(folder, "release", library), `dist/${process.platform}-${process.arch}.node`)
if (import.meta.main && process.argv[2] === "--native-only") process.exit(0)

execFileSync("cargo", ["build", "--locked", "--profile", "wasm", "--target", target], options)
execFileSync(
  "wasm-bindgen",
  [
    "--target",
    "web",
    "--remove-name-section",
    "--remove-producers-section",
    "--out-name",
    "core",
    "--out-dir",
    "dist/wasm",
    join(folder, target, "wasm", "lichtkern_core.wasm"),
  ],
  options
)

copyFileSync("browser/kernel.js", "dist/wasm/kernel.js")
