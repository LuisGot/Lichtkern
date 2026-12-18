import { chromium, type Page } from "playwright-core"
import { pathToFileURL } from "node:url"
import { writeFileSync } from "node:fs"
import { encodeFilm } from "./graphics/encoder.js"
import { publishFile, type RenderResult, type CaptureOptions } from "./output.js"
import { renderPlan } from "./timeline.js"
import type { Vec2 } from "./motion.js"

async function sample(page: Page, at: Vec2, png: Buffer) {
  const { savedRgba } = await import("./proof.js")
  // Read the same pose without redrawing or advancing a controller. The
  // exported page centers the canvas content with object-fit: contain.
  const part = await page.evaluate(async ([x, y]) => {
    const { canvas, pick } = await window.lichtkern
    const box = canvas.getBoundingClientRect()
    const { width, height } = canvas
    const scale = Math.min(box.width / width, box.height / height)
    const u = (x + 0.5 - box.x - box.width / 2) / scale + width / 2
    const v = (y + 0.5 - box.y - box.height / 2) / scale + height / 2
    if (!(u >= 0 && u < width && v >= 0 && v < height)) return null
    return pick(u, v) ?? null
  }, at)
  return { at, part, rgba: await savedRgba(png, at) }
}

/** Run the controller once, even when the still lies outside the movie interval. */
export async function record(
  source: string,
  media: string[],
  options: CaptureOptions,
  warnings: string[] = []
): Promise<RenderResult[]> {
  const { backend, take, frame = 0, frames, pick: at } = options
  const movie = media.find(p => p.endsWith(".mp4"))
  const still = media.find(p => p.endsWith(".png"))
  const primary = movie ?? still
  if (!primary) throw Error("Use PNG or MP4 for a browser capture")
  if (at && !still) throw Error("Include a PNG for a pixel query")
  const executablePath = process.env.LICHTKERN_CHROME
  let pick: RenderResult["pick"]
  let poster: Buffer | undefined,
    posterMs = 0
  const result = await publishFile(primary, async target => {
    const browser = await chromium
      .launch({
        ...(executablePath ? { executablePath } : { channel: "chrome" }),
        args: process.env.LICHTKERN_FLAGS?.split(" "),
      })
      .catch(cause => {
        throw Error("Install Chrome or set LICHTKERN_CHROME to a Chromium executable", { cause })
      })
    try {
      const page = await browser.newPage({ offline: true, serviceWorkers: "block" })
      const flags = backend === "webgl" ? "#paused,capture,webgl" : "#paused,capture"
      await page.goto(pathToFileURL(source).href + flags)
      const info = await page.evaluate(async () => {
        const app = await window.lichtkern
        if (!app?.step) throw Error("Use a page built by lichtkern web")
        const { fps, frames, size, recordable } = app.options
        return { fps, frames, size, recordable, backend: app.engine.name }
      })
      if (backend !== undefined && info.backend.toLowerCase() !== backend)
        throw Error(`Requested ${backend} but the browser started ${info.backend}`)
      if (take && !info.recordable && take.frames.some(pad => !pad.camera))
        throw Error("Input needs a controller or a recorded camera in every frame")
      const fps = take?.fps ?? info.fps
      const input = { size: options.size ?? info.size, frames: take?.frames.length ?? info.frames }
      const shot = still ? renderPlan(false, { frame }, input) : undefined
      const { start, end, size } = movie ? renderPlan(true, { frames }, input) : shot!
      if (at && (at.length !== 2 || at.some((n, i) => !Number.isSafeInteger(n) || n < 0 || n >= size[i])))
        throw Error("Picked pixel lies outside the canvas")
      await page.setViewportSize({ width: size[0], height: size[1] })
      // Chromium's fast, lossless PNG path keeps the HUD and avoids spending
      // most of a film export compressing frames that FFmpeg decodes immediately.
      const surface = await page.context().newCDPSession(page)
      const before = performance.now()
      const first = info.recordable ? 0 : Math.min(start, shot?.start ?? start)
      const last = Math.max(end, shot?.end ?? end)
      async function* images() {
        for (let i = first; i < last; i++) {
          const include = i >= start && i < end
          if (!info.recordable && !include && i !== shot?.start) continue
          await page.evaluate(
            async ({ i, fps, pad }) => {
              const app = await window.lichtkern
              app.step(i ? 1 / fps : 0, pad, i / fps)
              await app.finish()
            },
            { i, fps, pad: take?.frames[i] }
          )
          if (!include && i !== shot?.start) continue
          const { data } = await surface.send("Page.captureScreenshot", {
            format: "png",
            optimizeForSpeed: true,
          })
          const bytes = Buffer.from(data, "base64")
          if (at && i === shot?.start) pick = await sample(page, at, bytes)
          if (movie && i === shot?.start) {
            poster = bytes
            posterMs = performance.now() - before
          }
          if (include) yield bytes
        }
      }
      if (movie)
        await encodeFilm(
          target,
          { source, audio: [], size, fps, start, count: end - start, png: true },
          images()
        )
      else for await (const image of images()) writeFileSync(target, image)
      return {
        renderer: "babylon" as const,
        backend: info.backend,
        size,
        fps,
        frames: end - start,
        samples: 1,
        renderMs: performance.now() - before,
        warnings,
        ...(!movie && pick && { pick }),
      }
    } finally {
      await browser.close()
    }
  })
  if (!movie || !still) return [result]
  const image = await publishFile(still, async target => {
    writeFileSync(target, poster!)
    return { ...result, frames: 1, renderMs: posterMs, ...(pick && { pick }) }
  })
  return [result, image]
}
