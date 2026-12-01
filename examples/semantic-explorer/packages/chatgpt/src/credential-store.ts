import { DYNAMIC_CLIENT_ID, MODEL_CALLS_SCOPE } from "./endpoints.ts"
import { parseJSONWith, z } from "./zod.ts"

/** Who is signed in. `sub` identifies the account; `email` and `name` are for display only. */
export type Identity = {
  readonly sub: string
  readonly email: string | null
  readonly name: string | null
}

/**
 * Everything a signed-in session holds. It is replaced as a whole: a refresh rotates the refresh
 * token, so the access token, refresh token, expiry and scopes are only valid together.
 */
export type Credentials = {
  /** The client id the issuer assigned to this install; the tokens only work with it. */
  readonly clientId: string
  readonly accessToken: string
  /** Null when the grant did not include offline access; the session then ends at `expiresAt`. */
  readonly refreshToken: string | null
  /** When the access token expires, in epoch milliseconds. */
  readonly expiresAt: number
  /** The scopes the user actually granted, which can be fewer than the ones requested. */
  readonly scopes: readonly string[]
  readonly identity: Identity
  /** Sent by the token endpoint without documented meaning; kept, never acted on. */
  readonly earliestRefreshAt: string | number | null
}

/**
 * The client this install registered with the issuer, kept when the user signs out so the next
 * sign-in reuses it instead of registering again. `identity` is the account that last signed in
 * with it, or null until a sign-in has completed.
 */
export type Registration = {
  readonly clientId: string
  readonly identity: Identity | null
}

/**
 * Where a session keeps its state. Implement it over storage that page scripts and content scripts
 * cannot read, or wrap a string key-value area with {@link createCredentialStore}. Contexts that
 * share one store must also share one lock (see `Lock`).
 */
export type CredentialStore = {
  /** The per-install id sent with every sign-in, or null before the first one. */
  readonly readHostId: () => Promise<string | null>
  readonly writeHostId: (hostId: string) => Promise<void>
  readonly readRegistration: () => Promise<Registration | null>
  readonly writeRegistration: (registration: Registration) => Promise<void>
  readonly readCredentials: () => Promise<Credentials | null>
  readonly writeCredentials: (credentials: Credentials) => Promise<void>
  /** Removes the credentials only. The host id and the registration outlive a sign-out. */
  readonly clearCredentials: () => Promise<void>
}

/**
 * A string key-value area, the least a platform has to provide for {@link createCredentialStore}.
 * `get` resolves null for a key that was never set.
 */
export type StorageArea = {
  readonly get: (key: string) => Promise<string | null>
  readonly set: (key: string, value: string) => Promise<void>
  readonly remove: (key: string) => Promise<void>
}

/** Whether these scopes permit model calls, not just identifying the user. */
export const permitsModelCalls = (scopes: readonly string[]): boolean =>
  scopes.includes(MODEL_CALLS_SCOPE)

const identitySchema = z.object({
  email: z.string().nullable(),
  name: z.string().nullable(),
  sub: z.string().min(1),
})

const issuedClientId = z
  .string()
  .min(1)
  .refine((id) => id !== DYNAMIC_CLIENT_ID)

const credentialsSchema = z.object({
  accessToken: z.string().min(1),
  clientId: issuedClientId,
  earliestRefreshAt: z.union([z.string(), z.number()]).nullable(),
  expiresAt: z.number(),
  identity: identitySchema,
  refreshToken: z.string().min(1).nullable(),
  scopes: z.array(z.string()),
})

const registrationSchema = z.object({
  clientId: issuedClientId,
  identity: identitySchema.nullable(),
})

const HOST_ID_KEY = "chatgpt.hostId"
const REGISTRATION_KEY = "chatgpt.registration"
const CREDENTIALS_KEY = "chatgpt.credentials"

/**
 * Builds a credential store over a string key-value area. Records are stored as JSON under three
 * keys prefixed `chatgpt.` and validated on every read; a record that no longer parses reads as
 * absent, which a session reports as signed out.
 */
export const createCredentialStore = (area: StorageArea): CredentialStore => {
  const read = async <T>(key: string, schema: z.ZodType<T>): Promise<T | null> => {
    const text = await area.get(key)
    return text === null ? null : parseJSONWith(schema, text)
  }

  const write = async (key: string, record: Registration | Credentials): Promise<void> => {
    if (!issuedClientId.safeParse(record.clientId).success) {
      throw new Error("ChatGPT has not issued a client id for this sign-in.")
    }
    await area.set(key, JSON.stringify(record))
  }

  return {
    clearCredentials: () => area.remove(CREDENTIALS_KEY),
    readCredentials: () => read(CREDENTIALS_KEY, credentialsSchema),
    readHostId: () => area.get(HOST_ID_KEY),
    readRegistration: () => read(REGISTRATION_KEY, registrationSchema),
    writeCredentials: (credentials) => write(CREDENTIALS_KEY, credentials),
    writeHostId: (hostId) => area.set(HOST_ID_KEY, hostId),
    writeRegistration: (registration) => write(REGISTRATION_KEY, registration),
  }
}

/** Creates a credential store that lives in memory, for tests and short-lived tools. */
export const createMemoryCredentialStore = (): CredentialStore => {
  const values = new Map<string, string>()
  return createCredentialStore({
    get: (key) => Promise.resolve(values.get(key) ?? null),
    remove: (key) => {
      values.delete(key)
      return Promise.resolve()
    },
    set: (key, value) => {
      values.set(key, value)
      return Promise.resolve()
    },
  })
}
