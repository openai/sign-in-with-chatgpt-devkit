/** The elements that give a bot check away. What they mean is decided in `readiness.ts`. */
import { query } from "./dom"
import type { CheckMarkers } from "./readiness"

/**
 * Elements that only a bot check's interstitial page has: the vendors' challenge scripts, forms
 * and frames. None of them appears on a page that has passed. Cloudflare's bot script on ordinary
 * pages lives under `/cdn-cgi/challenge-platform/scripts/`, not under `/orchestrate/`.
 */
const INTERSTITIAL = [
  'script[src*="/cdn-cgi/challenge-platform/"][src*="/orchestrate/"]',
  "#challenge-form",
  "#challenge-running",
  "#cf-challenge-running",
  "#px-captcha",
  'iframe[src*="captcha-delivery.com"]',
  'iframe[src*="_Incapsula_Resource"]',
].join(", ")

/** Captcha widgets, which ordinary pages carry too. */
const WIDGET = [
  'iframe[src*="challenges.cloudflare.com"]',
  'script[src*="challenges.cloudflare.com"]',
  ".cf-turnstile",
  'iframe[src*="hcaptcha.com"]',
  ".h-captcha",
  'iframe[src*="/recaptcha/"]',
  ".g-recaptcha",
].join(", ")

/** Looks for bot-check elements under `root`. Cheap: two selector queries. */
export const checkMarkersOf = (root: Element): CheckMarkers => ({
  interstitial: query(root, INTERSTITIAL) !== null,
  widget: query(root, WIDGET) !== null,
})
