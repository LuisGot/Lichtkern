import { lightScene } from "./lighting.js"
import { Scene } from "@babylonjs/core/scene"
import { GlowLayer } from "@babylonjs/core/Layers/glowLayer"
import { Color3, Color4 } from "@babylonjs/core/Maths/math.color"
import { SceneLoader, AppendSceneAsync } from "@babylonjs/core/Loading/sceneLoader"
import { HDRCubeTexture } from "@babylonjs/core/Materials/Textures/hdrCubeTexture"
import { ImageProcessingConfiguration } from "@babylonjs/core/Materials/imageProcessingConfiguration"
import "@babylonjs/core/Culling/ray"
import "@babylonjs/core/Animations/animatable"
import "@babylonjs/loaders/glTF/2.0/glTFLoader"
import "@babylonjs/loaders/glTF/2.0/Extensions/ExtrasAsMetadata"
import "@babylonjs/loaders/glTF/2.0/Extensions/KHR_lights_punctual"
import "@babylonjs/loaders/glTF/2.0/Extensions/KHR_animation_pointer"
import "@babylonjs/loaders/glTF/2.0/Extensions/KHR_materials_emissive_strength"
import "@babylonjs/loaders/glTF/2.0/Extensions/KHR_materials_unlit"
import "@babylonjs/loaders/glTF/2.0/Extensions/KHR_materials_ior"
import "@babylonjs/loaders/glTF/2.0/Extensions/KHR_materials_clearcoat"
import "@babylonjs/loaders/glTF/2.0/Extensions/KHR_materials_transmission"
import "@babylonjs/loaders/glTF/2.0/Extensions/KHR_materials_volume"

// An offline high-dynamic-range studio with two soft boxes and narrow edge lights.
function studio() {
  const width = 256,
    height = 128,
    bytes = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const panel = (a, b, w, h) => Math.exp(-(((x / width - a) / w) ** 8 + ((y / height - b) / h) ** 8))
      const v =
        0.024 +
        0.18 * (1 - y / height) +
        3.6 * panel(0.21, 0.32, 0.1, 0.11) +
        1.2 * panel(0.7, 0.44, 0.078, 0.28) +
        4 * panel(0.86, 0.64, 0.035, 0.28) +
        1.1 * panel(0.06, 0.64, 0.009, 0.35) +
        0.63 * panel(0.39, 0.17, 0.17, 0.06)
      const e = Math.ceil(Math.log2(v)),
        m = Math.min(255, Math.round((255 * v) / 2 ** e))
      bytes.set([Math.round(m * 0.95), Math.round(m * 0.98), m, e + 128], (y * width + x) * 4)
    }
  return URL.createObjectURL(new Blob(["#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 128 +X 256\n", bytes]))
}
export function hex(color) {
  const value = color.replace(/^#/, "")
  return "#" + (value.length === 3 ? value.replace(/./g, "$&$&") : value)
}
export function decode(base64) {
  return typeof Uint8Array.fromBase64 === "function"
    ? Uint8Array.fromBase64(base64)
    : Uint8Array.from(atob(base64), c => c.charCodeAt(0))
}

export async function load(engine, options) {
  const { fps, babylon: info } = options
  const scene = new Scene(engine)
  scene.useRightHandedSystem = true
  scene.skipPointerMovePicking = true
  const background = info.background
  scene.clearColor =
    background === "transparent"
      ? new Color4(0, 0, 0, 0)
      : Color4.FromHexString(
          (!background || background === "studio"
            ? "#222630"
            : background === "sky"
              ? "#a4c7e5"
              : hex(background)) + "ff"
        )

  const env = info.flat ? undefined : studio()
  if (env) {
    scene.environmentTexture = new HDRCubeTexture(env, scene, 64, false, true, false, true)
    scene.environmentIntensity = 0.85 * info.ambient
    const processing = scene.imageProcessingConfiguration
    processing.toneMappingEnabled = true
    processing.toneMappingType = ImageProcessingConfiguration.TONEMAPPING_ACES
    processing.exposure = 2 ** info.exposure
    if (info.contrast) processing.contrast = info.contrast === "low" ? 0.8 : 1.2
  }
  const data = document.querySelector("#scene")
  const bytes = decode(data.textContent)
  data.remove()
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))
  const glb = new Uint8Array(await new Response(stream).arrayBuffer())
  SceneLoader.ShowLoadingScreen = false
  await AppendSceneAsync(glb, scene, {
    pluginExtension: ".glb",
    pluginOptions: { gltf: { targetFps: fps, createInstances: !info.flat } },
  })
  const camera = (scene.activeCamera = scene.cameras[0])
  if (!camera) throw Error("The model has no render camera")
  // Volume attenuation can disable instancing for the whole GLB. Recover
  // only opaque, identical rigid meshes and leave glass and morphs alone.
  const batches = new Map()
  const animated = new Set(scene.animationGroups.flatMap(g => g.targetedAnimations.map(a => a.target)))
  if (!info.flat)
    for (const node of [...scene.meshes]) {
      const meta = node.metadata?.gltf?.extras,
        id = meta?.lichtkernMesh
      if (
        id === undefined ||
        node.sourceMesh ||
        node.morphTargetManager ||
        animated.has(node) ||
        node.material.subSurface?.isRefractionEnabled ||
        node.material.needAlphaBlending() ||
        info.parts[meta.lichtkernPath]?.dynamic ||
        node.getChildren().length
      )
        continue
      const master = batches.get(id)
      if (!master) {
        batches.set(id, node)
        continue
      }
      const instance = master.createInstance(node.name)
      instance.parent = node.parent
      instance.position.copyFrom(node.position)
      instance.scaling.copyFrom(node.scaling)
      instance.rotationQuaternion = node.rotationQuaternion?.clone() ?? null
      instance.metadata = node.metadata
      node.dispose(true, false)
    }
  const paths = new Map(),
    pathsByNode = new Map()
  for (const node of [...scene.meshes, ...scene.transformNodes]) {
    const path = node.metadata?.gltf?.extras?.lichtkernPath
    if (!path) continue
    paths.set(path, node)
    pathsByNode.set(node, path)
  }

  if (info.flat) {
    let order = 0
    for (const name of Object.keys(info.parts)) {
      const node = paths.get(name)
      if (!node?.material) continue
      node.alphaIndex = order++
      node.material.transparencyMode = 2
      node.material.disableDepthWrite = true
    }
  }
  if (info.fog) {
    scene.fogMode = Scene.FOGMODE_EXP
    scene.fogDensity = info.fog.density / info.meters
    scene.fogColor = Color3.FromHexString(hex(info.fog.color ?? "#c6d6e4")).toLinearSpace()
  }
  const shadows = lightScene(scene, info, camera, pathsByNode, hex(background ?? "#000"))
  if (info.bloom && !info.flat) {
    const glow = new GlowLayer("Bloom", scene, { mainTextureRatio: 0.5, blurKernelSize: 32 })
    glow.intensity = info.bloom
  }
  const tracks = scene.animationGroups
  for (const group of tracks) group.pause()
  return { scene, env, camera, shadows, paths, pathsByNode, tracks }
}
