import { Vector3 } from "@babylonjs/core/Maths/math.vector"

// Keep the imported, animated camera attached until a controller or the user
// takes over. The free view and recordings use the model's declared units.
export function navigation(camera, canvas, scene, options, draw) {
  const {
    walk,
    orbit,
    babylon: { meters },
  } = options
  const parent = camera.parent,
    offset = camera.position.clone()
  const rotation = camera.rotationQuaternion?.clone(),
    angles = camera.rotation.clone()
  const bounds = ["orthoTop", "orthoBottom", "orthoLeft", "orthoRight"]
  const initial = bounds.map(key => camera[key])
  const lens = camera.metadata?.gltf?.extras?.lichtkern ?? {}
  let focus,
    distance,
    index = 0,
    drag
  const vector = point => Vector3.FromArray(point).scale(meters)
  const point = world => world.scale(1 / meters).asArray()
  const at = x => (Array.isArray(x) ? x[Math.min(index, x.length - 1)] : x)

  function view() {
    camera.getViewMatrix(true)
    const from = camera.globalPosition.clone()
    const forward = camera.getForwardRay().direction
    const radius = distance ?? at(lens.distance) ?? at(lens.focus) ?? Math.max(from.length(), meters)
    return { from, forward, radius }
  }
  function pose() {
    const { from, forward, radius } = view()
    const to = from.add(forward.scale(radius))
    const projection =
      camera.mode === 1
        ? { ortho: (camera.orthoTop - camera.orthoBottom) / meters }
        : { fov: (camera.fov * 180) / Math.PI, aperture: (at(lens.aperture) ?? 0) / meters }
    return {
      from: point(from),
      to: point(to),
      focus: focus ?? (at(lens.focus) ?? radius) / meters,
      ...projection,
    }
  }
  function set(from, to) {
    camera.parent = null
    camera.position.copyFrom(from)
    camera.setTarget(to)
    distance = Vector3.Distance(from, to)
  }
  function reset() {
    camera.parent = parent
    camera.position.copyFrom(offset)
    if (rotation) camera.rotationQuaternion = rotation.clone()
    else camera.rotation.copyFrom(angles)
    if (camera.mode === 1) bounds.forEach((key, i) => (camera[key] = initial[i]))
    distance = focus = undefined
    draw()
  }
  function move(dt, keys) {
    if (!walk || !keys.size) return
    const x = Number(keys.has("KeyD")) - Number(keys.has("KeyA"))
    const y = Number(keys.has("KeyE")) - Number(keys.has("KeyQ"))
    const z = Number(keys.has("KeyW")) - Number(keys.has("KeyS"))
    if (!(x || y || z)) return
    const { from, forward, radius } = view()
    const speed = (keys.has("ShiftLeft") ? 5 : 1.9) * dt
    const step = new Vector3(-x * forward.z + z * forward.x, y, x * forward.x + z * forward.z)
      .normalize()
      .scale(speed)
    from.addInPlace(step)
    set(from, from.add(forward.scale(radius)))
  }

  if (walk || orbit) {
    canvas.addEventListener("contextmenu", e => e.preventDefault())
    canvas.addEventListener("pointerdown", e => {
      if (e.altKey || e.shiftKey) return
      const { from, forward, radius } = view()
      drag = {
        x: e.clientX,
        y: e.clientY,
        from,
        radius,
        target: from.add(forward.scale(radius)),
        yaw: Math.atan2(forward.x, -forward.z),
        pitch: Math.asin(forward.y),
      }
    })
    canvas.addEventListener("pointermove", e => {
      if (!drag || !e.buttons) return
      const sign = walk ? 1 : -1
      const yaw = drag.yaw + sign * (e.clientX - drag.x) * 0.006
      const pitch = Math.max(-1.56, Math.min(1.56, drag.pitch - sign * (e.clientY - drag.y) * 0.006))
      const dir = new Vector3(
        Math.sin(yaw) * Math.cos(pitch),
        Math.sin(pitch),
        -Math.cos(yaw) * Math.cos(pitch)
      )
      const v = dir.scale(drag.radius)
      if (walk) set(drag.from, drag.from.add(v))
      else set(drag.target.subtract(v), drag.target)
      draw()
    })
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"])
      canvas.addEventListener(type, () => {
        drag = undefined
      })
    canvas.addEventListener(
      "wheel",
      e => {
        e.preventDefault()
        const { from, forward, radius } = view()
        const zoom = Math.exp(Math.max(-1, Math.min(1, e.deltaY * 0.0015)))
        if (camera.mode === 1) {
          for (const key of bounds) camera[key] *= zoom
        } else {
          const to = from.add(forward.scale(radius))
          set(to.subtract(forward.scale(Math.max(camera.minZ * 2, radius * zoom))), to)
        }
        draw()
      },
      { passive: false }
    )
    addEventListener("keydown", e => {
      if (e.code === "KeyR" && !e.repeat && !e.metaKey && !e.ctrlKey) reset()
    })
  }
  return {
    pose,
    move,
    reset,
    frame(n) {
      index = Math.floor(n)
    },
    look(eye, target) {
      set(vector(eye), vector(target))
    },
    focus(value) {
      if (value !== undefined && !(Number.isFinite(value) && value > 0))
        throw Error("Use a positive focus distance")
      focus = value
    },
    focusAt(x, y) {
      const target = scene.pick(x, y)?.pickedPoint
      if (!target) return
      const { from, forward } = view()
      focus = Vector3.Dot(target.subtract(from), forward) / meters
      return focus
    },
  }
}
