# Lichtkern

## Setup

Use Node 24+, npm, stable Rust with rustup and a C/C++ toolchain. Build from the repository root.

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.130 --locked
npm ci
npm run build
```

In this checkout use `node dist/cli.js` for `lichtkern`. A standalone scene can use the CLI’s library. A project dependency takes precedence.

| Task | Additional tools |
| --- | --- |
| 2D stills or viewing a finished HTML file | None |
| Bevels, Boolean cuts, editable projects, Cycles or EEVEE | Blender with glTF support. Set `LICHTKERN_BLENDER` to its executable or install `bpy` and NumPy for Python 3. |
| Capture a browser scene | Chrome or `LICHTKERN_CHROME` pointing to Chromium |
| Video, sound, cuts and tracking | FFmpeg with libx264 and ffprobe. Blender 5 can encode silent 3D films itself. |

Run `npm test` and `cargo test --locked` after building. Set `LICHTKERN_CHROME` to include browser tests. Build the native module separately on each target platform. HTML files are portable.

## Modeling

Start with `model()` for 3D or `graphic({ size: [800, 600] })` for 2D. Both center shapes at the origin with Y up. Angles use degrees. Models use meters unless you set `unit` to `"mm"` or `"cm"`. Graphics use pixels.

- `group("Hinge", { x: 2 })` creates a pivot. Name its children to address them later as `Hinge/Arm`.
- `place(part, { name: "Arm" })` converts units and keeps the host’s lights, camera and clock.
- For an editable [row of holes](../examples/plate.ts), repeat the cutter with `array`. Blender evaluates `union`, `cut` and `intersect` in that order.
- Use `lathe` for a profile, `sweep` for a path and `surface` for a parametric mesh. Run `lichtkern help surface Mesh` for signatures.

## Materials

Use sRGB hex colors. Share a `material` such as `metal("#cb763a", 0.3)` and override individual fields on a part. `glass()` transmits light. `opacity` changes coverage.

```ts
const map = texture(512, (u, v) => [u, 0.12, v])
const normalMap = bump(512, u => Math.sin(96 * Math.PI * u), 0.25)
scene.sphere(1, { map, normalMap, metallic: 0.7 })
```

A graphic or video can also be a map. Web and model exports freeze animated maps. Render the TypeScript scene for motion. A custom `graphic(options, (ctx, time, frame) => …)` draws on a cleared Skia canvas with its origin at the top left.

## Lighting

The camera fits the initial geometry. Set `camera.from` and `camera.to` to lock framing. `fov` is vertical and `ortho` sets view height. For depth of field in Blender, set `focus` and `aperture` in scene units.

Try `background: "studio"` and a softbox such as `scene.light([-2, 3, 1], { to: [0, 0, 0], area: [2, 1], power: 18 })`. Babylon approximates an area light with a spot. Check export warnings for other differences.

## Animation

Time is in seconds. Frames start at zero. Scenes default to one second at 60 fps. Animate a property with `smooth(-29, 29)`, `keys([[0, 0], [1, 90]], "cubic")` or `t => 90 * t`. Sampled functions follow the scene clock. Keep them deterministic for seeking.

Use `shot(scene, { camera: { fov: 18 } })` for a close-up. [Cut shots together](../examples/film.ts) with `film().cut(scene, { offset: 1, duration: 2 })`. Add sound with `.sound("score.wav")`.

## Interaction

Export a [controller named play](../examples/catch.ts) from your scene. Its setup runs once. Each step receives time, `dt`, key states and a pointer normalized from the top left. Return `false` to sleep until the next input. Keep Node-only imports out of the controller.

Open the HTML with `#record`, press **Record input**, play and save the take. For a camera take build with `--walk`, then use **Record camera**. Recordings hold inputs or poses. Keep random choices repeatable.

```sh
lichtkern render scene.ts --take take.json -o film.mp4
lichtkern export scene.ts --take take.json -o replay.blend
```

## Browser

