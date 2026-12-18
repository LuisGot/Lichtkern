import { WebGPUEngine } from "@babylonjs/core/Engines/webgpuEngine"
import { Engine } from "@babylonjs/core/Engines/engine"
import { Matrix, Vector3 } from "@babylonjs/core/Maths/math.vector"
import { load } from "./scene.js"
import { parts } from "./parts.js"
import { navigation } from "./navigation.js"
import { controls, keyText } from "../api/input.ts"
import { pad as samplePad, record } from "./take.js"

let canvas = document.querySelector("canvas")
const status = document.querySelector("output")
const options = JSON.parse(document.querySelector("#settings").textContent)
const {
  fps,
  frames,
  size: [width, height],
  babylon: info,
} = options
const flags = new Set(location.hash.slice(1).split(","))
async function start() {
  // A browser can expose navigator.gpu without an available adapter.
  if (flags.has("webgl") || !(await WebGPUEngine.IsSupportedAsync)) return player(new Engine(canvas, true))
  let engine
  try {
    engine = new WebGPUEngine(canvas, { antialias: true, enableAllFeatures: false })
    await engine.initAsync()
    // WebGPU can report a failed transfer buffer after device creation. Wait
    // for the initial commands before consuming the scene or starting input.
    const device = engine._device
    const fault = Promise.withResolvers()
    let failure
    const fail = ({ message }) => {
      failure ??= Error("WebGPU failed: " + message)
      fault.reject(failure)
    }
    const onError = ({ error }) => fail(error)
    device.addEventListener("uncapturederror", onError)
    device.lost.then(fail)
    await Promise.race([fault.promise, device.queue.onSubmittedWorkDone()])

    // Once a controller is running we must never start it twice. Propagate
    // late failures even if Babylon is still waiting for shader compilation.
    async function finish() {
      await engine._device.queue.onSubmittedWorkDone()
      if (failure) throw failure
    }
    return Promise.race([fault.promise, player(engine, finish)]).finally(() => {
      // A submitted frame can still report an error before we read its pixels.
      if (!flags.has("capture")) device.removeEventListener("uncapturederror", onError)
    })
  } catch (error) {
    engine?.dispose()
    console.warn("Falling back to WebGL 2", error)
    const fresh = canvas.cloneNode()
    canvas.replaceWith(fresh)
    canvas = fresh
    return player(new Engine(canvas, true))
  }
}

