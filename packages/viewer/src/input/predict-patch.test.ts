// @vitest-environment node
import { describe, expect, it } from "vitest";
import { createInPlacePatch, pageView, replayEditableText, shownView } from "./predict-patch";
import { viewOffset, viewPoint, viewText } from "./editable-view";
import { replayFieldText } from "./predict-overlay";

/**
 * Just enough of a DOM for the patch: nodes, text, attributes, clones, and a MutationObserver
 * that sees text and attribute changes.
 */
class TestObserver {
  static all = new Set<TestObserver>();
  records: Array<{ type: string; target: TestNode; attributeName?: string }> = [];
  target: TestNode | null = null;
  constructor(readonly callback: (records: unknown[]) => void) {}
  observe(target: TestNode) {
    this.target = target;
    TestObserver.all.add(this);
  }
  disconnect() {
    TestObserver.all.delete(this);
  }
  takeRecords() {
    const records = this.records;
    this.records = [];
    return records;
  }
  static note(record: { type: string; target: TestNode; attributeName?: string }) {
    for (const observer of TestObserver.all)
      if (observer.target?.contains(record.target)) observer.records.push(record);
  }
}

class TestDocument {
  defaultView = { MutationObserver: TestObserver };
  createTextNode(data: string) {
    return new TestText(this, data);
  }
  createElement(tag: string) {
    return new TestElement(this, tag);
  }
}