`lichtkern web scene.ts -o scene.html` packages Babylon.js and assets for offline use. The player starts on WebGPU with a WebGL 2 fallback. Drag to orbit, scroll to zoom, press R to reset. Build with `--walk` for WASD and mouse navigation.

Open with `#paused` for manual playback. In the console run

```js
const app = await window.lichtkern
app.step(1 / 60, { keys: ["Space"] })
const image = await app.capture()
```

For a film with HTML overlays, render the page or pass `--renderer babylon` to the scene. Drive the interface from controller time. Pin `--backend webgpu` or `--backend webgl` for comparisons.

## Inspection

Alt-click a surface in the preview. From the CLI, pick in pixels from the top left. Geometry hits are ordered by depth. Reflections, transparent surfaces and shadows can contribute to the same pixel.

```sh
lichtkern inspect scene.ts --find Knob --fields path,source,local --json
lichtkern render scene.ts --frame 30 --pick 640,360 -o proof.png --json
lichtkern diff before.png after.png --scene scene.ts --frame 30 -o diff.png --json
```

Use `--only Hinge/Arm` to isolate a part, `--views front,right,top` for a sheet or `--pass beauty,id,normal,depth -o '{pass}.png'` for separate images.

## Iteration

`lichtkern preview scene.ts` watches the scene and its imports. Save changes to update the open page. An error leaves the last good frame visible.

With `--json`, send one JSON object per line. Open the preview in one tab first. Use `{"shot":{}}` to restore the source.

```json
{"id":1,"shot":{"parts":{"Knob":{"color":"#1749d3"}}},"pick":[640,360]}
{"id":2,"inspect":"Knob","fields":["path","source"]}
```

For a Blender proof, add `-o proof.png --renderer eevee --samples 4`. Compatible edits reuse the session. In Node use `await using session = await scene.blender()` and `session.edit()` for repeated changes.

## Simulation

[Water and cloth](../examples/tide.ts) share a gesture. Add the rest mesh with `pose()`, advance each simulation by `dt` and send positions through `deform`. Use `morph` for fixed topology and `sequence` when vertex counts change.

Use `particles` for emitters and collisions, `skin` for a fluid surface and `fracture` for solid fragments. Place each shard at its returned center. Run `lichtkern help particles fracture` to see the inputs.

## Tracking

Give `trackPlane` a textured surface’s four corners in clockwise order from the top left. Save the track to reuse it with a different mark. The insert covers foreground objects. Occlusion and motion blur can cause drift.

```ts
import { graphic } from "lichtkern"
import { trackPlane, cornerPin } from "lichtkern/track"

const track = await trackPlane(new URL("./case.mp4", import.meta.url),
  [[134,172], [485,111], [494,310], [148,388]])
const label = graphic({ size: [700,400] }).text("PORT", { size: 160 })
export default cornerPin(track, label, { blend: "multiply" })
```

## Delivery

```sh
lichtkern build scene.ts model.glb project.blend viewer.html still.png film.mp4 --frame 30
lichtkern render scene.ts --frames 12:60 --renderer eevee -o clip.mp4
lichtkern optimize scene.ts --compare --json
```

Choose only the files you need. `.blend` retains editable modifiers. GLB carries the evaluated geometry. `--frame` selects the still in a build. Movie ranges exclude the end frame. Use even dimensions for H.264 and MOV for ProRes with alpha.

3D rendering defaults to Cycles. Use `--renderer eevee` for the whole build or override the still with `--still-renderer cycles`. Resolve assets relative to the entry file in the CLI and the working directory in Node.

`--optimize size` packs shared data and compresses the offline player. `realtime` interleaves vertex attributes. `export` favors fast writes. Compare GLB bytes and export time with `--compare`. Measure playback separately.

Geometry stays exact by default. Allow simplification with `--fidelity perceptual`. Add `--max-deviation 0.01mm` for a verified bound. `--max-size 2MB` limits the final file and preserves any previous output if the limit cannot be met.
