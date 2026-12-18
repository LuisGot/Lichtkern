import { cloth, Mesh, model, ripples, type Play } from "lichtkern"

const sheet = new Mesh().surface([20, 20], (u, v) => [u * 2 - 1, 0.4 + v * 1.4, 0])
const flag = () => cloth(sheet, { pins: [420, 440] })
const pool = () => ripples([5, 4], { grid: [48, 36] })

export default model({ camera: { from: [2, 2.7, 5], to: [0, 0.8, 0] } })
  .mesh(pool().pose(), { name: "Pool", color: "#197681", roughness: 0.16 })
  .mesh(flag().pose(), { name: "Banner", color: "#ff522b" })

export const play: Play = ({ deform }) => {
  const water = pool(), fabric = flag()
  return ({ pointer, dt }) => {
    if (pointer.down) water.drop(pointer.x * 4 - 2, pointer.y * 3 - 1.5, 0.3, 0.15)
    water.step(dt)
    fabric.step(dt, [pointer.x * 8 - 4, 0, pointer.down ? 12 : 2])
    deform("Pool", water.positions)
    deform("Banner", fabric.positions)
  }
}
