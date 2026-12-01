/** The OpenID issuer for Sign in with ChatGPT. Every discovered endpoint must share this origin. */
export const ISSUER = "https://auth.openai.com"

/** Where the issuer publishes its endpoints. They are read from here rather than hardcoded. */
export const DISCOVERY_URL = `${ISSUER}/.well-known/openid-configuration`

/** The resource the access token is issued for, and the base URL for model requests. */
export const API_BASE_URL = "https://api.openai.com/v1"

/** Where a user sees and manages their ChatGPT plan usage; shown when the usage limit is reached. */
export const USAGE_SETTINGS_URL = "https://chatgpt.com/settings/usage"

/**
 * The placeholder client id that asks the issuer to register a new client during sign-in. It is
 * never saved and never sent to the token endpoint; the callback returns the issued id to use.
 */
export const DYNAMIC_CLIENT_ID = "dynamic_agent_client"

/** The scope that permits model calls. A session without it is signed in but cannot call models. */
export const MODEL_CALLS_SCOPE = "chatgpt.tokens.use.direct"

/** Every scope a sign-in requests, in the order the protocol documents them. */
export const REQUESTED_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "resource.invoke",
  MODEL_CALLS_SCOPE,
] as const
