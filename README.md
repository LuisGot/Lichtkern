![Lichtkern](guide/art/lichtkern.png)

**One TypeScript scene for games, motion graphics, films and editable 3D models.**

Play offline in Babylon.js. Record a take and render it in Blender with Cycles or EEVEE. Pick a surface to find its source line, or give an agent the same information as JSON.

[Setup](guide/README.md#setup) · [Examples](examples) · [Guide](guide/README.md) · [MIT](LICENSE)

## Animate a slider

Save as `scene.ts` in the checkout.

```ts
import { metal, model, smooth } from "lichtkern"

export default model({ unit: "mm", duration: 2, background: "studio" })
  .box([70, 124, 10], { name: "Body", bevel: 3, material: metal() })
  .box([6, 74, 1], { name: "Rail", z: 5.5, color: "#101214" })
  .box([25, 14, 8], { name: "Knob", y: smooth(-29, 29), z: 10, bevel: 1.5 })
```

[Build Lichtkern](guide/README.md#setup) and install Blender. Run `node dist/cli.js preview scene.ts`, open the printed URL and Alt-click the knob. Change its bevel and save.

```sh
node dist/cli.js inspect scene.ts --find Knob --json --fields path,source
node dist/cli.js build scene.ts slider.glb slider.blend viewer.html still.png --frame 30
```

Scene files run as local programs. Use trusted sources.

## Code and file size

<img src="guide/art/plate.png" width="420" alt="Drilled plate. 7 lines of Lichtkern compared with 20 lines of Blender Python, 65% fewer.">
<img src="guide/art/catch.png" width="420" alt="Paddle game. Optimizing for size reduces the offline HTML from 3.47 MB to 1.11 MB, a 68% reduction.">

[How we measured](guide/measurements.md)
