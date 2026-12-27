// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { editHash, type Up } from "@mirror/protocol";
import { createFocusFollower, followsFocusByItself, typesText } from "./focus-follow";
import { attachKeyCapture } from "./keys";

type Listener = (event: never) => void;

class FakeElement {
  readonly nodeType = 1;
  isConnected = true;
  isContentEditable = false;
  parentElement: FakeElement | null = null;
  disabled = false;
  readOnly = false;
  type = "text";
  value = "";
  childNodes: FakeElement[] = [];
  focus = vi.fn(() => {
    this.doc.activeElement = this;
  });
  constructor(
    readonly tagName: string,
    readonly doc: FakeDocument,
  ) {}
  get ownerDocument() {
    return this.doc;
  }
  readonly attributes = new Map<string, string>();
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  closest() {
    return null;
  }
}

class FakeDocument {
  readonly listeners = new Map<string, Set<Listener>>();
  activeElement: FakeElement | null = null;
  focused = true;
  selection = {
    isCollapsed: true,
    rangeCount: 0,
    anchorNode: null as unknown,
    setBaseAndExtent: vi.fn(),
  };
  fields: FakeElement[] = [];
  querySelectorAll() {
    return this.fields;
  }
  hasFocus() {
    return this.focused;
  }
  getSelection() {
    return this.selection;
  }
  addEventListener(type: string, listener: Listener) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }
  fire(type: string, event: object) {
    for (const listener of this.listeners.get(type) ?? []) listener(event as never);
  }
}

beforeEach(() => vi.stubGlobal("Element", FakeElement));
afterEach(() => vi.unstubAllGlobals());

function setup(
  followsByItself = true,
  carry: (field: Element, text: string) => void = () => undefined,
  handOver: (gone: Element, field: Element) => boolean = () => false,
) {
  const doc = new FakeDocument();
  const body = new FakeElement("BODY", doc);
  const field = new FakeElement("INPUT", doc);
  const nodes = new Map<number, FakeElement>([
    [1, body],
    [5, field],
  ]);
  let hiddenFocused = false;
  const hidden = {
    focus: vi.fn(() => (hiddenFocused = true)),
    hasFocus: () => hiddenFocused,
    blur: vi.fn(() => (hiddenFocused = false)),
  };
  const focusMirror = vi.fn();
  const press = { outstanding: false };
  const typed = { outstanding: false };
  /** Fields that lie behind the page's picture. */
  const unseen = new Set<FakeElement>();
  const follower = createFocusFollower({
    rootDoc: doc as unknown as Document,
    getNode: (id) => (nodes.get(id) ?? null) as unknown as Node | null,
    hiddenKeyboard: () => hidden,
    followsByItself,
    focusMirror,
    carry,
    handOver,
    pressOutstanding: () => press.outstanding,
    outstanding: () => typed.outstanding,
    sees: (field) => !unseen.has(field as unknown as FakeElement),
  });
  follower.watch(doc as unknown as Document);
  return { doc, body, field, follower, hidden, focusMirror, nodes, press, typed, unseen };
}

const key = (target: FakeElement, k: string, extra: Record<string, unknown> = {}) =>
  ({
    target,
    key: k,
    code: k.length === 1 ? `Key${k.toUpperCase()}` : k,
    keyCode: 0,
    isTrusted: true,
    isComposing: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    preventDefault: vi.fn(),
    ...extra,
  }) as unknown as KeyboardEvent;

