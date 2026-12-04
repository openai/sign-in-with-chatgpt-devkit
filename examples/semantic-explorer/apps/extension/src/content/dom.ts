/**
 * Reads of DOM properties that a page can replace. A `<form>` exposes its controls by name ahead of
 * its own properties, in every world: `<input name="children">` makes `form.children` the input and
 * `<input name="parentElement">` makes the form its own grandchild. The walk meets forms like any
 * other element, so every read of a generic node or element goes through the prototype instead.
 */

const accessor = <Owner extends object, Key extends keyof Owner & string>(
  prototype: Owner,
  key: Key
): ((node: Owner) => Owner[Key]) => {
  const get = Object.getOwnPropertyDescriptor(prototype, key)?.get
  if (get === undefined) {
    throw new TypeError(`${key} is not an accessor`)
  }
  // SAFETY: lib.dom types `key` on `prototype` as Owner[Key], and this is that property's getter.
  return (node) => get.call(node) as Owner[Key]
}

/** The document body. HTMLDocument exposes named elements ahead of inherited properties. */
export const bodyOf = accessor(Document.prototype, "body")
/** The real document element, including when named elements shadow the accessor. */
export const rootOf = accessor(Document.prototype, "documentElement")
/** The document title used as outline metadata. */
export const titleOf = accessor(Document.prototype, "title")
/** Whether the document is still loading. */
export const readyStateOf = accessor(Document.prototype, "readyState")
/** The document's scrolling element. */
export const scrollingElementOf = accessor(Document.prototype, "scrollingElement")
/** The document's adopted sheets, shared with the page. */
export const sheetsOf = accessor(Document.prototype, "adoptedStyleSheets")

/** `node.firstChild`. */
export const firstChildOf = accessor(Node.prototype, "firstChild")
/** `node.nextSibling`. */
export const nextSiblingOf = accessor(Node.prototype, "nextSibling")
/** `node.parentElement`. */
export const parentElementOf = accessor(Node.prototype, "parentElement")
/** `node.textContent`. */
export const textContentOf = accessor(Node.prototype, "textContent")
/** `node.baseURI`: what relative addresses in the document resolve against. */
export const baseURIOf = accessor(Node.prototype, "baseURI")
/** `node.isConnected`. */
export const isConnected = accessor(Node.prototype, "isConnected")
/** `element.localName`. */
export const localNameOf = accessor(Element.prototype, "localName")
/** `element.namespaceURI`. */
export const namespaceOf = accessor(Element.prototype, "namespaceURI")
/** `element.children`. */
export const childrenOf = accessor(Element.prototype, "children")
/** `element.scrollLeft`. */
export const scrollLeftOf = accessor(Element.prototype, "scrollLeft")
/** `element.scrollWidth`. */
export const scrollWidthOf = accessor(Element.prototype, "scrollWidth")
/** `element.clientWidth`. */
export const clientWidthOf = accessor(Element.prototype, "clientWidth")
/** `element.scrollTop`. */
export const scrollTopOf = accessor(Element.prototype, "scrollTop")
/** `element.scrollHeight`. */
export const scrollHeightOf = accessor(Element.prototype, "scrollHeight")
/** `element.clientHeight`. */
export const clientHeightOf = accessor(Element.prototype, "clientHeight")

/** `element.getAttribute(name)`. */
export const attributeOf = (element: Element, name: string): string | null =>
  Element.prototype.getAttribute.call(element, name)

/** `element.hasAttribute(name)`. */
export const hasAttribute = (element: Element, name: string): boolean =>
  Element.prototype.hasAttribute.call(element, name)

/** `element.closest(selector)`. */
export const closest = (element: Element, selector: string): Element | null =>
  Element.prototype.closest.call(element, selector)

/** `node.contains(other)`. */
export const contains = (node: Node, other: Node): boolean =>
  Node.prototype.contains.call(node, other)

/** `element.querySelector(selector)`. */
export const query = (element: Element, selector: string): Element | null =>
  Element.prototype.querySelector.call(element, selector)

/** `element.querySelectorAll(selector)`. */
export const queryAll = (element: Element, selector: string): NodeListOf<Element> =>
  Element.prototype.querySelectorAll.call(element, selector)

/** `element.checkVisibility(options)`. */
export const checkVisibility = (element: Element, options?: CheckVisibilityOptions): boolean =>
  Element.prototype.checkVisibility.call(element, options)

/** `element.getBoundingClientRect()`. */
export const rectOf = (element: Element): DOMRect =>
  Element.prototype.getBoundingClientRect.call(element)

/** The viewport rectangle of an element or a range. */
export const targetRectOf = (target: Element | Range): DOMRect =>
  target instanceof Range ? target.getBoundingClientRect() : rectOf(target)

// `call` would resolve the overloaded `scrollTo` to its (x, y) form.
const scrollWithOptions: (this: Element, options: ScrollToOptions) => void =
  Element.prototype.scrollTo

/** `element.scrollTo(options)`. */
export const scrollElementTo = (element: Element, options: ScrollToOptions): void => {
  scrollWithOptions.call(element, options)
}

/** `node.previousSibling`. */
export const previousSiblingOf = accessor(Node.prototype, "previousSibling")
/** `node.lastChild`. */
export const lastChildOf = accessor(Node.prototype, "lastChild")
/** `node.parentNode`. */
export const parentNodeOf = accessor(Node.prototype, "parentNode")
/** `node.childNodes`. */
export const childNodesOf = accessor(Node.prototype, "childNodes")

// Writes go through the prototype too: `<input name="insertBefore">` replaces its form's method.

/** `parent.insertBefore(node, before)`. */
export const insertBefore = (parent: Node, node: Node, before: Node | null): void => {
  Node.prototype.insertBefore.call(parent, node, before)
}

/** Removes `node` from its parent, if it has one. */
export const detach = (node: Node): void => {
  const parent = parentNodeOf(node)
  if (parent !== null) {
    Node.prototype.removeChild.call(parent, node)
  }
}

/** `element.setAttribute(name, value)`. */
export const setAttribute = (element: Element, name: string, value: string): void => {
  Element.prototype.setAttribute.call(element, name, value)
}

/** `element.removeAttribute(name)`. */
export const removeAttribute = (element: Element, name: string): void => {
  Element.prototype.removeAttribute.call(element, name)
}
