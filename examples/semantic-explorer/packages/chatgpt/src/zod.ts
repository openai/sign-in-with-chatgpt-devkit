import { z } from "zod"

// An MV3 extension's content security policy forbids `new Function`, which zod probes for (and
// uses to compile object parsers) unless it is told not to. Every module in this package that uses
// zod imports it from here, so the setting is applied before any schema is built.
z.config({ jitless: true })

/**
 * Parses JSON text against a schema in one step. Returns null when the text is not JSON or does
 * not match, so a caller treats a malformed body like a missing one.
 */
export const parseJSONWith = <T>(schema: z.ZodType<T>, text: string): T | null => {
  try {
    const parsed = schema.safeParse(JSON.parse(text))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

/** zod, configured for this package. Import it from here, never from "zod" directly. */
export { z } from "zod"
