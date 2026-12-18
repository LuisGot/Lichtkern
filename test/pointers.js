import { AnimationMixer, InterpolateDiscrete, NumberKeyframeTrack } from "three"
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js"

export async function threeAnimation(bytes) {
  const gltf = await new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, "")
  await propertyTracks(gltf)
  const mixer = new AnimationMixer(gltf.scene)
  mixer.clipAction(gltf.animations[0]).play()
  return { gltf, mixer }
}

// GLTFLoader skips extension channels. Bind the properties emitted by our
// exporter to the same clip, including distinct runtime copies of a material.
async function propertyTracks({ parser, animations, scene }) {
  const { json, associations } = parser
  if (!json.extensionsUsed?.includes("KHR_animation_pointer")) return
  const materials = new Map(),
    lights = new Map(),
    cameras = new Map()
  scene.traverse(object => {
    const node = json.nodes[associations.get(object)?.nodes]
    if (object.isCamera) cameras.set(node.camera, object)
    if (object.isLight) lights.set(node.extensions.KHR_lights_punctual.light, object)
    if (object.isMesh) {
      const index = associations.get(object.material).materials
      if (!materials.has(index)) materials.set(index, new Map())
      materials.get(index).set(object.material, object)
    }
  })
  const clip = animations[0],
    source = json.animations[0]
  for (const { target, sampler } of source.channels) {
    const path = target.extensions?.KHR_animation_pointer?.pointer
    if (!path) continue
    const { input, output, interpolation } = source.samplers[sampler]
    const times = (await parser.getDependency("accessor", input)).array
    const values = (await parser.getDependency("accessor", output)).array
    const bind = (object, name, data = values) =>
      clip.tracks.push(
        new NumberKeyframeTrack(
          object.uuid + "." + name,
          times,
          data,
          interpolation === "STEP" ? InterpolateDiscrete : undefined
        )
      )
    const parts = path.split("/"),
      field = parts.at(-1),
      id = Number(parts[2])
    if (parts[1] === "materials") {
      const attr = {
        roughnessFactor: "roughness",
        metallicFactor: "metalness",
        baseColorFactor: "opacity",
        emissiveStrength: "emissiveIntensity",
      }[field]
      const data = field === "baseColorFactor" ? values.filter((_, i) => i % 4 === 3) : values
      for (const mesh of materials.get(id).values()) bind(mesh, "material." + attr, data)
    } else if (parts[1] === "cameras") {
      const camera = cameras.get(id)
      if (field === "yfov")
        bind(
          camera,
          "fov",
          values.map(x => (x * 180) / Math.PI)
        )
      else {
        bind(camera, field === "xmag" ? "right" : "top")
        bind(
          camera,
          field === "xmag" ? "left" : "bottom",
          values.map(x => -x)
        )
      }
    } else if (field === "intensity") bind(lights.get(Number(parts[4])), "intensity")
  }
  clip.resetDuration()
}
