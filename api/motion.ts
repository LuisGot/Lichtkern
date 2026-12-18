export type Vec2 = readonly [number, number]
export type Vec3 = readonly [number, number, number]
export type Value = number | Track | ((seconds: number, frame: number) => number)
export type Track = {
  keys: readonly (readonly [seconds: number, value: number])[]
  ease: "linear" | "smooth" | "step" | "cubic"
}

type PointKeys = readonly (readonly [seconds: number, position: Vec3])[]
export function keys(points: Track["keys"], ease?: Track["ease"]): Track
export function keys(points: PointKeys, ease?: Track["ease"]): [Track, Track, Track]
export function keys(
  points: Track["keys"] | PointKeys,
  ease: Track["ease"] = "linear"
): Track | [Track, Track, Track] {
  if (points.length < 2 || points.some(([time], i) => i && time <= points[i - 1][0]))
    throw Error("Provide two or more keyframes in increasing time order")
  if (typeof points[0][1] === "number") return { keys: points as Track["keys"], ease }
  const axis = (i: number): Track => ({
    keys: (points as PointKeys).map(([time, value]) => [time, value[i]]),
    ease,
  })
  return [axis(0), axis(1), axis(2)]
}

export function smooth(from: number, to: number, { at = 0, duration = 1 } = {}) {
  return keys(
    [
      [at, from],
      [at + duration, to],
    ],
    "smooth"
  )
}

export type Transform = {
  x?: Value
  y?: Value
  z?: Value
  /** Degrees about local axes, applied in X, Y, Z order. */
  rx?: Value
  ry?: Value
  rz?: Value
  scale?: Value | Position
  /** False or a value below 0.5 hides the whole branch, including shadows. */
  visible?: boolean | Value | ((seconds: number, frame: number) => boolean)
  /** Fractional pose index on a morphing mesh. */
  morph?: Value
}

export type Point = readonly [Value, Value, Value]
export type Position = Point | ((seconds: number, frame: number) => Vec3)
export type Camera = {
  from?: Position
  to?: Position | { yaw: Value; pitch: Value; distance: Value }
  /** Vertical field of view in degrees. */
  fov?: Value
  /** Entrance pupil diameter, in scene units. Zero gives a pinhole camera. */
  aperture?: Value
  /** Focus distance along the viewing direction. Defaults to the target. */
  focus?: Value
  /** Set a view height in scene units to use orthographic projection. */
  ortho?: Value
}

/** Interpolate position, viewing angles and focus distance through timed camera poses. */
export function cameraPath(
  poses: readonly (readonly [seconds: number, from: Vec3, to: Vec3])[],
  ease: Track["ease"] = "cubic"
): Camera {
  const from = keys(
    poses.map(([t, eye]) => [t, eye] as const),
    ease
  )
  let previous = 0
  const angles = poses.map(([t, eye, target]) => {
    const [x, y, z] = target.map((value, i) => value - eye[i])
    const horizontal = Math.hypot(x, z)
    const distance = Math.hypot(horizontal, y)
    if (!distance) throw Error("Camera position and target must differ at " + t)
    let yaw = horizontal ? (Math.atan2(-x, -z) * 180) / Math.PI : previous
    yaw += 360 * Math.round((previous - yaw) / 360)
    previous = yaw
    const pitch = (Math.atan2(y, horizontal) * 180) / Math.PI
    return [t, [yaw, pitch, distance]] as const
  })
  const [yaw, pitch, distance] = keys(angles, ease)
  return { from, to: { yaw, pitch, distance } }
}
