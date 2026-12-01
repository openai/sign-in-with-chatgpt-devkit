/** Encodes bytes as base64url without padding, the form PKCE and JWTs use. */
export const encodeBase64URL = (bytes: Uint8Array): string => {
  // The engine limits how many arguments one call can receive.
  const chunks: string[] = []
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    chunks.push(String.fromCodePoint(...bytes.subarray(offset, offset + 8192)))
  }
  return btoa(chunks.join("")).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")
}

/** Decodes unpadded base64url. Returns null when the text is not valid base64url. */
export const decodeBase64URL = (text: string): Uint8Array<ArrayBuffer> | null => {
  if (!/^[\w-]*$/u.test(text)) {
    return null
  }
  try {
    const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"))
    return Uint8Array.from(binary, (character) => character.codePointAt(0) ?? 0)
  } catch {
    return null
  }
}

/** Returns `byteLength` cryptographically random bytes as base64url. */
export const randomBase64URL = (byteLength: number): string =>
  encodeBase64URL(crypto.getRandomValues(new Uint8Array(byteLength)))
