import { expect, test } from "bun:test"

import { firstSrcsetURL } from "./srcset"

test("a candidate URL keeps the commas inside it", () => {
  expect(firstSrcsetURL("/resize,w_600/photo.jpg 600w, /resize,w_1200/photo.jpg 1200w")).toBe(
    "/resize,w_600/photo.jpg"
  )
  expect(firstSrcsetURL("data:image/png;base64,iVBORw0KGgo= 1x")).toBe(
    "data:image/png;base64,iVBORw0KGgo="
  )
})

test("separators before a candidate and commas closing it are not part of the URL", () => {
  expect(firstSrcsetURL("  ,a.jpg 1x, b.jpg 2x")).toBe("a.jpg")
  expect(firstSrcsetURL("a.jpg, b.jpg 2x")).toBe("a.jpg")
  expect(firstSrcsetURL("")).toBe("")
})
