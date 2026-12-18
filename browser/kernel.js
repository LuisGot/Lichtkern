import * as core from "./core.js"
import bytes from "./core_bg.wasm"

export function kernel() {
  core.initSync({ module: bytes })
  return core
}