describe("focus following", () => {
  it("focuses the mirror field the remote page focused, on a desktop with the mirror focused", () => {
    const { field, follower } = setup();
    follower.remoteFocus({ id: 5, editable: true });
    expect(field.focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it("leaves focus alone while the person is busy here, or the mirror is not focused", () => {
    const { doc, field, follower } = setup();
    doc.fire("compositionstart", {});
    follower.remoteFocus({ id: 5, editable: true });
    doc.fire("compositionend", {});
    doc.fire("pointerdown", {});
    follower.remoteFocus({ id: 5, editable: true });
    doc.fire("pointerup", {});
    doc.selection = { ...doc.selection, isCollapsed: false, rangeCount: 1, anchorNode: null };
    follower.remoteFocus({ id: 5, editable: true });
    doc.selection = { ...doc.selection, isCollapsed: true, rangeCount: 0, anchorNode: null };
    doc.focused = false;
    follower.remoteFocus({ id: 5, editable: true });
    expect(field.focus).not.toHaveBeenCalled();
  });

  it("never moves focus by itself on a touch device", () => {
    const { field, hidden, follower } = setup(false);
    follower.remoteFocus({ id: 5, editable: true });
    follower.remoteFocus({ id: 99, editable: true });
    expect(field.focus).not.toHaveBeenCalled();
    expect(hidden.focus).not.toHaveBeenCalled();
  });

  it("uses the hidden textarea for a remote field the mirror does not have", () => {
    const { hidden, follower } = setup();
    follower.remoteFocus({ id: 99, editable: true });
    expect(hidden.focus).toHaveBeenCalledOnce();
  });

  it("goes on in the page's field once that shows all that was typed into the hidden one", () => {
    const { field, follower, hidden, nodes, typed } = setup();
    nodes.delete(5);
    follower.remoteFocus({ id: 5, editable: true });
    expect(hidden.hasFocus()).toBe(true);
    nodes.set(5, field);
    const holds = (text: string, at = text.length) =>
      follower.settled({ node: 5, len: text.length, hash: editHash(text), sel: [at, at] });
    let composing = true;
    Object.assign(hidden, { composing: () => composing });
    field.value = "one";
    holds("one");
    composing = false;
    // This replay is behind, or the page's caret is not where it would be here; or more is on its way.
    follower.settled(undefined);
    holds("one two");
    holds("one", 1);
    typed.outstanding = true;
    holds("one");
    follower.look();
    expect(field.focus).not.toHaveBeenCalled();
    typed.outstanding = false;
    follower.look();
    expect(field.focus).toHaveBeenCalledOnce();
  });

  it("gives the keys back to the mirror when the remote page has no field focused", () => {
    const { hidden, follower, focusMirror } = setup();
    follower.remoteFocus({ id: 99, editable: true });
    follower.remoteFocus({ id: 1, editable: false });
    expect(hidden.blur).toHaveBeenCalledOnce();
    expect(focusMirror).toHaveBeenCalledOnce();
  });

  describe("while the page has not acknowledged the person's last press", () => {
    const edit = (node: number) => ({ node, len: 0, hash: "", sel: [0, 0] as [number, number] });

    it("does not take focus back to where the page's was before that press", () => {
      const { field, follower, press } = setup();
      press.outstanding = true;
      follower.remoteFocus({ id: 5, editable: true });
      follower.settled(edit(5));
      expect(field.focus).not.toHaveBeenCalled();
      // The press took the page's focus to another field.
      press.outstanding = false;
      follower.settled(edit(6));
      follower.settled(edit(5));
      expect(field.focus).not.toHaveBeenCalled();
    });

    it("follows the report once the page's focus proves to be there still", () => {
      for (const told of [edit(5), undefined]) {
        const { field, follower, press } = setup();
        press.outstanding = true;
        follower.remoteFocus({ id: 5, editable: true });
        press.outstanding = false;
        follower.settled(told);
        expect(field.focus).toHaveBeenCalledOnce();
      }
    });
  });

  describe("when the page takes away the field someone is typing in", () => {
    /** Typed in the field, which the page then replaced with a new one, focused remotely. */
    function stranded(followsByItself: boolean) {
      const ctx = setup(followsByItself);
      ctx.field.focus();
      ctx.doc.fire("keydown", { target: ctx.field });
      ctx.field.isConnected = false;
      ctx.doc.activeElement = ctx.body;
      return ctx;
    }

    it("follows to the page's new field, also on a touch device", () => {
      const { doc, field, follower } = stranded(false);
      field.isConnected = true; // The new field: id 5 now names it.
      field.focus.mockClear();
      doc.activeElement = null;
      follower.remoteFocus({ id: 5, editable: true });
      expect(field.focus).toHaveBeenCalledOnce();
    });

    it("follows on a desktop even when the mirror lost its focus with the field", () => {
      const { doc, field, follower } = stranded(true);
      field.isConnected = true;
      field.focus.mockClear();
      doc.focused = false;
      follower.remoteFocus({ id: 5, editable: true });
      expect(field.focus).toHaveBeenCalledOnce();
    });

    it("gives a phone no hidden field for one the mirror does not show", () => {
      const { hidden, follower } = stranded(false);
      follower.remoteFocus({ id: 99, editable: true });
      expect(hidden.focus).not.toHaveBeenCalled();
    });

    it("does not follow once the person pressed somewhere else", () => {
      const { doc, field, follower } = stranded(false);
      field.isConnected = true;
      field.focus.mockClear();
      doc.fire("pointerdown", {});
      doc.fire("pointerup", {});
      follower.remoteFocus({ id: 5, editable: true });
      expect(field.focus).not.toHaveBeenCalled();
    });
  });

  describe("when the page replaces the field someone is typing in, in one change", () => {
    /** A composer being typed in, removed with a new one just like it put in its place. */
    function replaced(followsByItself: boolean, label = "Write your prompt", id = "composer") {
      const ctx = setup(followsByItself);
      const make = (aria: string, name: string) => {
        const editor = new FakeElement("DIV", ctx.doc);
        editor.isContentEditable = true;
        if (name !== "") editor.attributes.set("id", name);
        editor.attributes.set("aria-label", aria);
        return editor;
      };
      const old = make("Write your prompt", id && "composer");
      const next = make(label, id);
      ctx.doc.fields = [old, next];
      old.focus();
      ctx.doc.fire("keydown", { target: old });
      old.isConnected = false;
      ctx.doc.activeElement = ctx.body;
      ctx.doc.fire("focusout", { target: old, relatedTarget: null });
      return { ...ctx, next };
    }

    it("focuses the new one at once, with the caret at its end, also on a phone", async () => {
      for (const followsByItself of [true, false]) {
        const { doc, next } = replaced(followsByItself);
        await Promise.resolve();
        expect(next.focus).toHaveBeenCalledWith({ preventScroll: true });
        expect(doc.activeElement).toBe(next);
        expect(doc.selection.setBaseAndExtent).toHaveBeenCalledWith(next, 0, next, 0);
      }
    });

    it.each([
      ["in the same change", false],
      ["after it", true],
    ])("goes on in it, seen through the picture or not yet, told so %s", async (_, later) => {
      const { doc, next, follower, hidden, nodes, unseen } = replaced(true);
      nodes.set(6, next);
      unseen.add(next);
      if (later) await Promise.resolve();
      follower.remoteFocus({ id: 6, editable: true });
      follower.remoteFocus({ id: 6, editable: true });
      expect(doc.activeElement).toBe(next);
      expect(hidden.focus).not.toHaveBeenCalled();
      // It stays behind the picture after all, and another report says that the page is there.
      follower.look();
      follower.remoteFocus({ id: 6, editable: true });
      expect(hidden.focus).toHaveBeenCalled();
    });

    it("carries the keys as the page's text, not as typing", async () => {
      const carried: Array<[unknown, string]> = [];
      const ctx = setup(true, (field, text) => {
        carried.push([field, text]);
        return true;
      });
      const make = () => {
        const editor = new FakeElement("TEXTAREA", ctx.doc);
        editor.attributes.set("id", "composer");
        return editor;
      };
      const old = make();
      const next = make();
      ctx.doc.fields = [old, next];
      old.focus();
      old.value = "sent text";
      ctx.doc.fire("keydown", { type: "keydown", key: "Enter", target: old });
      old.value = "sent textab";
      old.isConnected = false;
      ctx.doc.activeElement = ctx.body;
      const execCommand = vi.fn();
      (ctx.doc as unknown as { execCommand: unknown }).execCommand = execCommand;
      ctx.doc.fire("focusout", { target: old, relatedTarget: null });
      await Promise.resolve();
      expect(ctx.doc.activeElement).toBe(next);
      // "ab" reached the page's new field already: typed in here, it would go there again.
      expect(carried).toEqual([[next, "ab"]]);
      expect(execCommand).not.toHaveBeenCalled();
    });

    /** Hybrid input's view of carrying: a composer typed on in after Enter, then removed. */
    function carrying(handOver?: (gone: Element, field: Element) => boolean) {
      const carried: Array<[unknown, string]> = [];
      const ctx = setup(
        true,
        (field, text) => {
          carried.push([field, text]);
          return true;
        },
        handOver,
      );
      const make = () => {
        const editor = new FakeElement("TEXTAREA", ctx.doc);
        editor.attributes.set("id", "composer");
        return editor;
      };
      const old = make();
      const next = make();
      old.focus();
      old.value = "sent text";
      ctx.doc.fire("keydown", { type: "keydown", key: "Enter", target: old });
      old.value = "sent textab";
      ctx.doc.fire("keydown", { type: "keydown", key: "b", target: old });
      old.isConnected = false;
      ctx.doc.activeElement = ctx.body;
      return { ...ctx, carried, old, next };
    }

    it("carries all the keys when the new field shows the page's echo of some", async () => {
      const { doc, old, next, carried } = carrying();
      doc.fields = [old, next];
      // The page's echo of "a" came with its new field; "b" is still on its way.
      next.value = "a";
      doc.fire("focusout", { target: old, relatedTarget: null });
      await Promise.resolve();
      expect(doc.activeElement).toBe(next);
      expect(carried).toEqual([[next, "ab"]]);
    });

    it("carries the keys into the field the page focuses in a later change", async () => {
      const { doc, old, next, carried, follower, nodes } = carrying();
      doc.fields = [old];
      doc.fire("focusout", { target: old, relatedTarget: null });
      await Promise.resolve();
      expect(carried).toEqual([]);
      // The page's new field and its focus report come after the removal.
      doc.fields = [next];
      nodes.set(9, next);
      follower.remoteFocus({ id: 9, editable: true });
      expect(doc.activeElement).toBe(next);
      expect(carried).toEqual([[next, "ab"]]);
      // Once only.
      follower.remoteFocus({ id: 9, editable: true });
      expect(carried).toHaveLength(1);
    });

    it("lets hybrid input hand over a field that still waited for the page's text", async () => {
      const handOver = vi.fn(() => true);
      const { doc, old, next, carried } = carrying(handOver);
      doc.fields = [old, next];
      doc.fire("focusout", { target: old, relatedTarget: null });
      await Promise.resolve();
      expect(handOver).toHaveBeenCalledWith(old, next);
      expect(carried).toEqual([]);
    });

    it("leaves a field that is another one alone, by its name, or its labels where it has none", async () => {
      for (const [label, id] of [
        ["Write your prompt", "search"],
        ["Search", ""],
      ] as const) {
        const { next } = replaced(true, label, id);
        await Promise.resolve();
        expect(next.focus).not.toHaveBeenCalled();
      }
    });

    it("knows a composer by its name, which says something else in a conversation", async () => {
      const { next } = replaced(false, "Write a reply");
      await Promise.resolve();
      expect(next.focus).toHaveBeenCalled();
    });
  });

  it("detects desktops", () => {
    const view = (ua: string, coarse: boolean) =>
      ({
        navigator: { userAgent: ua },
        matchMedia: () => ({ matches: coarse }),
      }) as unknown as Window;
    expect(followsFocusByItself(view("Mozilla/5.0 (X11; Linux x86_64)", false))).toBe(true);
    expect(followsFocusByItself(view("Mozilla/5.0 (iPhone) Mobile", false))).toBe(false);
    expect(followsFocusByItself(view("Mozilla/5.0 (X11; Linux x86_64)", true))).toBe(false);
  });
});

describe("typing outside any mirror field", () => {
  function capture(remoteEditable: boolean | null) {
    const ctx = setup();
    const sent: Up[] = [];
    if (remoteEditable !== null) {
      ctx.doc.focused = false; // Only the key routes; nothing moved by itself.
      ctx.follower.remoteFocus({ id: remoteEditable ? 99 : 1, editable: remoteEditable });
    }
    attachKeyCapture({
      doc: ctx.doc as unknown as Document,
      tab: "T1",
      getNodeId: () => 1,
      send: (message) => sent.push(message),
      routeTyping: ctx.follower.routeTyping,
    });
    return { ...ctx, sent };
  }

  it("keeps single-key shortcuts raw when the remote page has no field focused", () => {
    const { body, sent, hidden } = capture(false);
    const event = key(body, "j");
    (body.doc as FakeDocument).fire("keydown", event);
    expect(sent).toMatchObject([{ t: "key", kind: "down", key: "j" }]);
    expect(hidden.focus).not.toHaveBeenCalled();
  });

  it("routes letters and IME keys to where the remote page types", () => {
    const { body, doc, sent, hidden } = capture(true);
    doc.fire("keydown", key(body, "Process", { keyCode: 229 }));
    expect(hidden.focus).toHaveBeenCalledOnce();
    expect(sent).toEqual([]);
    doc.fire("keyup", key(body, "Process", { code: "Process", keyCode: 229 }));
    expect(sent).toEqual([]);
  });

  it("leaves shortcuts with modifiers and non-text keys alone", () => {
    const { body, doc, sent, hidden } = capture(true);
    doc.fire("keydown", key(body, "c", { ctrlKey: true }));
    doc.fire("keydown", key(body, "ArrowDown"));
    expect(hidden.focus).not.toHaveBeenCalled();
    expect(sent).toMatchObject([{ key: "ArrowDown" }]);
  });

  it("classifies typing keys", () => {
    expect(typesText(key(new FakeElement("DIV", new FakeDocument()), "中"))).toBe(true);
    expect(typesText(key(new FakeElement("DIV", new FakeDocument()), "Enter"))).toBe(false);
    expect(typesText(key(new FakeElement("DIV", new FakeDocument()), "a", { altKey: true }))).toBe(
      false,
    );
  });
});
