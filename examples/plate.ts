import { model } from "lichtkern"

const row = { count: 3, offset: [30, 0, 0] } as const
export default model({ unit: "mm" }).box([100, 8, 40], {
  name: "Plate",
  bevel: 0.6,
  cut: tool => tool.cylinder(6, 12, { name: "Bore", x: -30, array: row }),
})
