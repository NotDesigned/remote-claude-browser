/**
 * A small fake DOM for the hybrid input tests: enough of elements, text fields and events to drive
 * them without a browser. Test-only.
 */
type Listener = (event: never) => void;

export class FakeEventTarget {
  readonly listeners = new Map<string, Set<Listener>>();
  addEventListener(type: string, listener: Listener) {
    let set = this.listeners.get(type);
    if (set === undefined) this.listeners.set(type, (set = new Set()));
    set.add(listener);
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }
  /** Calls the listeners; returns the event (check `defaultPrevented`). */
  emit<T extends FakeEvent>(event: T): T {
    (event as { target: unknown }).target ??= this;
    for (const listener of [...(this.listeners.get(event.type) ?? [])]) listener(event as never);
    return event;
  }
}

export interface FakeEvent {
  type: string;
  isTrusted: boolean;
  target?: unknown;
  defaultPrevented: boolean;
  preventDefault(): void;
  [key: string]: unknown;
}

export function fakeEvent(type: string, init: Record<string, unknown> = {}): FakeEvent {
  const event: FakeEvent = {
    type,
    isTrusted: true,
    defaultPrevented: false,
    preventDefault() {
      event.defaultPrevented = true;
    },
    getModifierState: () => false,
    ...init,
  };
  return event;
}

export class FakeElement extends FakeEventTarget {
  readonly nodeType = 1;
  readonly attributes = new Map<string, string>();
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  isConnected = true;
  isContentEditable = false;
  disabled = false;
  readOnly = false;
  textContent: string | null = "";
  value = "";
  type = "text";
  selectionStart: number | null = 0;
  selectionEnd: number | null = 0;
  selectionDirection: "forward" | "backward" | "none" = "none";
  readonly tagName: string;
  constructor(
    tag: string,
    readonly ownerDocument: FakeDocument,
  ) {
    super();
    this.tagName = tag.toUpperCase();
  }
  get nodeName() {
    return this.tagName;
  }
  get childNodes() {
    return this.children;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  append(...nodes: FakeElement[]) {
    for (const node of nodes) this.appendChild(node);
  }
  appendChild(node: FakeElement) {
    node.parentElement = this;
    this.children.push(node);
    return node;
  }
  remove() {
    if (this.parentElement)
      this.parentElement.children = this.parentElement.children.filter((child) => child !== this);
    this.parentElement = null;
    this.isConnected = false;
  }
  closest(selector: string): FakeElement | null {
    const tags = selector.split(",").map((part) => part.trim());
    let current: FakeElement | null = this;
    while (current !== null) {
      for (const tag of tags) {
        if (tag === "[contenteditable]" && current.attributes.has("contenteditable"))
          return current;
        if (tag.toUpperCase() === current.tagName) return current;
      }
      current = current.parentElement;
    }
    return null;
  }
  focus() {
    const doc = this.ownerDocument;
    if (doc.activeElement === this) return;
    const previous = doc.activeElement;
    doc.activeElement = this;
    previous?.emit(fakeEvent("blur"));
    this.emit(fakeEvent("focus"));
  }
  blur() {
    if (this.ownerDocument.activeElement !== this) return;
    this.ownerDocument.activeElement = null;
    this.emit(fakeEvent("blur"));
  }
  setSelectionRange(start: number, end: number, direction: "forward" | "backward" = "forward") {
    this.selectionStart = start;
    this.selectionEnd = end;
    this.selectionDirection = direction;
  }
  contains(node: unknown): boolean {
    for (let current = node as FakeElement | null; current; current = current.parentElement)
      if (current === this) return true;
    return false;
  }
}

export class FakeDocument extends FakeEventTarget {
  activeElement: FakeElement | null = null;
  readonly body: FakeElement;
  constructor() {
    super();
    this.body = new FakeElement("body", this);
  }
  createElement(tag: string) {
    return new FakeElement(tag, this);
  }
}
