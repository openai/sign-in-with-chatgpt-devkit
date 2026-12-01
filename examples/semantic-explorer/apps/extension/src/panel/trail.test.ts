import { describe, expect, test } from "bun:test"

import { createMemoryArea } from "../storage/memory-area"
import { arriveAt, insertRelated, MAX_TRAIL, nodeURL, redirect, withPageGist } from "./trail"
import type { PageNode } from "./trail"
import { trailStorage } from "./trail-storage"

const node = (url: string, title = url): PageNode => ({ gist: null, title, url })
const urls = (trail: readonly PageNode[]): string[] => trail.map((one) => one.url)
const found = (url: string) => ({ gist: `About ${url}`, title: url, url })

describe("the trail", () => {
  test("keys pages without their fragment, and only web pages", () => {
    expect(nodeURL("https://a.example/x#part")).toBe("https://a.example/x")
    expect(nodeURL("chrome://extensions")).toBeNull()
    expect(nodeURL("not a url")).toBeNull()
  })

  test("a new page goes right after the page the reader came from, and a known one stays put", () => {
    const trail = [node("https://a/"), node("https://b/"), node("https://c/")]
    expect(urls(arriveAt(trail, "https://a/", "https://new/", null))).toEqual([
      "https://a/",
      "https://new/",
      "https://b/",
      "https://c/",
    ])
    expect(arriveAt(trail, "https://a/", "https://c/", null)).toBe(trail)
    expect(arriveAt(trail, "https://a/", "https://c/", "C, read")[2]?.title).toBe("C, read")
    expect(urls(arriveAt([], null, "https://first/", null))).toEqual(["https://first/"])
    expect(arriveAt([], null, "https://www.first.example/x", null)[0]?.title).toBe("first.example")
  })

  test("a page read takes its description as its gist, unless it already has one", () => {
    const trail = [node("https://a/"), { ...node("https://b/"), gist: "Found." }]
    expect(arriveAt(trail, null, "https://a/", "A", "About A.")[0]?.gist).toBe("About A.")
    expect(arriveAt(trail, null, "https://b/", "B", "About B.")[1]?.gist).toBe("Found.")
    expect(arriveAt([], null, "https://new/", "New", "About new.")[0]?.gist).toBe("About new.")
    expect(arriveAt([], null, "https://new/", "New", "")[0]?.gist).toBeNull()
  })

  test("the outline's sentence on a page replaces whatever gist it had", () => {
    const trail = [{ ...node("https://a/"), gist: "About A." }, node("https://b/")]
    expect(withPageGist(trail, "https://a/", "A, outlined.")[0]?.gist).toBe("A, outlined.")
    expect(withPageGist(trail, "https://a/", "")).toBe(trail)
    expect(withPageGist(trail, "https://gone/", "Gone.")).toBe(trail)
  })

  test("pages found beside one go after it in order, and pages already there are not repeated", () => {
    const trail = [node("https://a/"), node("https://here/"), node("https://known/")]
    const first = insertRelated(trail, "https://here/", [found("https://one/")], "https://here/")
    const second = insertRelated(
      first.trail,
      first.after,
      [found("https://known/"), found("https://two/#x"), found("https://here/")],
      "https://here/"
    )
    expect(urls(second.trail)).toEqual([
      "https://a/",
      "https://here/",
      "https://one/",
      "https://two/",
      "https://known/",
    ])
    expect(second.trail[2]?.gist).toBe("About https://one/")
  })

  test("related arXiv /abs/ and /pdf/ links are rewritten to /html/ and deduplicated", () => {
    const trail = [node("https://example.org/here")]
    const inserted = insertRelated(
      trail,
      "https://example.org/here",
      [
        found("https://arxiv.org/abs/2310.06825"),
        found("https://arxiv.org/pdf/2310.06825.pdf"),
        found("https://arxiv.org/pdf/2401.12345v2.pdf"),
      ],
      "https://example.org/here"
    )
    expect(urls(inserted.trail)).toEqual([
      "https://example.org/here",
      "https://arxiv.org/html/2310.06825",
      "https://arxiv.org/html/2401.12345v2",
    ])
  })

  test("a page that redirected on the way moves its node, or drops it when the target is known", () => {
    const trail = [node("https://a/"), node("https://old/")]
    expect(urls(redirect(trail, "https://old/", "https://new/"))).toEqual([
      "https://a/",
      "https://new/",
    ])
    expect(urls(redirect(trail, "https://old/", "https://a/"))).toEqual(["https://a/"])
  })

  test("past the cap the earliest node that is not current goes", () => {
    const full = Array.from({ length: MAX_TRAIL }, (_, at) => node(`https://p${at}/`))
    // The reader goes from the first page to a new one, which is now the current page.
    const grown = arriveAt(full, "https://p0/", "https://new/", null)
    expect(grown.length).toBe(MAX_TRAIL)
    expect(urls(grown).slice(0, 3)).toEqual(["https://new/", "https://p1/", "https://p2/"])
    // Found pages go in after the current page, and the cap still holds.
    const beside = insertRelated(
      grown,
      "https://p5/",
      [{ gist: "", title: "x", url: "https://x/" }],
      "https://p5/"
    )
    expect(beside.trail.length).toBe(MAX_TRAIL)
    expect(urls(beside.trail)).toContain("https://p5/")
    expect(beside.trail.find((one) => one.url === "https://x/")?.gist).toBeNull()
  })
})

describe("trail storage", () => {
  test("keeps each tab's trail for a panel opened later, and signing out forgets them all", async () => {
    const area = createMemoryArea()
    await trailStorage(area).write("a", 7, [node("https://a/")])
    await trailStorage(area).write("a", 8, [node("https://b/")])
    // Another panel, as after a reload.
    const later = trailStorage(area)
    expect(urls(await later.read("a", 7))).toEqual(["https://a/"])
    expect(urls(await later.read("a", 8))).toEqual(["https://b/"])
    expect(await later.read("a", 9)).toEqual([])
    await later.forget(7)
    expect(await later.read("a", 7)).toEqual([])
    expect(urls(await later.read("a", 8))).toEqual(["https://b/"])
    await later.clear()
    expect(await later.read("a", 8)).toEqual([])
  })

  test("trails belong to one account: another reads none, and a stale panel cannot write one back", async () => {
    const area = createMemoryArea()
    let signedIn: string | null = "a"
    const storage = trailStorage(area, undefined, () => Promise.resolve(signedIn))
    await storage.write("a", 7, [node("https://a/")])
    expect(await storage.read("b", 7)).toEqual([])

    // Account b's first write replaces a's trails rather than joining them.
    signedIn = "b"
    await storage.write("b", 8, [node("https://b/")])
    expect(await storage.read("a", 7)).toEqual([])
    expect(await storage.read("b", 7)).toEqual([])

    // The worker cleared everything at sign-out; a panel still thinking it is b writes nothing.
    signedIn = null
    await storage.clear()
    await storage.write("b", 8, [node("https://b/")])
    expect(await storage.read("b", 8)).toEqual([])
  })
})
