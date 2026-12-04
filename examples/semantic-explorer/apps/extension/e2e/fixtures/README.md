# Test fixtures

Saved copies of real pages, served by `e2e/fixture-server.ts` to the end-to-end tests. Each page was
retrieved on 2026-11-29 and made self-contained: every `<script>` and `<link>` was removed, linked
stylesheets were inlined, CSS `url(...)` references other than `data:` URIs were replaced with
`none`, and resource attributes (`src`, `srcset`, `poster`) and inline event handlers were stripped.
The DOM is otherwise unchanged, including navigation, sidebars and footers, because the tests rely on
that chrome to prove it is excluded. The extraction test fails if a page requests anything but the
fixture documents themselves.

## essay.html

- Work: "On the Decay of the Art of Lying" by Mark Twain (1880), about 2,200 words.
- Source: Project Gutenberg eBook #2572,
  https://www.gutenberg.org/cache/epub/2572/pg2572-images.html (fetched through the
  gutenberg.pglaf.org mirror because the main site was down for maintenance).
- License: the essay is in the public domain in the United States. The file keeps the Project
  Gutenberg header and the full Project Gutenberg License in its footer, unmodified.

## wikipedia.html

- Work: "Climate change", English Wikipedia, revision 1387329611 (last edited 23 November 2026).
- Source: https://en.wikipedia.org/w/index.php?title=Climate_change&oldid=1387329611
- License: article text is available under the Creative Commons Attribution-ShareAlike 4.0
  International license (https://creativecommons.org/licenses/by-sa/4.0/). Attribution: "Climate
  change" by Wikipedia contributors. The page history lists the authors:
  https://en.wikipedia.org/w/index.php?title=Climate_change&action=history
- Modifications: scripts and network references removed and the Vector 2022 skin stylesheets inlined
  as described above. The inlined MediaWiki skin CSS is GPL-2.0-or-later.

## docs.html

- Work: "Features" guide from the Vite documentation.
- Source: https://vite.dev/guide/features (Markdown source:
  https://github.com/vitejs/vite/blob/main/docs/guide/features.md)
- License: MIT, from https://github.com/vitejs/vite/blob/main/LICENSE:

  > MIT License
  >
  > Copyright (c) 2019-present, VoidZero Inc. and Vite contributors
  >
  > Permission is hereby granted, free of charge, to any person obtaining a copy of this software
  > and associated documentation files (the "Software"), to deal in the Software without
  > restriction, including without limitation the rights to use, copy, modify, merge, publish,
  > distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
  > Software is furnished to do so, subject to the following conditions:
  >
  > The above copyright notice and this permission notice shall be included in all copies or
  > substantial portions of the Software.
  >
  > THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING
  > BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
  > NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
  > DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
  > OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

- Modifications: scripts, fonts and images removed and the VitePress stylesheet inlined as described
  above.

## legacy.html

- Written for this repository on 2026-11-29 and released under this repository's license. It
  reproduces a hand-written 1990s essay page in the style of paulgraham.com: a title drawn as an
  image with alt text, text nodes separated by `<br><br>` (once by four `<br>`s) inside nested
  `<table>` and `<font>` tags, an epigraph in a nested table inside the text, a link column on the
  left, a copyright row, no `<p>` and no landmarks. It has 15 body paragraphs plus the title, a
  date line and a two-line epigraph.

## links.html

- Written for this repository on 2026-11-29 and released under this repository's license. A
  legacy index page in the style of paulgraham.com/articles.html: an image-map navigation column, a
  short intro, 30 linked titles in their own table rows and 30 more separated by single `<br>`s, a
  copyright row, and no landmarks. The titles are placeholders.

## image.html and signal-board.png

- Written and drawn for this repository on 2026-11-29 and released under this repository's
  license. A short article with one content image (480 x 270, explicit `width` and `height`). The
  image's pixels show the word QUINCEWORT, which appears nowhere in the page's text, the image's
  alt text or its caption, so an outline that mentions it can only have read the image.
  `signal-board.png` was rendered from HTML with Playwright's Chromium.
