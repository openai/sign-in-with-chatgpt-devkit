/**
 * The one stylesheet inline view adds to the page. Everything the outline shows is the page's own
 * elements under the page's own CSS; this sheet only hides the originals and draws the controls
 * inline view adds, with every selector on attributes inline view owns. Sizes are in `em` and
 * colours are `currentColor`, so the controls take on each page's type and its light or dark scheme.
 * It is adopted rather than inserted, so nothing shows up in the page's markup.
 */
import { sheetsOf } from "./dom"
import { HIDDEN_ATTRIBUTE, WRAP_TAG } from "./inline-hide"

/** On the document element while inline view is on. */
export const VIEW_ATTRIBUTE = "data-osz-inline-view"

const RULES = `
:root[${VIEW_ATTRIBUTE}="on"] [${HIDDEN_ATTRIBUTE}]:not([${HIDDEN_ATTRIBUTE}="shown"]) { display: none !important; }
${WRAP_TAG}[${HIDDEN_ATTRIBUTE}] { display: contents !important; }
[data-osz-inline-action] {
  all: unset !important;
  cursor: pointer !important;
  -webkit-tap-highlight-color: transparent;
}
[data-osz-inline-action]:focus-visible { outline: 0.125em solid currentColor !important; outline-offset: 0.125em !important; }
button[data-osz-inline-action="toggle"], button[data-osz-inline-action="explore"] {
  display: inline-block !important;
  position: relative !important;
  width: 1em !important;
  height: 1em !important;
  margin-inline-end: 0.3em !important;
  vertical-align: -0.1em !important;
}
button[data-osz-inline-action="toggle"]::before, button[data-osz-inline-action="explore"]::before {
  content: "";
  position: absolute;
  inset-block-start: 0.2em;
  inset-inline-start: 0.3em;
  border-block: 0.3em solid transparent;
  border-inline-start: 0.45em solid currentColor;
  opacity: 0.7;
  transition: transform 120ms ease-out;
}
button[data-osz-inline-action][aria-expanded="true"]::before { transform: rotate(90deg); }
[data-osz-inline-pending] { opacity: 0.45 !important; }
[data-osz-inline-action="goto"]:hover { text-decoration: underline !important; text-decoration-thickness: 0.06em !important; text-underline-offset: 0.15em !important; }
[data-osz-inline="source-toggle"], [data-osz-inline="restore"] button {
  font-size: 0.8rem !important;
  font-size: max(0.55em, 12px) !important;
  font-weight: normal !important;
  font-style: normal !important;
  letter-spacing: normal !important;
  text-transform: none !important;
  text-decoration: underline !important;
  text-underline-offset: 0.2em !important;
  opacity: 0.7;
}
[data-osz-inline="source-toggle"] { margin-inline-start: 0.75em !important; vertical-align: middle !important; }
[data-osz-inline="source-toggle"]:hover, [data-osz-inline="restore"] button:hover { opacity: 1; }
[data-osz-inline="restore"] button { font-size: 0.85em !important; }
[data-osz-inline-status="streaming"]:empty::after,
[data-osz-inline="gist"][data-osz-inline-status="streaming"]::after { content: "…"; opacity: 0.6; }
[data-osz-inline-status="searching"]::before { content: "Exploring…"; display: block; opacity: 0.6; }
[data-osz-inline-status="error"]::before { content: "Couldn’t load this. Use the arrow to try again."; display: block; opacity: 0.6; }
[data-osz-inline="explore-list"][data-osz-inline-depth="3"]:not([data-osz-inline-status="searching"], [data-osz-inline-status="error"])::before {
  content: "From the web";
  display: block;
  font-size: 0.8em;
  opacity: 0.6;
}
ul[data-osz-inline-bullets] { padding-inline-start: 1.4em !important; }
ul[data-osz-inline-bullets] > li { list-style: none !important; position: relative !important; }
ul[data-osz-inline-bullets] > li::before { content: "•"; position: absolute; inset-inline-start: -1em; opacity: 0.7; }
`

let sheet: CSSStyleSheet | undefined

/**
 * Makes sure the sheet is adopted. Checked on every update, because a page that assigns
 * `document.adoptedStyleSheets` drops it.
 */
export const adoptInlineStyles = (): void => {
  if (sheet === undefined) {
    sheet = new CSSStyleSheet()
    sheet.replaceSync(RULES)
  }
  const sheets = sheetsOf(document)
  if (!sheets.includes(sheet)) {
    sheets.push(sheet)
  }
}

/** Removes the sheet from the page. */
export const dropInlineStyles = (): void => {
  const sheets = sheetsOf(document)
  const index = sheet === undefined ? -1 : sheets.indexOf(sheet)
  if (index >= 0) {
    sheets.splice(index, 1)
  }
}
