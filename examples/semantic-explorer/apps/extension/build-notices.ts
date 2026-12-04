import { readFileSync, readdirSync } from "node:fs"
import nodePath from "node:path"

import type { Plugin } from "vite"

type LockedPackage = {
  readonly version?: string
  readonly resolved?: string
  readonly link?: boolean
  readonly dependencies?: Readonly<Record<string, string>>
}

const devKitRoot = new URL("../../../../", import.meta.url)
const extension = "examples/semantic-explorer/apps/extension"

const read = (path: string): string => readFileSync(new URL(path, devKitRoot), "utf-8")

export const extensionNotices = (): Plugin => ({
  name: "semantic-explorer-notices",
  apply: "build",
  generateBundle(_options, bundle) {
    // The web-extension plugin builds the panel and scripts separately, then emits the manifest.
    if (!bundle["manifest.json"]) {
      return
    }

    // SAFETY: npm generates this lockfile and validates its schema during npm ci.
    const { packages } = JSON.parse(read("package-lock.json")) as {
      readonly packages: Readonly<Record<string, LockedPackage>>
    }

    const resolve = (name: string, from: string): string => {
      let directory = from
      while (directory !== ".") {
        const candidate = `${directory}/node_modules/${name}`
        if (packages[candidate]) {
          return candidate
        }
        directory = nodePath.posix.dirname(directory)
      }
      return `node_modules/${name}`
    }

    const runtime = new Set<string>()
    const visit = (path: string): void => {
      if (runtime.has(path)) {
        return
      }
      const pkg = packages[path]
      if (!pkg) {
        throw new Error(`Missing lockfile entry for ${path}`)
      }
      runtime.add(path)
      if (pkg.link && pkg.resolved) {
        visit(pkg.resolved)
      }
      for (const name of Object.keys(pkg.dependencies ?? {})) {
        visit(resolve(name, path))
      }
    }

    visit(extension)
    const notices = new Map<string, string[]>()
    const add = (label: string, text: string): void => {
      notices.set(text, [...(notices.get(text) ?? []), label])
    }

    for (const path of [...runtime].toSorted()) {
      const pkg = packages[path]
      if (!path.startsWith("node_modules/") && !path.includes("/node_modules/")) {
        continue
      }
      if (pkg?.link) {
        continue
      }
      const name = path.split("node_modules/").at(-1)
      const files =
        pkg?.version === "1.8.1" &&
        (name === "@headless-tree/core" || name === "@headless-tree/react")
          ? ["assets/licenses/headless-tree-1.8.1-MIT.txt"]
          : readdirSync(new URL(`${path}/`, devKitRoot), { withFileTypes: true })
              .filter(
                (file) =>
                  file.isFile() && /^(?:licen[cs]e|notice|copying)(?:[.-]|$)/iu.test(file.name)
              )
              .map((file) => `${path}/${file.name}`)
              .toSorted()
      if (files.length === 0) {
        throw new Error(`Missing license text for ${path}`)
      }
      add(`${name} ${pkg?.version}`, files.map(read).join("\n\n").trim())
    }

    // Only CSS from these development dependencies is shipped. Vite supplies its own runtime helpers.
    for (const [name, file] of [
      ["shadcn", "LICENSE.md"],
      ["tailwindcss", "LICENSE"],
      ["tw-animate-css", "LICENSE"],
      ["vite", "LICENSE.md"],
    ] as const) {
      const path = resolve(name, extension)
      const text = read(`${path}/${file}`)
      const license =
        name === "vite" ? text.split("\n# Licenses of bundled dependencies\n")[0] : text
      add(`${name} ${packages[path]?.version}`, (license ?? text).trim())
    }

    const dependencies = [...notices].map(
      ([text, names]) => `## ${names.join(", ")}\n\n\`\`\`text\n${text}\n\`\`\``
    )
    const upstream = read("examples/semantic-explorer/THIRD_PARTY_NOTICES.md").trimEnd()
    this.emitFile({
      type: "asset",
      fileName: "THIRD_PARTY_NOTICES.md",
      source: `${[upstream, ...dependencies].join("\n\n")}\n`,
    })
  },
})
