import { CreateLathe } from "@babylonjs/core/Meshes/Builders/latheBuilder"
import { Vector3 } from "@babylonjs/core/Maths/math.vector"
import { PBRMaterial } from "@babylonjs/core/Materials/PBR/pbrMaterial"
import { ShadowGenerator } from "@babylonjs/core/Lights/Shadows/shadowGenerator"
import { Color3 } from "@babylonjs/core/Maths/math.color"

export function lightScene(scene, info, camera, pathsByNode, background) {
  const sun = scene.getLightByName("Sun")
  const shadows = []
  const bounds = (info.studio || info.lights.some(l => l.shadow)) && scene.getWorldExtends(m => !!m.material)
  const center = bounds && bounds.min.add(bounds.max).scale(0.5)
  const extent = bounds && (bounds.max.subtract(bounds.min).length() || info.meters)
  if (sun) {
    // A GLB perspective camera can have an infinite far plane.
    sun.autoCalcShadowZBounds = !info.studio
    const map = new ShadowGenerator(1024, sun)
    map.usePercentageCloserFiltering = true
    shadows.push(map)
  }
  for (const [i, source] of info.lights.entries()) {
    const light = scene.getLightByName("Light " + (i + 1))
    if (!light) continue
    const area = source.area
    if (area) {
      // Preserve the on-axis flux of a Lambertian emitter (P/π instead of P/4π).
      light.diffuse.scaleInPlace(4)
      light.specular.scaleInPlace(4)
      light.radius = info.meters * Math.sqrt((area[0] * area[1]) / Math.PI)
    } else light.radius = info.meters * source.radius
    if (!source.shadow) continue
    const distance = Vector3.Distance(light.parent.getAbsolutePosition(), center)
    light.shadowMinZ = extent / 100
    light.shadowMaxZ = distance + 4 * extent
    const map = new ShadowGenerator(1024, light)
    if (area) {
      // Use the apparent diameter of the panel in the projected cone.
      const width = Math.tan(light.angle / 2) * Math.max(distance, light.shadowMinZ)
      map.useContactHardeningShadow = true
      map.filteringQuality = ShadowGenerator.QUALITY_MEDIUM
      map.contactHardeningLightSizeUVRatio = Math.min(0.2, light.radius / width)
      map.normalBias = extent / 400
      map.bias = 0.00038
    } else if (!light.needCube()) map.usePercentageCloserFiltering = true
    shadows.push(map)
  }
  if (shadows.length) {
    for (const mesh of scene.meshes) {
      if (!mesh.material) continue
      if (!mesh.sourceMesh) mesh.receiveShadows = true
      if (info.parts[pathsByNode.get(mesh)]?.castShadow !== false)
        for (const map of shadows) map.addShadowCaster(mesh, false)
    }
  }
  if (info.studio) {
    const { min, max } = bounds
    const level = info.studio.y === undefined ? min.y : info.studio.y * info.meters
    if (sun) {
      // The floor receives shadows but lies outside the casters' depth range.
      const depth = 2 * Math.max(min.length(), max.length(), Math.abs(level), extent) || 1
      sun.shadowMinZ = -depth
      sun.shadowMaxZ = depth
    }
    if (camera.mode === 0) {
      // Preserve thin labels at product-shot distances. Retreat to the original
      // near plane as the lens approaches the model, including during an orbit.
      const near = camera.minZ
      scene.onBeforeRenderObservable.add(() => {
        camera.getViewMatrix()
        const gap = Vector3.Distance(camera.globalPosition, center) - extent / 2
        camera.minZ = Math.max(near, Math.min(gap / 10, extent / 50))
      })
    }
    // A circular sweep keeps the horizon seamless through a full orbit.
    const shape = [Vector3.Zero()]
    for (let i = 0; i <= 24; i++) {
      const a = (i * Math.PI) / 48
      shape.push(new Vector3((1 + Math.sin(a)) * extent, (1 - Math.cos(a)) * extent, 0))
    }
    shape.push(new Vector3(2 * extent, 8 * extent, 0))
    const floor = CreateLathe("Studio Floor", { shape: shape.reverse() }, scene)
    floor.position.set(center.x, level, center.z)
    floor.receiveShadows = true
    floor.isPickable = false
    const mat = (floor.material = new PBRMaterial("Backdrop", scene))
    mat.maxSimultaneousLights = Math.max(mat.maxSimultaneousLights, scene.lights.length)
    mat.albedoColor = Color3.FromHexString(background).toLinearSpace()
    mat.roughness = 0.83
    mat.metallic = 0
  }
  return shadows
}
