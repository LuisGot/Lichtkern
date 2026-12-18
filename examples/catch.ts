import { graphic, type Play } from "lichtkern"

export default graphic({ size: [800, 600], background: "#101018" })
  .circle(22, { name: "Ball", color: "#ff6034" })
  .rect([160, 14], { name: "Paddle", y: -250, color: "#fcfcff" })

// Move the pointer to keep the ball in play.
export const play: Play = ({ set }) => {
  let y = 0, speed = -360
  return ({ time, dt, pointer }) => {
    const paddle = (pointer.x - 0.5) * 640
    const x = 340 * Math.sin(time * 1.4)
    const next = y + speed * dt
    const hit = y > -221 && next <= -221 && Math.abs(paddle - x) <= 80
    y = hit ? -221 : next < -322 ? 278 : Math.min(278, next)
    if (hit) speed = 360
    if (y === 278) speed = -360
    set("Paddle", { x: paddle })
    set("Ball", { x, y })
  }
}
