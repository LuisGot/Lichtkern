import { model, metal, smooth } from "lichtkern"

const scene = model({ unit: "mm", duration: 1 })
const control = scene.group("Control", { x: 2 })
control.box([20, 40, 4], { name: "Base", material: metal() })
control.box([10, 4, 4], { name: "Knob", z: 4, y: smooth(-15, 15, { duration: 0.5 }) })
export default scene
