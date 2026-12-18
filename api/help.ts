import { readFileSync } from "node:fs"

export function help(usage: string, topics: string[], json = false) {
  const docs: Record<string, string> = JSON.parse(
    readFileSync(new URL("./help.json", import.meta.url), "utf8")
  )
  for (const line of usage.split("\n")) {
    const cmd = line.match(/^lichtkern (\w+) /)?.[1]
    if (cmd) docs[cmd] = [docs[cmd], line].filter(Boolean).join("\n")
  }
  const names = Object.keys(docs)
  if (!topics.length) {
    if (json) return console.log(JSON.stringify(names))
    const groups = new Map<string, string[]>()
    for (const name of names) {
      const [scope, method] = name.split(".")
      const key = method ? scope : docs[name].startsWith("lichtkern ") ? "CLI" : "API"
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key)!.push(method ?? name)
    }
    console.log("lichtkern help box Material    ·    lichtkern help Play Player.step Pad\n")
    for (const [key, items] of groups) console.log(key.padEnd(14) + " " + items.join(" "))
    return
  }
  const found = new Set<string>()
  for (const topic of topics) {
    const key = topic.toLowerCase()
    const inherited = key.startsWith("scene.") ? "group" + key.slice(5) : ""
    const matches = names.filter(
      name =>
        name.toLowerCase() === key ||
        name.toLowerCase() === inherited ||
        name.toLowerCase().endsWith("." + key)
    )
    if (!matches.some(name => name.toLowerCase() === key)) {
      for (const name of names) {
        if (docs[name].toLowerCase().includes("\n    " + key + "?:")) matches.push(name)
      }
    }
    if (!matches.length) {
      const near = names.filter(name => name.toLowerCase().includes(key.slice(0, 3))).slice(0, 4)
      throw Error(
        "Unknown topic " +
          topic +
          ". " +
          (near.length ? "Try " + near.join(", ") + "." : "Run lichtkern help to list topics.")
      )
    }
    if (matches.includes(topic)) found.add(topic)
    else matches.forEach(name => found.add(name))
  }
  const entries = [...found].map(name => [name, docs[name]])
  console.log(
    json ? JSON.stringify(Object.fromEntries(entries)) : entries.map(([, text]) => text).join("\n\n")
  )
}
