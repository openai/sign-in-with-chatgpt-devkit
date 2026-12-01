import { expect, test } from "bun:test"

import {
  childPath,
  isWithin,
  nodeDepth,
  parentPath,
  parseExplorePath,
  pointPath,
  sectionOf,
} from "./explore-path"

test("a path names a point and the explore bullet chosen at each level below it", () => {
  const point = pointPath(23, 0, 4)
  const deep = childPath(childPath(point, 2), 1)
  expect(point).toBe("23/0.4")
  expect(deep).toBe("23/0.4/2/1")
  expect(parseExplorePath(deep)).toEqual({ bullets: [2, 1], index: 4, part: 0, start: 23 })
  expect(parseExplorePath("23/0.4/x")).toBeNull()
  expect(parseExplorePath("23")).toBeNull()
})

test("a path knows its parent, its depth in the tree and its section", () => {
  expect(parentPath("23/0.4/2/1")).toBe("23/0.4/2")
  expect(parentPath("23/0.4/2")).toBe("23/0.4")
  expect(parentPath("23/0.4")).toBeNull()
  expect(nodeDepth("23/0.4")).toBe(2)
  expect(nodeDepth("23/0.4/2/1")).toBe(4)
  expect(sectionOf("23/1.0/3")).toBe(23)
  expect(sectionOf("nonsense")).toBeNull()
})

test("a node lies within itself and its ancestors, and not within a sibling sharing a prefix", () => {
  expect(isWithin("23/0.4/2", "23/0.4")).toBe(true)
  expect(isWithin("23/0.4", "23/0.4")).toBe(true)
  expect(isWithin("23/0.41", "23/0.4")).toBe(false)
  expect(isWithin("23/0.4", "23/0.4/2")).toBe(false)
})
