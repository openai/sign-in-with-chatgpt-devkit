import { readFile } from "node:fs/promises"

import { parseAst, transformWithOxc } from "vite"
import { expect, test } from "vitest"

import { PROMPT_VERSION, versionOfPrompts } from "./prompt-version"

test("the cache version covers the planners, input renderers, parsers, and their runtime dependencies", async () => {
  const seen = new Set<string>()
  const sources = new Map<string, string>()
  const visit = async (url: string): Promise<void> => {
    if (seen.has(url)) {
      return
    }
    seen.add(url)
    const source = await readFile(new URL(url), "utf-8")
    sources.set(url, source)
    const { code } = await transformWithOxc(source, new URL(url).pathname, {
      tsconfig: { compilerOptions: { verbatimModuleSyntax: true } },
    })
    const dependencies = parseAst(code).body.flatMap((node) => {
      if (
        node.type !== "ImportDeclaration" &&
        node.type !== "ExportNamedDeclaration" &&
        node.type !== "ExportAllDeclaration"
      ) {
        return []
      }
      const path = node.source?.value
      return path?.startsWith("./") ? [visit(new URL(path, url).href)] : []
    })
    await Promise.all(dependencies)
  }

  const entries = [
    "compact-parser",
    "compact-parts",
    "compact-prompt",
    "explore-parser",
    "explore-prompt",
    "gist-parser",
    "gist-prompt",
    "limits",
    "outline-parser",
    "outline-prompt",
    "related-parser",
    "related-prompt",
    "windows",
  ]
  await Promise.all(
    entries.map((name) => visit(import.meta.resolve(`@semantic-explorer/outline/${name}`)))
  )
  const ordered = [...sources.keys()].toSorted().map((key) => sources.get(key) ?? "")
  expect(await PROMPT_VERSION).toBe(await versionOfPrompts(ordered))
})
