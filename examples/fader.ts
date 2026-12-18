import { model, metal, smooth } from "lichtkern"

export default model({ unit: "mm", duration: 2 })
  .box([70, 124, 10], { name: "Body", bevel: 3, material: metal() })
  .box([6, 74, 1], { name: "Rail", z: 5.5, color: "#101214", bevel: 0.5 })
  .box([25, 14, 8], { name: "Knob", z: 10, bevel: 1.5, y: smooth(-29, 29, { at: 0.4, duration: 0.6 }) })
