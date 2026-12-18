export function pad(held, presses, text, pointer) {
  const frame = {}
  if (held.size) frame.keys = [...held]
  if (presses.length) frame.presses = presses
  if (text) frame.text = text
  if (pointer.down || pointer.x !== 0.5 || pointer.y !== 0.5) frame.pointer = { ...pointer }
  return frame
}

export function download(blob, name) {
  const link = document.createElement("a")
  link.href = URL.createObjectURL(blob)
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 30000)
}

export function record(label, fps, begin, end) {
  const button = document.createElement("button")
  button.dataset.take = ""
  button.textContent = "Record " + label
  button.title = "Save " + label + " locally at " + fps + " fps"
  button.onclick = () => {
    begin()
    button.textContent = "● Save " + label
    button.onclick = () => {
      download(new Blob([JSON.stringify(end())], { type: "application/json" }), "take.json")
      button.textContent = "Start over"
      button.onclick = () => location.reload()
    }
  }
  document.body.append(button)
}
