// Resolve the same public promise while the controller and player load in order.
window.lichtkern = (async () => {
  for (const data of __MODULES__) {
    const response = await fetch("data:application/gzip;base64," + data)
    const stream = response.body.pipeThrough(new DecompressionStream("gzip"))
    const code = await new Response(stream, { headers: { "Content-Type": "text/javascript" } }).blob()
    const url = URL.createObjectURL(code)
    try {
      await import(url)
    } finally {
      URL.revokeObjectURL(url)
    }
  }
  return window.lichtkern
})()
window.lichtkern.catch(error => {
  document.querySelector("output").textContent = error.message
})
