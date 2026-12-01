import { expect, test } from "bun:test"

import { decodeBase64URL, encodeBase64URL } from "./base64url.ts"

test("round-trips binary data larger than the engine's argument limit", () => {
  const bytes = new Uint8Array(512 * 1024).fill(129)
  expect(decodeBase64URL(encodeBase64URL(bytes))).toEqual(bytes)
})
