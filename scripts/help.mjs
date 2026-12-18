import { API, SymbolFlags } from "typescript/unstable/sync"
import { SyntaxKind } from "typescript/unstable/ast"
import { resolve } from "node:path"
import { readFileSync, writeFileSync } from "node:fs"

// Index the declarations that ship, including inferred types and overloads.
// The compiler is a build tool. Looking up an API never loads it or a scene.
const entries = ["index", "track", "capture"]
const config = resolve("dist/tsconfig.json")
const api = new API({
  fs: {
    readFile: file =>
      resolve(file) === config
        ? JSON.stringify({
            compilerOptions: { noLib: true, types: [] },
            files: entries.map(file => file + ".d.ts"),
          })
        : undefined,
  },
})
try {
  const { program, checker } = api.updateSnapshot({ openProjects: [config] }).getProject(config)
  const original = s => (s.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s)
  const topics = new Map()
  for (const entry of entries) {
    const file = program.getSourceFile(resolve("dist", entry + ".d.ts"))
    for (const item of checker.getExportsOfModule(checker.getSymbolAtLocation(file))) {
      const symbol = original(item)
      topics.set(symbol.id, { name: item.name, entry, symbol })
    }
  }

  const docs = Object.create(null)
  const text = node =>
    node
      .getFullText()
      .trim()
      .replace(/^(?:export (?:declare )?|declare )/gm, "")
  // Resolve by symbol so a helper named Part in one module cannot accidentally
  // pull the public Part from another module into a short answer.
  function add(name, node, signature) {
    const { heads, refs } = (docs[name] ??= { heads: [], refs: new Map() })
    heads.push(signature)
    function visit(root) {
      const names = []
      function collect(n) {
        const id = n.typeName ?? n.exprName ?? n.qualifier
        if (id?.kind === SyntaxKind.Identifier) names.push(id)
        n.forEachChild(collect)
      }
      collect(root)
      if (!names.length) return
      for (const value of checker.getSymbolAtLocation(names)) {
        if (!value) continue
        const ref = original(value)
        if (topics.has(ref.id) || refs.has(ref.id)) continue
        let child = ref.declarations[0]?.resolve()
        if (!child || program.isSourceFileFromExternalLibrary(child.getSourceFile())) continue
        if (child.kind === SyntaxKind.VariableDeclaration) child = child.parent.parent
        if (child.kind !== SyntaxKind.TypeAliasDeclaration && child.kind !== SyntaxKind.VariableStatement)
          continue
        refs.set(ref.id, child)
        visit(child)
      }
    }
    if (node) visit(node)
  }
  for (const { name, entry, symbol } of topics.values()) {
    for (const declaration of symbol.declarations) {
      const node = declaration.resolve()
      if (node.kind === SyntaxKind.ClassDeclaration || node.kind === SyntaxKind.InterfaceDeclaration) {
        const members = node.members.filter(
          m =>
            m.name?.text &&
            !m.modifiers?.some(t => t.kind === SyntaxKind.PrivateKeyword) &&
            (m.kind === SyntaxKind.MethodDeclaration || node.kind === SyntaxKind.InterfaceDeclaration)
        )
        for (const m of members) {
          const label = name + "." + m.name.text
          add(
            label,
            m,
            m
              .getFullText()
              .replace(m.getText(), name + "." + m.getText())
              .replace(/^    /gm, "")
              .trim()
          )
        }
        if (node.kind === SyntaxKind.InterfaceDeclaration) add(name, node, text(node))
        else
          add(name, null, text(node).split("{")[0] + "{ " + members.map(m => m.name.text).join(", ") + " }")
      } else {
        const prefix = entry === "index" ? "" : 'from "lichtkern/' + entry + '"\n'
        add(name, node, prefix + text(node))
      }
    }
  }
  for (const [name, { heads, refs }] of Object.entries(docs)) {
    docs[name] = [...heads, ...Array.from(refs.values(), text)].join("\n")
  }
  const guide = readFileSync("guide/README.md", "utf8")
  for (const section of guide.split(/^## /m).slice(1)) {
    const title = section.split("\n", 1)[0].trim().toLowerCase()
    docs["Guide." + title] = "# " + section.trim()
  }
  writeFileSync("dist/help.json", JSON.stringify(docs))
} finally {
  api.close()
}