async function player(engine, finish = async () => engine._gl.finish()) {
  engine.setSize(width, height)

  const loaded = await load(engine, options)
  const { scene, env, camera, tracks } = loaded
  const { vector, pick, find, set, edit, deform, light, visibility } = parts(loaded, options)
  const nav = navigation(camera, canvas, scene, options, draw)
  const { look } = nav
  const input = controls(),
    update = globalThis.lichtkernPlay?.({ canvas, set, deform, look, light })
  const recording = (update || options.walk) && flags.has("record")
  const capture = flags.has("capture")
  let clock = recording || capture ? 0 : options.frame / fps,
    raf = 0,
    last,
    pose,
    take
  function sample(frame) {
    nav.frame(frame)
    if (frame !== pose) {
      for (const group of tracks) group.goToFrame(frame)
      visibility(frame)
    }
    pose = frame
  }
  function draw() {
    engine.beginFrame()
    scene.render()
    engine.endFrame()
  }
  // Read the render target directly. Some Linux adapters return a transparent
  // image when a WebGPU canvas is copied through the browser compositor.
  async function pixels(x, y, w, h) {
    const bytes = await engine.readPixels(x, engine.isWebGPU ? y : height - y - h, w, h)
    if (bytes.byteLength !== 4 * w * h) throw Error("Could not read the rendered frame")
    if (engine.isWebGPU && navigator.gpu.getPreferredCanvasFormat() === "bgra8unorm") {
      for (let i = 0; i < bytes.length; i += 4) {
        const blue = bytes[i]
        bytes[i] = bytes[i + 2]
        bytes[i + 2] = blue
      }
    }
    return bytes
  }
  function render(frame, cameraPose) {
    sample(frame)
    if (cameraPose) look(cameraPose.slice(0, 3), cameraPose.slice(3, 6))
    draw()
  }
  function step(dt, pad = {}, time = clock + dt) {
    clock = time
    // A take can outlast the authored animation. Match replay's final key
    // while continuing to deliver controller time and input.
    sample(recording || capture ? Math.min(clock * fps, frames) : (clock * fps) % frames)
    const active = update?.(input(clock, dt, pad))
    if (capture && pad.camera) look(pad.camera.from, pad.camera.to)
    else if (options.walk) nav.move(dt, pad.keys instanceof Set ? pad.keys : new Set(pad.keys))
    draw()
    return active
  }
  const held = new Set(),
    pointer = { x: 0.5, y: 0.5, down: false }
  let presses = [],
    text = "",
    idle = false
  function tick(now) {
    if (take) {
      const period = 1000 / fps
      if (last !== undefined && now + 0.1 < last + period) {
        raf = requestAnimationFrame(tick)
        return
      }
      last = last === undefined ? now : Math.max(last + period, now - period)
      const frame = samplePad(held, presses, text, pointer)
      step(1 / fps, frame, take.frames.length / fps)
      if (options.walk) frame.camera = nav.pose()
      take.frames.push(frame)
    } else {
      const active = step(last === undefined ? 0 : Math.min((now - last) / 1000, 0.1), {
        keys: held,
        presses,
        pointer,
        text,
      })
      last = now
      if (active === false) {
        stop()
        idle = true
      }
    }
    presses = []
    text = ""
    if (idle) return
    raf = requestAnimationFrame(tick)
  }
  function stop() {
    cancelAnimationFrame(raf)
    raf = 0
    last = undefined
    idle = false
  }
  function play() {
    idle = false
    if (!raf) raf = requestAnimationFrame(tick)
  }
  function wake() {
    if (idle) play()
  }
  function project(p) {
    const v = Vector3.Project(
      vector(p),
      Matrix.IdentityReadOnly,
      scene.getTransformMatrix(),
      camera.viewport.toGlobal(width, height)
    )
    return v.z >= 0 && v.z <= 1 ? [v.x, v.y] : null
  }
  addEventListener("keydown", e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return
    if (e.code === "Space" && !update && !e.repeat) return raf ? stop() : play()
    if (options.walk && !raf && ["KeyW", "KeyS", "KeyD", "KeyA", "KeyQ", "KeyE"].includes(e.code)) play()
    if (!e.repeat) presses.push({ code: e.code, key: e.key })
    text += keyText(e.key)
    held.add(e.code)
    wake()
  })
  addEventListener("keyup", e => {
    held.delete(e.code)
    wake()
  })
  addEventListener("blur", () => {
    held.clear()
    pointer.down = false
    presses = []
    text = ""
    wake()
  })
  for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel"])
    canvas.addEventListener(type, e => {
      const rect = canvas.getBoundingClientRect(),
        scale = Math.min(rect.width / width, rect.height / height)
      pointer.x = 0.5 + (e.clientX - rect.x - rect.width / 2) / (width * scale)
      pointer.y = 0.5 + (e.clientY - rect.y - rect.height / 2) / (height * scale)
      if (type === "pointerdown") {
        canvas.setPointerCapture(e.pointerId)
        pointer.down = true
        if (e.shiftKey) {
          const d = nav.focusAt(pointer.x * width, pointer.y * height)
          status.dataset.pick = ""
          status.textContent = d ? "Focus · " + Number(d.toPrecision(4)) + " " + info.unit : ""
        } else if (e.altKey) {
          status.dataset.pick = ""
          const part = pick(pointer.x * width, pointer.y * height)
          status.textContent = part ? [part.path, part.source].filter(Boolean).join(" · ") : ""
        }
      } else if (type !== "pointermove") pointer.down = false
      wake()
    })
  sample(clock * fps)
  // An offline capture supplies the first pad, including presses at time zero.
  if (!capture) update?.(input(clock, 0, {}))
  // Include reflection targets so the first capture has the same shaders as playback.
  await scene.whenReadyAsync(true)
  if (env) URL.revokeObjectURL(env)
  draw()
  if (capture) {
    // Settle render targets and text before the first input. Advancing the
    // controller here would consume presses at time zero twice.
    await finish()
    draw()
    await Promise.all([document.fonts.ready, finish()])
  }
  status.textContent = ""
  if (recording) {
    record(
      options.walk ? "camera" : "input",
      fps,
      () => {
        held.clear()
        presses = []
        text = ""
        take = { fps, frames: [options.walk ? { camera: nav.pose() } : {}] }
        canvas.focus()
        play()
      },
      () => {
        stop()
        if (options.walk) take.frames.at(-1).camera = nav.pose()
        return take
      }
    )
  } else {
    if (update || options.walk)
      addEventListener("hashchange", () => {
        if (location.hash === "#record") location.reload()
      })
    if (!flags.has("paused") && (update || tracks.length)) play()
  }
  return {
    scene,
    engine,
    options,
    canvas,
    render,
    step,
    play,
    stop,
    pick,
    project,
    camera: nav.pose,
    focus: nav.focus,
    reset: nav.reset,

    find,
    set(path, patch) {
      edit({ parts: { [path]: patch } })
      draw()
    },
    edit(patch) {
      edit(patch)
      draw()
    },
    deform(path, positions) {
      deform(path, positions)
      draw()
    },
    async inspect(x, y, changes) {
      if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= width || y >= height)
        throw Error("Pick a pixel inside the frame")
      if (changes) edit(changes)
      draw()
      return { at: [x, y], part: pick(x, y) ?? null, rgba: Array.from(await pixels(x, y, 1, 1)) }
    },
    async capture() {
      draw()
      if (!engine.isWebGPU)
        return new Promise((resolve, reject) =>
          canvas.toBlob(b => (b ? resolve(b) : reject(Error("Capture failed"))))
        )
      const rgba = await pixels(0, 0, width, height)
      const output = new OffscreenCanvas(width, height)
      output
        .getContext("2d")
        .putImageData(
          new ImageData(new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength), width, height),
          0,
          0
        )
      return output.convertToBlob()
    },
    finish,
  }
}
window.lichtkern = start()
window.lichtkern.catch(e => {
  status.textContent = e.message
})
