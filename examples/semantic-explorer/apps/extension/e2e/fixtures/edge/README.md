# Edge fixtures

Small synthetic pages, written for this repository on 2026-11-29 and released under its license.
Each reproduces one family of markup that the content script once mishandled; the cases are in
`e2e/extraction-edge.test.ts`. Unlike the saved pages one directory up, a few of these carry an
inline script, because the behaviour under test needs one (content that grows while the page
scrolls, or a DOM too large to save as markup).

- `aria-headings.html` uses ARIA levels on native and custom headings.
- `article-feed.html` keeps shorter articles beside the dominant story in a feed.
- `article-standfirst.html` puts a title and standfirst immediately above the article in `main`.
- `code-lines.html` mixes raw text, block boxes, literal newlines and hidden breaks inside code.
- `deep-dom.html` nests inline wrappers inside a heading and a paragraph beyond the JavaScript call stack.
- `distant-code.html` separates one-word warnings from code samples and their language labels.
- `document-names.html` has named forms that collide with document properties used during extraction and scrolling.
- `heading-repeat.html` keeps a heading when the preceding paragraph repeats its wording.
- `highlight-owner.html` registers a page-owned highlight before the extension scrolls.
- `horizontal-scroll.html` keeps every column at both ends of a horizontal reader.
- `inline-regions.html` puts inline navigation and hidden breaks inside a word.
- `joined-text.html` uses a joiner in an emoji and a non-joiner in a Persian code literal.
- `nested-panes.html` puts a sticky reading toolbar in a clipped, nested scroll pane.
- `opacity.html` contrasts fully transparent prose with text that is merely faded.
- `picture-title.html` puts a title image inside a responsive picture.
- `reextract.html` changes the article in place during a smooth scroll.
- `reordered.html` promotes the final paragraph above its siblings using flex order.
- `sibling-citation.html` keeps a standalone list item immediately before a citation.
- `stale-scroll.html` lets the test hide a target or remove it during a scroll.
- `table-boundaries.html` embeds a data table with hidden cells, caption and footer in a layout table alongside a blank table.
- `images.html` has captioned figures, bare and inline pictures, a picture heading, decorative and hidden images, an icon row, an avatar, linked thumbnails, a `<picture>`, placeholders and a lazy `srcset` image. `chart.svg`, `photo.svg`, `wide.svg` and `icon.svg` are its pictures.
- `gallery.html` has fifty captioned figures, more than one page may turn into image blocks.
- `block-links.html` puts links of every kind inside a heading, a paragraph, a list item and a table.