class TestNode {
  parentNode: TestElement | null = null;
  childNodes: TestNode[] = [];
  constructor(
    readonly ownerDocument: TestDocument,
    readonly nodeType: number,
    readonly nodeName: string,
  ) {}
  get parentElement() {
    return this.parentNode;
  }
  get firstChild(): TestNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): TestNode | null {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  get isConnected(): boolean {
    let node: TestNode = this;
    while (node.parentNode !== null) node = node.parentNode;
    return (node as TestElement).root === true;
  }
  get textContent(): string | null {
    return this.childNodes.map((child) => child.textContent).join("");
  }
  contains(other: TestNode | null): boolean {
    for (let node = other; node !== null; node = node.parentNode) if (node === this) return true;
    return false;
  }
  insertBefore(node: TestNode, before: TestNode | null) {
    node.parentNode?.removeChild(node);
    const index = before === null ? this.childNodes.length : this.childNodes.indexOf(before);
    this.childNodes.splice(index, 0, node);
    node.parentNode = this as unknown as TestElement;
    return node;
  }
  appendChild(node: TestNode) {
    return this.insertBefore(node, null);
  }
  append(...nodes: TestNode[]) {
    for (const node of nodes) this.appendChild(node);
  }
  removeChild(node: TestNode) {
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
    return node;
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
}

class TestText extends TestNode {
  #data: string;
  constructor(doc: TestDocument, data: string) {
    super(doc, 3, "#text");
    this.#data = data;
  }
  get data() {
    return this.#data;
  }
  set data(value: string) {
    this.#data = value;
    TestObserver.note({ type: "characterData", target: this });
  }
  override get textContent() {
    return this.#data;
  }
  cloneNode() {
    return new TestText(this.ownerDocument, this.#data);
  }
}

class TestElement extends TestNode {
  root = false;
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  constructor(doc: TestDocument, tag: string) {
    super(doc, 1, tag.toUpperCase());
  }
  get tagName() {
    return this.nodeName;
  }
  set className(value: string) {
    this.setAttribute("class", value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string) {
    return this.attributes.has(name);
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
    TestObserver.note({ type: "attributes", target: this, attributeName: name });
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
    TestObserver.note({ type: "attributes", target: this, attributeName: name });
  }
  cloneNode(deep = false): TestElement {
    const copy = new TestElement(this.ownerDocument, this.nodeName);
    copy.attributes = new Map(this.attributes);
    if (deep)
      for (const child of this.childNodes) copy.appendChild((child as TestElement).cloneNode(true));
    return copy;
  }
  querySelectorAll(selector: string): TestElement[] {
    const found: TestElement[] = [];
    const visit = (node: TestNode) => {
      for (const child of node.childNodes) {
        if (child instanceof TestElement && (selector !== "[class]" || child.hasAttribute("class")))
          found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
  /** What is drawn: hidden elements (and what is in them) are not. */
  shown(): string {
    if (this.hasAttribute("hidden")) return "";
    return this.childNodes
      .map((child) =>
        child instanceof TestElement
          ? child.nodeName === "BR"
            ? child.hasAttribute("hidden")
              ? ""
              : "⏎"
            : child.nodeName === "P" && !child.hasAttribute("hidden")
              ? `[${child.shown()}]`
              : child.shown()
          : child.textContent,
      )
      .join("");
  }
}

/** `html`: P, STRONG, EM, BR and SPAN elements and text, e.g. "<p>AB<strong>CD</strong></p>". */
function editor(html: string) {
  const doc = new TestDocument();
  const host = doc.createElement("div");
  host.root = true;
  const stack: TestElement[] = [host];
  for (const token of html.match(/<\/?[a-z]+(?: class="[^"]*")?>|[^<]+/g) ?? []) {
    const open = /^<([a-z]+)(?: class="([^"]*)")?>$/.exec(token);
    if (token.startsWith("</")) stack.pop();
    else if (open !== null) {
      const element = doc.createElement(open[1]!);
      if (open[2] !== undefined) element.setAttribute("class", open[2]);
      stack.at(-1)!.appendChild(element);
      if (open[1] !== "br") stack.push(element);
    } else stack.at(-1)!.appendChild(doc.createTextNode(token));
  }
  TestObserver.all.clear();
  return host as unknown as HTMLElement & TestElement;
}

const html = (node: TestNode): string =>
  node.childNodes
    .map((child) => {
      if (!(child instanceof TestElement)) return child.textContent;
      const name = child.nodeName.toLowerCase();
      const attrs = [...child.attributes].map(([key, value]) => ` ${key}="${value}"`).join("");
      return name === "br" ? `<br${attrs}>` : `<${name}${attrs}>${html(child)}</${name}>`;
    })
    .join("");

/** Applies a replacement of [from, to) by `text`, as the overlay does. */
function patchText(host: HTMLElement, from: number, to: number, text: string) {
  const patch = createInPlacePatch();
  const page = viewText(host);
  const expected = page.slice(0, from) + text + page.slice(to);
  return { patch, ok: patch.apply(host, from, to, [{ text }], expected) };
}

describe("predict-patch", () => {
  it("deletes in the middle of a line: the text after it moves at once, and comes back", () => {
    const host = editor("<p>ABCD</p>");
    const before = html(host);
    const { patch, ok } = patchText(host, 2, 3, "");
    expect(ok).toBe(true);
    expect(host.shown()).toBe("[ABD]");
    expect(viewText(host, shownView(host))).toBe("ABD");
    // The page still has its own text, and readers of it see that.
    expect(replayEditableText(host)).toBe("ABCD");
    expect(replayFieldText(host)).toBe("ABCD");
    patch.revert();
    expect(html(host)).toBe(before);
    expect(shownView(host)).toBeUndefined();
  });

  it("types in the middle of a marked run, inside its mark", () => {
    const host = editor("<p>AB<strong>CD</strong></p>");
    const { ok } = patchText(host, 3, 3, "x");
    expect(ok).toBe(true);
    expect(html(host)).toBe("<p>AB<strong>Cx" + "D</strong></p>");
    expect(host.shown()).toBe("[ABCxD]");
  });

  it("replaces a selection across marks", () => {
    const host = editor("<p>A<em>BC</em>DE</p>");
    const { ok } = patchText(host, 1, 4, "Q");
    expect(ok).toBe(true);
    expect(host.shown()).toBe("[AQE]");
    expect(viewText(host, shownView(host))).toBe("AQE");
    expect(replayEditableText(host)).toBe("ABCDE");
  });

  it("joins two paragraphs, carrying the second's marks over", () => {
    const host = editor("<p>AB</p><p><strong>CD</strong>E</p>");
    const before = html(host);
    const { patch, ok } = patchText(host, 2, 3, "");
    expect(ok).toBe(true);
    expect(host.shown()).toBe("[ABCDE]");
    expect(html(host.childNodes[0]!)).toBe("AB<strong>CD</strong>E");
    expect(viewText(host, shownView(host))).toBe("ABCDE");
    expect(replayEditableText(host)).toBe("AB\nCDE");
    patch.revert();
    expect(html(host)).toBe(before);
  });

  it("puts lines in the middle of a paragraph as paragraphs of its own kind", () => {
    const host = editor("<p>ABCD</p><p>EF</p>");
    const { ok } = patchText(host, 2, 2, "1\n\n2");
    expect(ok).toBe(true);
    expect(host.shown()).toBe("[AB1][⏎][2CD][EF]");
    expect(viewText(host, shownView(host))).toBe("AB1\n\n2CD\nEF");
    expect(replayEditableText(host)).toBe("ABCD\nEF");
  });

  it("keeps an emptied paragraph's line", () => {
    const host = editor("<p>AB</p><p>CD</p>");
    const { ok } = patchText(host, 0, 2, "");
    expect(ok).toBe(true);
    expect(host.shown()).toBe("[⏎][CD]");
    expect(viewText(host, shownView(host))).toBe("\nCD");
  });

  it("types into an empty paragraph with the editor's trailing break", () => {
    const host = editor(
      '<p class="is-empty is-editor-empty"><br class="ProseMirror-trailingBreak"></p>',
    );
    const before = html(host);
    const { patch, ok } = patchText(host, 0, 0, "hi");
    expect(ok).toBe(true);
    expect(viewText(host, shownView(host))).toBe("hi");
    // The placeholder's class goes, as the page's editor will take it away.
    expect((host.childNodes[0] as unknown as TestElement).getAttribute("class")).toBe("");
    patch.revert();
    expect(html(host)).toBe(before);
  });

  it("breaks the line of a plain editing host with a line break", () => {
    const host = editor("AB<br>CD");
    const { ok } = patchText(host, 1, 1, "x\ny");
    expect(ok).toBe(true);
    expect(host.shown()).toBe("Ax⏎yB⏎CD");
    expect(viewText(host, shownView(host))).toBe("Ax\nyB\nCD");
  });

  it("joins lines of a plain editing host across its line break", () => {
    const host = editor("AB<br>CD");
    const { ok } = patchText(host, 2, 3, "");
    expect(ok).toBe(true);
    expect(host.shown()).toBe("ABCD");
    expect(replayEditableText(host)).toBe("AB\nCD");
  });

  it("joins a plain host's first line with the block after it", () => {
    const host = editor("AB<div>CD</div>");
    const { ok } = patchText(host, 2, 3, "");
    expect(ok).toBe(true);
    expect(viewText(host, shownView(host))).toBe("ABCD");
  });

  it("underlines an IME's preedit", () => {
    const host = editor("<p>ABCD</p>");
    const patch = createInPlacePatch();
    const ok = patch.apply(
      host,
      2,
      2,
      [{ text: "x" }, { text: "ni", style: "preedit" }],
      "ABxniCD",
    );
    expect(ok).toBe(true);
    const span = host.childNodes[0]!.childNodes.find((node) => node.nodeName === "SPAN") as
      TestElement | undefined;
    expect(span?.style.textDecoration).toBe("underline");
    expect(viewText(host, shownView(host))).toBe("ABxniCD");
  });

  it("keeps what the page writes into a patched node, and reads it as the page's", () => {
    const host = editor("<p>ABCD</p>");
    const { patch, ok } = patchText(host, 2, 3, "");
    expect(ok).toBe(true);
    const text = host.childNodes[0]!.childNodes[0] as unknown as TestText;
    // The replay plays the page's echo: the same text the prediction shows.
    text.data = "ABD";
    expect(replayEditableText(host).startsWith("ABD")).toBe(true);
    patch.revert();
    expect(html(host)).toBe("<p>ABD</p>");
  });

  it("keeps the page's text when it is just what the prediction showed", () => {
    const host = editor("<p>AB</p>");
    const { patch, ok } = patchText(host, 2, 2, "C");
    expect(ok).toBe(true);
    const text = host.childNodes[0]!.childNodes[0] as unknown as TestText;
    expect(text.data).toBe("ABC");
    text.data = "ABC";
    expect(replayEditableText(host)).toBe("ABC");
    patch.revert();
    expect(html(host)).toBe("<p>ABC</p>");
  });

  it("is made again from the replay as it is now on every draw", () => {
    const host = editor("<p>ABCD</p>");
    const patch = createInPlacePatch();
    expect(patch.apply(host, 2, 3, [{ text: "" }], "ABD")).toBe(true);
    expect(patch.apply(host, 2, 3, [{ text: "x" }], "ABxD")).toBe(true);
    expect(host.shown()).toBe("[ABxD]");
    expect(replayEditableText(host)).toBe("ABCD");
    patch.revert();
    expect(html(host)).toBe("<p>ABCD</p>");
  });

  it("leaves the replay alone when it cannot show the text exactly", () => {
    const host = editor("<p>AB</p>");
    const before = html(host);
    const patch = createInPlacePatch();
    expect(patch.apply(host, 0, 1, [{ text: "x" }], "something else")).toBe(false);
    expect(html(host)).toBe(before);
    expect(patch.host()).toBeNull();
    expect(pageView(host)).toBeUndefined();
  });

  it("measures offsets as shown: points and offsets past hidden nodes", () => {
    const host = editor("<p>AB</p><p>CD</p>");
    patchText(host, 2, 3, "");
    const view = shownView(host);
    const first = host.childNodes[0]!;
    const point = viewPoint(host, 3, view);
    expect(point).not.toBeNull();
    expect(first.contains(point!.container as unknown as TestNode)).toBe(true);
    expect(viewOffset(host, point!.container, point!.offset, view)).toBe(3);
    // A point in the hidden paragraph is not on screen.
    const hidden = host.childNodes[1]!.childNodes[0]!;
    expect(viewOffset(host, hidden as unknown as Node, 0, view)).toBe(-1);
  });
});
