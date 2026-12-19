![Lichtkern](guide/art/lichtkern.png)

**One TypeScript scene for games, motion graphics, films and editable 3D models.**

Play offline in Babylon.js. Record a take and render it in Blender. Give agents part names and source locations as JSON.

[npm](https://www.npmjs.com/package/lichtkern) · [Examples](examples) · [Guide](guide/README.md#modeling) · [Build from source](guide/README.md#setup) · [MIT](LICENSE)

```sh
npm install lichtkern
```

## Animate a slider

Save as `scene.mts` (Node.js 24+).

```ts
import { metal, model, smooth } from "lichtkern"

export default model({ unit: "mm", duration: 2 })
  .rect([70, 124], { name: "Body", depth: 10, bevel: 3, material: metal() })
  .box([6, 74, 1], { name: "Rail", z: 5.5, color: "#101214" })
  .rect([25, 14], { name: "Knob", depth: 8, bevel: 1.5, y: smooth(-29, 29), z: 10 })
```

Run `npx lichtkern preview scene.mts` and open the printed URL. Alt-click the knob to find its source line. Change its bevel and save.

```sh
npx lichtkern inspect scene.mts --find Knob --json --fields path,source
npx lichtkern build scene.mts slider.glb viewer.html
```

Scene files run as local programs. Use trusted sources.

## Code and file size

<img src="guide/art/plate.png" width="420" alt="Drilled plate. 7 lines of Lichtkern compared with 20 lines of Blender Python, 65% fewer.">
<img src="guide/art/catch.png" width="420" alt="Paddle game. Optimizing for size reduces the offline HTML from 3.47 MB to 1.11 MB, a 68% reduction.">

[How we measured](guide/measurements.md)
