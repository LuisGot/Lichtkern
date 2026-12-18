import { Color3 } from "@babylonjs/core/Maths/math.color"
import { Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector"
import { MirrorTexture } from "@babylonjs/core/Materials/Textures/mirrorTexture"
import { Plane } from "@babylonjs/core/Maths/math.plane"
import { Geometry } from "@babylonjs/core/Meshes/geometry"
import { Mesh } from "@babylonjs/core/Meshes/mesh"
import { VertexData } from "@babylonjs/core/Meshes/mesh.vertexData"
import { decode, hex } from "./scene.js"

function vertices(mesh, info) {
  const data = new VertexData()
  data.positions = new Float32Array(decode(mesh.positions).buffer)
  data.normals = new Float32Array(decode(mesh.normals).buffer)
  data.uvs = new Float32Array(decode(mesh.uv).buffer)
  data.indices = new Uint32Array(decode(mesh.indices).buffer)
  const n = data.positions.length / 3
  if (
    !Number.isInteger(n) ||
    !n ||
    data.normals.length !== n * 3 ||
    data.uvs.length !== n * 2 ||
    data.indices.length % 3 ||
    !data.indices.length ||
    data.indices.some(i => i >= n)
  )
    throw Error("Invalid geometry in edit")
  for (const array of [data.positions, data.normals, data.uvs])
    if (!array.every(Number.isFinite)) throw Error("Non-finite mesh coordinate")
  for (let i = 0; i < data.positions.length; i++) data.positions[i] *= info.meters
  return data
}

export function parts({ scene, paths, pathsByNode, shadows }, options) {
  const {
    size: [width, height],
    babylon: info,
  } = options
  const get = path => {
    const mesh = paths.get(path)
    if (!mesh) throw Error("Unknown part " + path)
    return mesh
  }
  const switches = new Map()
  for (const node of paths.values()) {
    const visible = node.metadata?.gltf?.extras?.lichtkernVisible
    if (visible === undefined) continue
    if (typeof visible === "object") {
      visible.changes = Float32Array.from(visible.changes)
      switches.set(node, visible)
    } else node.setEnabled(Number(visible) >= 0.5)
  }
  function visibility(frame) {
    if (!switches.size) return
    const time = Math.fround(frame / Math.fround(options.fps))
    for (const [node, { initial, changes }] of switches) {
      let lo = 0,
        hi = changes.length
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (changes[mid] <= time) lo = mid + 1
        else hi = mid
      }
      node.setEnabled(initial !== Boolean(lo & 1))
    }
  }
  const edited = new Map()
  let mirror
  // Keep the original transform, animation and instance batch. Only a surface
  // whose finish changes needs an independent draw with the same geometry.
  function localSurface(node) {
    if (edited.has(node)) return edited.get(node)
    const source = node.sourceMesh ?? node
    let target = node
    if (node.sourceMesh || node.instances?.length) {
      target = new Mesh(node.name + " surface", scene)
      source.geometry.applyToMesh(target)
      target.sideOrientation = source.sideOrientation
      target.parent = node
      target.receiveShadows = source.receiveShadows
      const path = pathsByNode.get(node)
      pathsByNode.set(target, path)
      mirror?.renderList.push(target)
      if (info.parts[path]?.castShadow !== false)
        for (const map of shadows) map.addShadowCaster(target, false)
      node.isVisible = false
    }
    if (target !== node || scene.meshes.some(m => m !== node && m.material === node.material))
      target.material = node.material.clone(node.name + " finish")
    edited.set(node, target)
    return target
  }
  const localMaterial = node => localSurface(node).material
  if (info.reflection && (info.reflection.strength ?? 1) > 0) {
    const level = (info.reflection.y ?? 0) * info.meters
    const surfaces = new Set()
    for (const node of paths.values())
      if (node.material) {
        node.computeWorldMatrix(true)
        const { maximumWorld: hi, minimumWorld: lo } = node.getBoundingInfo().boundingBox
        const span = Math.min(hi.x - lo.x, hi.z - lo.z)
        if (span > 0 && hi.y - lo.y < span * 0.1 && Math.abs(hi.y - level) < span * 0.0001) surfaces.add(node)
      }
    if (surfaces.size) {
      mirror = new MirrorTexture(
        "Plane",
        { width: Math.ceil(width / 2), height: Math.ceil(height / 2) },
        scene,
        true
      )
      mirror.mirrorPlane = new Plane(0, -1, 0, level)
      mirror.level = info.reflection.strength ?? 1
      for (const node of surfaces) localMaterial(node).reflectionTexture = mirror
      mirror.renderList = scene.meshes.filter(m => m.material && !surfaces.has(m) && !surfaces.has(m.parent))
    }
  }
  function paint(node, key, value) {
    if (!node.material) return
    const mat = localMaterial(node)
    if (key === "color") mat.albedoColor = Color3.FromHexString(hex(value)).toLinearSpace(true)
    else if (key === "emission") mat.albedoColor.scaleToRef(value, mat.emissiveColor)
    else mat[key] = value
  }
  const rad = Math.PI / 180,
    rotations = new Map()
  function orientation(node, path) {
    const saved = rotations.get(node)
    if (saved) return saved
    const initial = info.parts[path].rotation
    if (initial === null) {
      const { x, y, z, w } = node.rotationQuaternion ?? Quaternion.Identity()
      return {
        rx: Math.atan2(2 * (w * x + y * z), 1 - 2 * (x * x + y * y)),
        ry: Math.asin(Math.max(-1, Math.min(1, 2 * (w * y - z * x)))),
        rz: Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z)),
      }
    }
    // Keep the author's Euler branch across repeated turns past 90 degrees.
    const [x, y, z] = initial ?? [0, 0, 0]
    const angles = { rx: x * rad, ry: y * rad, rz: z * rad }
    rotations.set(node, angles)
    return angles
  }
  const xAxis = Vector3.Right(),
    yAxis = Vector3.Up(),
    zAxis = Vector3.Forward()
  const turn = Quaternion.Identity()
  function validate(node, path, key, value) {
    if (key === "color" && typeof value === "string" && /^#?(?:[a-f0-9]{3}){1,2}$/i.test(value)) return
    if (key === "visible" && typeof value === "boolean") return
    if (Number.isFinite(value)) {
      if (key === "x" || key === "y" || key === "z" || key === "rx" || key === "ry" || key === "rz") return
      if ((key === "scale" && value > 0) || (key === "emission" && value >= 0)) return
      if ((key === "roughness" || key === "metallic") && value >= 0 && value <= 1) return
      if (key === "morph" && node.morphTargetManager) return
    }
    throw Error("Invalid " + key + " on " + path)
  }
  function set(path, patch, checked = false) {
    const node = get(path)
    let angles
    for (const key in patch) {
      if (!Object.hasOwn(patch, key)) continue
      const value = patch[key]
      if (!checked) validate(node, path, key, value)
      if (key === "x" || key === "y" || key === "z") node.position[key] = value * info.meters
      else if (key === "visible") {
        switches.delete(node)
        node.setEnabled(value)
      } else if (key === "scale") node.scaling.setAll(value * (info.parts[path].conversion ?? 1))
      else if (key === "rx" || key === "ry" || key === "rz") {
        angles ??= orientation(node, path)
        angles[key] = value * rad
      } else if (["color", "metallic", "roughness", "emission"].includes(key)) {
        if (node.material) paint(node, key, value)
        else
          for (const child of node.getChildMeshes()) {
            if (paths.get(pathsByNode.get(child)) === child) paint(child, key, value)
          }
      } else if (key === "morph" && node.morphTargetManager) {
        const m = node.morphTargetManager
        for (let i = 0; i < m.numTargets; i++)
          m.getTarget(i).influence = Math.max(0, 1 - Math.abs(value - i - 1))
      } else throw Error("Unknown property " + key + " on " + path)
    }
    if (angles) {
      const q = (node.rotationQuaternion ??= Quaternion.Identity())
      Quaternion.RotationAxisToRef(zAxis, angles.rz, q)
      q.multiplyInPlace(Quaternion.RotationAxisToRef(yAxis, angles.ry, turn))
      q.multiplyInPlace(Quaternion.RotationAxisToRef(xAxis, angles.rx, turn))
    }
  }
  const surfaces = new WeakMap()
  function deform(path, positions) {
    const mesh = get(path)
    if (!info.parts[path].dynamic || positions.length !== 3 * mesh.getTotalVertices())
      throw Error("Invalid dynamic mesh " + path)
    const buffers = surfaces.get(mesh)
    const points = buffers?.points ?? new Float32Array(positions.length)
    const normals = buffers?.normals ?? new Float32Array(positions.length)
    for (let i = 0; i < points.length; i++) points[i] = positions[i] * info.meters
    VertexData.ComputeNormals(points, mesh.getIndices(), normals, { useRightHandedSystem: true })
    if (buffers) {
      mesh.updateVerticesData("position", points, true)
      mesh.updateVerticesData("normal", normals)
    } else {
      mesh.setVerticesData("position", points, true)
      mesh.setVerticesData("normal", normals, true)
      surfaces.set(mesh, { points, normals })
    }
  }
  const vector = v => Vector3.FromArray(v).scale(info.meters)
  function light(index, { position, to, power }) {
    const light = scene.getLightByName("Light " + (index + 1))
    if (!light) throw Error("Unknown light " + index)
    if (position) light.parent.position.copyFrom(vector(position))
    if (to) {
      light.parent.rotationQuaternion = Quaternion.Identity()
      light.direction = vector(to).subtract(light.parent.position).normalize()
    }
    if (power !== undefined) light.intensity = power * info.meters ** 2
  }

  function edit({ parts = {}, lights = {}, geometry = {} }) {
    for (const [path, patch] of Object.entries(parts)) {
      const node = get(path)
      for (const [key, value] of Object.entries(patch)) validate(node, path, key, value)
    }
    for (const [index, patch] of Object.entries(lights)) {
      if (!scene.getLightByName("Light " + (Number(index) + 1))) throw Error("Unknown light " + index)
      for (const [key, value] of Object.entries(patch)) {
        if (
          key === "power"
            ? !Number.isFinite(value) || value < 0
            : !["position", "to"].includes(key) ||
              !Array.isArray(value) ||
              value.length !== 3 ||
              !value.every(Number.isFinite)
        )
          throw Error("Invalid " + key + " on light " + index)
      }
    }
    const changed = Object.entries(geometry).map(([path, mesh]) => {
      const node = get(path)
      if (!node.material || node.morphTargetManager || info.parts[path].dynamic)
        throw Error("Expected a rigid mesh for " + path)
      return [node, vertices(mesh, info)]
    })
    for (const [node, data] of changed) {
      const target = localSurface(node)
      const previous = target.geometry
      new Geometry(Geometry.RandomId(), scene, data, false, target)
      if (!previous.meshes.length) previous.dispose()
    }
    for (const path of Object.keys(parts)) set(path, parts[path], true)
    for (const i of Object.keys(lights)) light(Number(i), lights[i])
  }
  function origin(path) {
    const { source = null, overrides } = info.parts[path] ?? {}
    return { path, source, ...(overrides && { overrides }) }
  }
  function describe(path, node) {
    const m = edited.get(node) ?? node
    const mat = m.material
    const xyz = node.position.scale(1 / info.meters)
    return {
      ...origin(path),
      unit: info.parts[path]?.unit ?? info.unit,
      local: { x: xyz.x, y: xyz.y, z: xyz.z },
      visible: m.isEnabled() && m.isVisible,
      triangles: m.getTotalIndices() / 3,
      material: mat && {
        color: mat.albedoColor.toGammaSpace(true).toHexString().toLowerCase(),
        unlit: mat.unlit,
        metallic: mat.metallic,
        roughness: mat.roughness,
        opacity: mat.alpha,
      },
    }
  }
  function find(text = "") {
    const query = text.toLowerCase(),
      matches = []
    for (const [path, node] of paths)
      if (node.material && path.toLowerCase().includes(query)) matches.push(describe(path, node))
    return matches
  }
  function pick(x, y) {
    const hit = info.flat
      ? scene
          .multiPick(x, y)
          ?.sort((a, b) => b.pickedMesh.alphaIndex - a.pickedMesh.alphaIndex)
          .find(h => h.pickedMesh.material?.alpha > 0)
      : scene.pick(x, y)
    const path = pathsByNode.get(hit?.pickedMesh)
    if (!path) return
    const point = hit.pickedPoint.scale(1 / info.meters).asArray()
    return { ...origin(path), unit: info.unit, hit: point }
  }
  return { vector, find, pick, set, edit, deform, light, visibility }
}
