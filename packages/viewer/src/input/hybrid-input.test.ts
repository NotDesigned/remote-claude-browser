// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { editHash, normalizeEditableText, type InputUp, type Up } from "@mirror/protocol";
import {
  createHybridInput,
  createHybridLab,
  ENGAGED_MS,
  KEPT_MS,
  LATE_WORD_MS,
  LAYOUT_MS,
  MUTATION_CHECK_MS,
  RELEASE_MS,
} from "./hybrid-input";
import { editableFieldText, type HybridField } from "./hybrid-field";
import { play, type FieldState, type Sel } from "./hybrid-plan";
import type { SettledAck } from "./input-seq";
import { FakeDocument, FakeElement, fakeEvent } from "./fake-dom";
import { SEND_CONTROLS } from "./page-controls";

/** An editing host as hybrid input sees it: its text and selection, changed by the test. */
function fakeEditable(element: FakeElement) {
  const state: FieldState = { text: "", anchor: 0, head: 0 };
  const field: HybridField = {
    element: element as never,
    kind: "editable",
    singleLine: false,
    read: () => ({ ...state }),
    text: () => state.text,
    write(text: string, sel: Sel) {
      state.text = text;
      state.anchor = sel.anchor;
      state.head = sel.head;
    },
    surround(before: string, after: string) {
      state.text = before + state.text + after;
      state.anchor += before.length;
      state.head += before.length;
    },
    cutBefore(offset: number) {
      state.text = state.text.slice(offset);
      state.anchor -= offset;
      state.head -= offset;
    },
    line: () => null,
  };
  return { state, field };
}

function setup(
  options: { editable?: boolean; tag?: string; pressOutstanding?: () => boolean } = {},
) {
  const doc = new FakeDocument();
  let field = doc.createElement(options.editable ? "div" : (options.tag ?? "textarea"));
  if (options.editable) {
    field.isContentEditable = true;
    field.setAttribute("contenteditable", "true");
  }
  doc.body.append(field);
  const other = doc.createElement("button");
  doc.body.append(other);
  let editable = options.editable ? fakeEditable(field) : null;
  /** The field, and what it was before the page put it in another place: the replay calls each by one id. */
  const sameFields = [field];
  // A second editing host, for a composer the page mounts in place of the first.
  const next = doc.createElement("div");
  next.isContentEditable = true;
  next.setAttribute("contenteditable", "true");
  const nextEditable = fakeEditable(next);
  const sent: Up[] = [];
  const typed: InputUp[] = [];
  let stamped = 0;
  let settledTo = 0;
  let clock = 1_000;
  const timers = new Map<number, { at: number; callback: () => void }>();
  let timerIds = 0;
  const lab = createHybridLab();
  const echoed: number[] = [];
  const reconciles: number[] = [];
  /** For another text than there is here. */
  const others: boolean[] = [];
  const passed: number[] = [];
  const broke: number[] = [];
  const pastedFiles: File[][] = [];
  const hybrid = createHybridInput({
    active: () => true,
    tab: () => "t",
    send: (message) => {
      sent.push(message);
      if (message.t === "key" || message.t === "text") stamped = typed.push(message);
      return true;
    },
    lastStamped: () => stamped,
    outstanding: () => stamped - settledTo,
    onItsWay: () => typed.slice(settledTo),
    pressOutstanding: options.pressOutstanding ?? (() => false),
    getNodeId: (node) => (sameFields.includes(node as never) ? 7 : -1),
    nodeFor: (id) => (id === 7 ? (field as never) : null),
    echo: {
      input: (focus) => echoed.push(focus.nodeId),
      sent: () => undefined,
    },
    passed: (_field, offset) => passed.push(offset),
    broke: (_field, offset) => broke.push(offset),
    reconcile: (_node, isOther = false) => {
      reconciles.push(stamped);
      others.push(isOther);
      return true;
    },
    onPasteFiles: (files) => pastedFiles.push(files),
    ...(editable === null
      ? {}
      : {
          fieldFor: (element: Element) =>
            element === (next as never) ? nextEditable.field : editable!.field,
        }),
    lab,
    now: () => clock,
    setTimer: (callback, ms) => {
      timers.set(++timerIds, { at: clock + ms, callback });
      return timerIds;
    },
    clearTimer: (timer) => void timers.delete(timer as number),
  });
  const detach = hybrid.attach(doc as never);
  hybrid.remoteFocus({ id: 7, editable: true });

  const read = (): FieldState =>
    editable !== null
      ? { ...editable.state }
      : { text: field.value, anchor: field.selectionStart!, head: field.selectionEnd! };
  const set = (text: string, anchor = text.length, head = anchor) => {
    if (editable !== null) Object.assign(editable.state, { text, anchor, head });
    else {
      field.value = text;
      field.setSelectionRange(Math.min(anchor, head), Math.max(anchor, head));
      field.selectionDirection = head < anchor ? "backward" : "forward";
    }
  };
  const emit = (type: string, init: Record<string, unknown> = {}) =>
    doc.emit(fakeEvent(type, { target: field, ...init }));
  const focus = () => {
    field.focus();
    emit("focusin");
  };
  /** The person types `text` at the caret (or over the selection), one key at a time. */
  const type = (text: string) => {
    for (const character of text) {
      emit("keydown", { key: character, code: `Key${character.toUpperCase()}` });
      emit("beforeinput", { inputType: "insertText", data: character, isComposing: false });
      const { text: value, anchor, head } = read();
      const from = Math.min(anchor, head);
      const to = Math.max(anchor, head);
      set(value.slice(0, from) + character + value.slice(to), from + character.length);
      emit("input", { inputType: "insertText", data: character, isComposing: false });
      emit("keyup", { key: character, code: `Key${character.toUpperCase()}` });
    }
  };
  /** Into the picture's hidden field, say. */
  const typeElsewhere = (insert: string) => {
    stamped = typed.push({ t: "text", tab: "t", insert });
  };
  /** A native edit of another kind (paste, autocorrect, dictation, deletion): the field after it. */
  const edit = (inputType: string, text: string, anchor = text.length, head = anchor) => {
    emit("beforeinput", { inputType, isComposing: false });
    set(text, anchor, head);
    emit("input", { inputType, isComposing: false });
  };
  /**
   * The page acknowledges everything sent, or all `until` there; its field `node` holds `text`, selected
   * at `sel`.
   */
  const settle = (
    text: string,
    sel: [number, number] = [text.length, text.length],
    node = 7,
    len = text.length,
    until = stamped,
  ) => {
    settledTo = until;
    // As the agent says it (fence.ts): nothing of line breaks at the end.
    const end = normalizeEditableText(text).length;
    const ack: SettledAck = {
      tab: "t",
      iseq: until,
      mode: "page",
      fenced: true,
      edit: {
        node,
        len: len === text.length ? end : len,
        // A password's hash is never told.
        hash: len === text.length ? editHash(text) : "",
        sel: len === text.length ? [Math.min(sel[0], end), Math.min(sel[1], end)] : sel,
        // Which the gateway adds from the page's nodes (editor-breaks.ts).
        ...(editable === null ? {} : { breaks: text.split("\n").length - 1 }),
      },
      final: until === stamped,
    };
    hybrid.settled(ack);
  };
  /** And it has its focus in no field by then. */
  const settleOutside = (until = stamped) => {
    settledTo = until;
    const final = until === stamped;
    const ack = { tab: "t", iseq: until, mode: "page", fenced: true, edit: null, final };
    hybrid.settled(ack as unknown as SettledAck);
  };
  const advance = (ms: number) => {
    clock += ms;
    for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
      if (timer.at > clock) continue;
      timers.delete(id);
      timer.callback();
    }
  };
  /** What was sent, key presses (downs only) and text, in a short form. */
  const log = () =>
    sent.flatMap((message) => {
      if (message.t === "text") return [`text:${message.insert}`];
      if (message.t !== "key" || message.kind !== "down")
        return message.t === "key" ? [] : [message.t];
      const mods = (message.mods & 2 ? "Ctrl+" : "") + (message.mods & 8 ? "Shift+" : "");
      return [message.text !== undefined ? `char:${message.text}` : `${mods}${message.key}`];
    });
  const clear = () => {
    sent.length = 0;
  };
  return {
    /** The replay is built anew: its document's listeners go, and come back. */
    rebuilt: () => {
      detach();
      hybrid.attach(doc as never);
    },
    /** So is a value field, holding what the page's snapshot has. */
    rebuiltField: (value: string) => {
      const state = hybrid.restoreHook.capture({} as never)!;
      detach();
      const built = doc.createElement(options.tag ?? "textarea");
      built.type = field.type;
      built.value = value;
      field = built;
      hybrid.restoreHook.restore({} as never, state, { getNode: () => built as never });
      hybrid.attach(doc as never);
    },
    /** The page puts the field in another place, where it holds `text`: the replay has it anew. */
    moved: (text: string) => {
      const played = hybrid.playing();
      field.remove();
      if (doc.activeElement === field) doc.activeElement = null;
      const anew = doc.createElement(field.tagName);
      anew.isContentEditable = field.isContentEditable;
      for (const [name, value] of field.attributes) anew.setAttribute(name, value);
      doc.body.append(anew);
      sameFields.push((field = anew));
      if (editable === null) field.value = text;
      else {
        editable = fakeEditable(field);
        editable.state.text = text;
      }
      played();
    },
    doc,
    get field() {
      return field;
    },
    next,
    nextState: nextEditable.state,
    other,
    hybrid,
    sent,
    lab,
    echoed,
    reconciles,
    others,
    passed,
    broke,
    pastedFiles,
    read,
    set,
    emit,
    focus,
    type,
    typeElsewhere,
    edit,
    settle,
    settleOutside,
    advance,
    log,
    clear,
    outstanding: () => stamped - settledTo,
    stamped: () => stamped,
    get editable() {
      return editable;
    },
  };
}

/** How many ways of typing each kind of field is tried with. */
const SEEDS = Number(process.env.TYPING_SEEDS ?? 40);

/** The person sends a message, as the page tells: the next Enter there is taken to do the same. */
const sendsOne = (t: ReturnType<typeof setup>) => {
  t.type("sent");
  t.settle("sent");
  pressEnter(t);
  t.settle("");
  t.clear();
};

/** The person presses Enter: a text area breaks its line by itself, where that is left to it. */
const pressEnter = (t: ReturnType<typeof setup>) => {
  if (!t.emit("keydown", { key: "Enter", code: "Enter" }).defaultPrevented) {
    const { text, anchor, head } = t.read();
    const from = Math.min(anchor, head);
    t.edit(
      "insertLineBreak",
      `${text.slice(0, from)}\n${text.slice(Math.max(anchor, head))}`,
      from + 1,
    );
  }
  t.emit("keyup", { key: "Enter", code: "Enter" });
};

describe("hybrid input: delivery", () => {
  it("reads an editing host's no-break spaces as spaces, as the page measures them", () => {
    const text = { nodeType: 3, nodeName: "#text", textContent: "a\u00a0b\u00a0\u00a0c" };
    expect(editableFieldText(text as unknown as Node)).toBe("a b  c");
  });

  it("sends typed keys as keys, and never the field's whole text", () => {
    const t = setup();
    t.focus();
    t.type("hi");
    expect(t.log()).toEqual(["char:h", "char:i"]);
    expect(t.sent.some((message) => message.t === "value")).toBe(false);
    expect(t.hybrid.model()).toMatchObject({ text: "hi", anchor: 2, head: 2, selKnown: true });
  });

  it("shows text carried into a composer the page mounted anew as the page's, not as typing", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("x");
    t.clear();
    // What was typed after sending reached the page's new composer already (focus-follow.ts), whose
    // first letter came with it. The rest is on its way, and is held back.
    t.set("a", 0);
    t.echoed.length = 0;
    t.hybrid.carry(t.field as never, "ab");
    expect(t.read()).toEqual({ text: "ab", anchor: 2, head: 2 });
    expect(t.echoed.length).toBeGreaterThan(0);
    expect(t.log()).toEqual([]);
    t.type("c");
    expect(t.read().text).toBe("abc");
    expect(t.log()).toEqual(["char:c"]);
    expect(t.hybrid.model()).toMatchObject({ text: "abc", anchor: 3, selKnown: true });
    // Its own nodes come with its copy.
    t.settle("abc");
    expect(t.reconciles.length).toBeGreaterThan(0);
  });

  it("hands what was typed since on to the composer the page mounts after the one shown", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("x");
    // The replay shows the page's first new composer late; meanwhile "one" went out with Enter
    // and "tw" was typed after it, all into the page's second new composer.
    t.hybrid.carry(t.field as never, "");
    t.type("o");
    pressEnter(t);
    t.type("tw");
    // Now the replay shows that composer, with the page's echo of "t" only.
    t.doc.body.append(t.next);
    t.next.focus();
    t.nextState.text = "t";
    expect(t.hybrid.handOver(t.field as never, t.next as never)).toBe(true);
    expect(t.hybrid.model()).toMatchObject({ text: "tw", anchor: 2, head: 2, selKnown: true });
    expect(t.nextState).toEqual({ text: "tw", anchor: 2, head: 2 });
    expect(t.log()).toEqual(["char:x", "char:o", "Enter", "char:t", "char:w"]);
    // Once only.
    expect(t.hybrid.handOver(t.field as never, t.next as never)).toBe(false);
  });

  it("hands on what was typed after a press on Send, where the new composer has no more than that", () => {
    for (const [text, isNext] of [
      ["", true],
      ["t", true],
      ["draft", false],
    ] as const) {
      const t = setup({ editable: true });
      t.focus();
      t.type("one");
      t.settle("one");
      const send = t.doc.createElement("button");
      send.closest = () => send;
      t.doc.emit(fakeEvent("touchend", { target: send }));
      t.type("tw");
      t.doc.body.append(t.next);
      t.next.focus();
      t.nextState.text = text;
      expect(t.hybrid.handOver(t.field as never, t.next as never)).toBe(isNext);
      expect(t.nextState.text).toBe(isNext ? "tw" : "draft");
    }
  });

  it("leaves a composer alone that nothing was carried into, once everything is acknowledged", () => {
    const t = setup({ editable: true });
    t.focus();
    t.set("draft");
    t.hybrid.carry(t.field as never, "");
    // Typed here, as in any field (the page's caret is found first: nothing told where it is).
    t.type("s");
    expect(t.log()).toEqual(["Ctrl+a", "ArrowRight", "char:s"]);
    expect(t.read().text).toBe("drafts");
  });

  it("says with an IME's text where the page's caret must be: the page may have moved it", () => {
    const t = setup();
    const compose = (text: string, caret: number) => {
      t.emit("compositionstart", { data: "" });
      const { text: before, head } = t.read();
      t.set(before.slice(0, head) + text + before.slice(head), caret);
      t.emit("input", { inputType: "insertCompositionText", isComposing: true });
      t.emit("compositionend", { data: text });
    };
    const carets = () =>
      t.sent.flatMap((message) =>
        (message.t === "text" || message.t === "key") && message.caret ? [message.caret] : [],
      );
    t.focus();
    t.type("abcdef");
    expect(carets()).toEqual([]);
    t.settle("abcdef");
    t.clear();
    compose("你", 7);
    expect(t.log()).toEqual(["text:你"]);
    expect(carets()).toEqual([{ hash: editHash("abcdef"), at: 6, from: "end", presses: 0 }]);
    // Moved here since: it is where the arrows to there begin.
    t.settle("abcdef你");
    t.clear();
    t.set("abcdef你", 2);
    compose("好", 3);
    expect(t.log()).toEqual([...Array(5).fill("ArrowLeft"), "text:好"]);
    expect(carets()).toEqual([{ hash: editHash("abcdef你"), at: 7, from: "end", presses: 0 }]);
    expect(t.sent[0]).toHaveProperty("caret");
    // Not known at all: it starts from an end of the text itself.
    t.hybrid.remoteFocus(null);
    t.emit("mousedown", { target: t.field });
    t.clear();
    compose("吗", 4);
    expect(t.log()[0]).toBe("Ctrl+a");
    expect(carets()).toEqual([]);
  });

  it("sends an IME's text once its composition ends, nothing while it composes", () => {
    const t = setup();
    t.focus();
    t.emit("compositionstart", { data: "" });
    expect(t.hybrid.composing()).toBe(false);
    t.set("n");
    t.emit("input", { isComposing: true, inputType: "insertCompositionText" });
    t.set("ni");
    t.emit("input", { isComposing: true, inputType: "insertCompositionText" });
    expect(t.log()).toEqual([]);
    expect(t.hybrid.composing()).toBe(true);
    t.set("你");
    t.emit("compositionend", { data: "你" });
    expect(t.log()).toEqual(["text:你"]);
    expect(t.hybrid.composing()).toBe(false);
  });

  it("has nothing left to lose in a composition whose text a press on the send button sent", () => {
    const t = setup();
    t.focus();
    t.emit("compositionstart", { data: "" });
    t.set("hello");
    t.emit("input", { isComposing: true, inputType: "insertCompositionText" });
    t.emit("mousedown", { target: t.other });
    expect(t.log()).toEqual(["text:hello"]);
    expect(t.hybrid.composing()).toBe(false);
  });

  it("sends paste, autocorrect, dictation and deletions as the edit they made", () => {
    const t = setup();
    t.focus();
    t.type("I saw teh");
    t.clear();
    t.edit("insertReplacementText", "I saw the");
    t.edit("insertFromPaste", "I saw the\ncat");
    t.edit("insertText", "I saw the\ncat and dog");
    t.edit("deleteWordBackward", "I saw the\ncat and ");
    t.edit("deleteContentBackward", "I saw the\ncat and");
    expect(t.log()).toEqual([
      "Backspace",
      "Backspace",
      "text:he",
      "text:\ncat",
      "text: and dog",
      "Backspace",
      "Backspace",
      "Backspace",
      "Backspace",
    ]);
    expect(t.lab.edits).toBe(14);
  });

  it("uploads a pasted image, and types only the text that came with it", () => {
    const image = new File([], "image.png", { type: "image/png" });
    const clipboardData = (text: string) => ({
      getData: (type: string) => (type === "text/plain" ? text : ""),
      items: [{ kind: "file", getAsFile: () => image }],
    });
    const t = setup();
    t.focus();
    // The browser's own paste would put the image into the replay alone.
    expect(t.emit("paste", { clipboardData: clipboardData("") }).defaultPrevented).toBe(true);
    expect(t.log()).toEqual([]);
    expect(t.emit("paste", { clipboardData: clipboardData("look") }).defaultPrevented).toBe(true);
    expect(t.pastedFiles).toEqual([[image], [image]]);
    expect(t.read().text).toBe("look");
    expect(t.log()).toEqual(["text:look"]);
  });

  it("moves the page's caret where the person put theirs before typing there", () => {
    const t = setup();
    t.focus();
    t.type("hello");
    t.settle("hello");
    t.clear();
    // A tap in the field the page has focused: it stays here (localPress), the caret moves.
    expect(t.hybrid.localPress(t.field as never)).toBe(true);
    t.emit("mousedown");
    t.set("hello", 2);
    t.emit("selectionchange");
    t.advance(200);
    expect(t.log()).toEqual(["ArrowLeft", "ArrowLeft", "ArrowLeft"]);
    t.type("X");
    expect(t.log()).toEqual(["ArrowLeft", "ArrowLeft", "ArrowLeft", "char:X"]);
    expect(t.hybrid.model()).toMatchObject({ text: "heXllo", anchor: 3 });
  });

  it("moves it before the edit even without a selectionchange", () => {
    const t = setup();
    t.focus();
    t.type("hello");
    t.clear();
    t.set("hello", 0, 5);
    t.type("bye");
    // Select All, then the typed letters replace it.
    expect(t.log()).toEqual(["Ctrl+a", "char:b", "char:y", "char:e"]);
  });

  it("mirrors a selection with Shift+arrows, so a long press's selection is the page's", () => {
    const t = setup();
    t.focus();
    t.type("hello world");
    t.settle("hello world");
    t.clear();
    t.emit("touchstart");
    t.set("hello world", 6, 11);
    t.emit("selectionchange");
    t.emit("touchend");
    t.advance(200);
    expect(t.log()).toEqual(
      ["ArrowLeft", ...Array(5).fill("ArrowLeft"), ...Array(5).fill("Shift+ArrowRight")].slice(1),
    );
    expect(t.hybrid.model()).toMatchObject({ anchor: 6, head: 11 });
  });

  it("does not move the page's caret for a selection move the person did not make", () => {
    const t = setup();
    t.focus();
    t.type("hello");
    t.settle("hello");
    t.advance(ENGAGED_MS + 10);
    t.clear();
    t.set("hello", 0);
    t.emit("selectionchange");
    t.advance(200);
    expect(t.log()).toEqual([]);
  });

  it("does not count a finger that was down when the replay was rebuilt as still there", () => {
    const t = setup();
    t.focus();
    t.type("hello");
    t.settle("hello");
    t.emit("touchstart");
    t.rebuilt();
    t.focus();
    t.advance(ENGAGED_MS + 10);
    t.clear();
    t.set("hello", 0);
    t.emit("selectionchange");
    t.advance(200);
    expect(t.log()).toEqual([]);
  });

  it("starts from an end of the field where the page's caret is not known", () => {
    const t = setup();
    t.set("hello");
    t.focus();
    t.type("!");
    expect(t.log()).toEqual(["Ctrl+a", "ArrowRight", "char:!"]);
  });

  it.each([true, false])(
    "sends Enter after the edits before it, naming the field it was pressed in (an editor: %s)",
    (editable) => {
      const t = setup({ editable });
      t.focus();
      t.type("hi");
      pressEnter(t);
      const [down, up] = t.sent.slice(-2);
      expect(down).toMatchObject({ key: "Enter", kind: "down", mods: 0, expect: { node: 7 } });
      expect(up).toMatchObject({ key: "Enter", kind: "up" });
      expect(t.log()).toEqual(["char:h", "char:i", "Enter"]);
    },
  );

  it("sends a soft keyboard's Return without a key as Enter", () => {
    for (const editable of [true, false]) {
      const t = setup({ editable });
      t.focus();
      t.type("hi");
      t.clear();
      const event = t.emit("beforeinput", { inputType: "insertParagraph", isComposing: false });
      // A text area breaks its line by itself.
      expect(event.defaultPrevented).toBe(editable);
      if (!editable) t.edit("insertLineBreak", "hi\n");
      expect(t.log()).toEqual(["Enter"]);
    }
  });

  describe("Enter that a keyboard names only as it comes up (Sogou, Baidu on Android)", () => {
    const placeholder = { key: "Unidentified", keyCode: 229 };
    const enters = (t: ReturnType<typeof setup>) => t.log().filter((entry) => entry === "Enter");

    it("is sent once for a single-line field, after the edits before it", () => {
      const t = setup({ tag: "input" });
      t.focus();
      t.type("go");
      t.emit("keydown", placeholder);
      t.emit("keyup", { key: "Enter", keyCode: 13 });
      expect(t.log()).toEqual(["char:g", "char:o", "Enter"]);
      expect(t.sent.filter((m) => m.t === "key" && m.key === "Enter")).toHaveLength(2);
    });

    it("is not sent when it only confirmed a composition", () => {
      const t = setup({ tag: "input" });
      t.focus();
      t.emit("compositionstart", { data: "" });
      t.set("nihao");
      t.emit("keydown", { ...placeholder, isComposing: true });
      t.set("你好");
      t.emit("compositionend", { data: "你好" });
      t.emit("keyup", { key: "Enter", keyCode: 13 });
      expect(enters(t)).toEqual([]);
    });

    it("is not sent when it went down as Enter for the IME alone (Safari)", () => {
      const t = setup({ tag: "input" });
      t.focus();
      t.emit("compositionstart", { data: "" });
      t.set("你好");
      // Safari ends the composition before the key that confirmed it.
      t.emit("compositionend", { data: "你好" });
      t.emit("keydown", { key: "Enter", code: "Enter", keyCode: 229 });
      t.emit("keyup", { key: "Enter", code: "Enter", keyCode: 13 });
      expect(t.log()).toEqual(["text:你好"]);
    });

    it("is not sent twice when the key also went down as Enter", () => {
      const t = setup({ tag: "input" });
      t.focus();
      t.emit("keydown", placeholder);
      t.emit("keyup", placeholder);
      t.emit("keydown", { key: "Enter", code: "Enter", keyCode: 13 });
      t.emit("keyup", { key: "Enter", code: "Enter", keyCode: 13 });
      expect(enters(t)).toEqual(["Enter"]);
    });

    it("leaves a textarea's line break to the text it makes", () => {
      const t = setup();
      t.focus();
      t.emit("keydown", placeholder);
      t.emit("keyup", { key: "Enter", keyCode: 13 });
      expect(enters(t)).toEqual([]);
    });
  });

  it("makes Shift+Enter's line break here and sends it as the key", () => {
    const t = setup();
    t.focus();
    t.type("a");
    t.clear();
    t.emit("keydown", { key: "Enter", code: "Enter", shiftKey: true });
    t.edit("insertLineBreak", "a\n");
    expect(t.log()).toEqual(["Shift+Enter"]);
  });

  it("sends Tab and the page's shortcuts as keys, after the edits before them", () => {
    const t = setup();
    t.focus();
    t.type("a");
    t.clear();
    const tab = t.emit("keydown", { key: "Tab", code: "Tab" });
    expect(tab.defaultPrevented).toBe(true);
    expect(t.log()).toEqual(["Tab"]);
    t.emit("keyup", { key: "Tab", code: "Tab" });
    expect(t.sent.at(-1)).toMatchObject({ key: "Tab", kind: "up" });
    // The page may have moved its caret: the next edit starts from an end of the field.
    expect(t.hybrid.model()?.selKnown).toBe(false);
    // Native edits are not sent as keys.
    t.clear();
    for (const key of ["ArrowLeft", "Backspace"]) {
      expect(t.emit("keydown", { key, code: key }).defaultPrevented).toBe(false);
    }
    expect(t.emit("keydown", { key: "a", code: "KeyA", ctrlKey: true }).defaultPrevented).toBe(
      false,
    );
    expect(t.log()).toEqual([]);
  });

  it("leaves copy, cut, paste and Select All to the browser here", () => {
    const t = setup();
    t.focus();
    t.type("a");
    t.clear();
    for (const init of [
      { key: "a", ctrlKey: true },
      { key: "c", ctrlKey: true },
      { key: "Insert", ctrlKey: true },
      { key: "x", metaKey: true },
      { key: "v", ctrlKey: true },
      { key: "V", metaKey: true, shiftKey: true },
      { key: "Insert", shiftKey: true },
    ])
      expect(t.emit("keydown", init).defaultPrevented, JSON.stringify(init)).toBe(false);
    expect(t.log()).toEqual([]);
  });

  describe("undo and redo, which are the page's in an editor", () => {
    const undo = { key: "z", code: "KeyZ", ctrlKey: true };

    const asked = [
      undo,
      { key: "z", code: "KeyZ", metaKey: true },
      { key: "y", code: "KeyY", ctrlKey: true },
      { key: "Z", code: "KeyZ", ctrlKey: true, shiftKey: true },
      { key: "Z", code: "KeyZ", metaKey: true, shiftKey: true },
    ];

    it("go to it whichever way the person asks for them, in an editor", () => {
      const t = setup({ editable: true });
      t.focus();
      t.type("ab");
      t.clear();
      for (const init of asked) expect(t.emit("keydown", init).defaultPrevented).toBe(true);
      // From a menu, or a phone's gesture: there is no key.
      for (const inputType of ["historyUndo", "historyRedo"])
        expect(t.emit("beforeinput", { inputType }).defaultPrevented).toBe(true);
      // As a keyboard names the key: ProseMirror takes a "z" with Shift it has no use for as "Mod-z".
      const redo = "Ctrl+Shift+Z";
      expect(t.log()).toEqual(["Ctrl+z", "Ctrl+z", redo, redo, redo, "Ctrl+z", redo]);
      expect(t.read().text).toBe("ab");
    });

    it("are made here in a text field, at once, and go to the page as the edit they are", () => {
      for (const options of [{}, { tag: "input" }]) {
        const t = setup(options);
        t.focus();
        t.type("ab");
        t.clear();
        for (const init of asked) expect(t.emit("keydown", init).defaultPrevented).toBe(false);
        expect(t.emit("beforeinput", { inputType: "historyUndo" }).defaultPrevented).toBe(false);
        t.set("a");
        t.emit("input", { inputType: "historyUndo" });
        expect(t.log()).toEqual(["Backspace"]);
      }
    });

    it("come after what was done before them: an edit, a selection", () => {
      const t = setup({ editable: true });
      t.focus();
      t.type("ab");
      t.set("ab", 0);
      t.emit("keydown", undo);
      expect(t.log()).toEqual(["char:a", "char:b", "ArrowLeft", "ArrowLeft", "Ctrl+z"]);
    });

    it("show what the page made of them, and its caret", () => {
      const t = setup({ editable: true });
      t.focus();
      t.type("one two");
      t.settle("one two");
      t.emit("keydown", undo);
      t.set("one ", 0);
      t.settle("one ", [2, 2]);
      expect(t.read()).toEqual({ text: "one ", anchor: 2, head: 2 });
      expect(t.log().at(-1)).toBe("Ctrl+z");
    });

    it("show at once what an editor had before, though the page's copy is still to come", () => {
      for (const [page, shown, played] of [
        ["one ", "one "],
        // Only the copy tells this.
        ["One two", "one two"],
        // The page's change found the lines of this browser, and stands beside them.
        ["one ", "one ", "\none "],
        ["One two", "one two", "\nOne two"],
      ] as const) {
        const t = setup({ editable: true });
        t.focus();
        t.type("one two");
        t.settle("one two");
        t.hybrid.patched();
        const asked = t.reconciles.length;
        t.emit("keydown", undo);
        if (played) t.set(played, 0);
        t.settle(page);
        expect(t.read().text).toBe(shown);
        if (!played) expect(t.read().head).toBe(shown.length);
        expect(t.reconciles.length).toBeGreaterThan(asked);
        t.set(page);
        t.hybrid.patched();
        expect(t.hybrid.model()).toMatchObject({ text: page, anchor: page.length });
        expect(t.log().at(-1)).toBe("Ctrl+z");
      }
    });

    it("hold the page's changes back where they do not find their nodes among those made here", () => {
      const t = setup({ editable: true });
      t.focus();
      t.type("one");
      t.settle("one");
      for (const isOwn of [true, false]) {
        if (!isOwn) t.hybrid.patched();
        const held = t.echoed.length;
        t.emit("keydown", undo);
        expect(t.echoed.length - held).toBe(isOwn ? 1 : 0);
      }
    });

    it("leave the page's caret where they put it for what is typed before the page answers", () => {
      const t = setup({ editable: true });
      t.focus();
      t.type("one two");
      t.clear();
      t.emit("keydown", undo);
      t.type("x");
      t.emit("keydown", { key: "Backspace", code: "Backspace" });
      t.edit("deleteContentBackward", "one two");
      expect(t.log()).toEqual(["Ctrl+z", "char:x", "Backspace"]);
      t.set("one ", 4);
      t.settle("one ");
      expect(t.hybrid.model()).toMatchObject({ text: "one ", anchor: 4, selKnown: true });
    });

    it("leave the caret where the page has it, also after one that found nothing to do", () => {
      const t = setup({ editable: true });
      t.focus();
      t.type("one two");
      t.settle("one two");
      t.emit("keydown", undo);
      t.set("", 0);
      t.settle("");
      for (let press = 0; press < 2; press++) {
        t.emit("keydown", { ...undo, key: "Z", shiftKey: true });
        // The page's text is there after the first, before the page says where its caret is.
        t.set("one two", 0);
      }
      t.settle("one two", [7, 7]);
      expect(t.read()).toEqual({ text: "one two", anchor: 7, head: 7 });
      expect(t.log().slice(-2)).toEqual(["Ctrl+Shift+Z", "Ctrl+Shift+Z"]);
      // The person's own move after that is theirs again.
      t.emit("keydown", { key: "Home", code: "Home" });
      t.set("one two", 0);
      t.emit("keydown", undo);
      expect(t.log().slice(-3)).not.toContain("Ctrl+Shift+Z");
      expect(t.log().at(-1)).toBe("Ctrl+z");
    });

    it("bring back a message right after Enter sent it", () => {
      const t = setup({ editable: true });
      t.focus();
      sendsOne(t);
      t.type("line");
      t.settle("line");
      pressEnter(t);
      expect(t.read().text).toBe("");
      t.emit("keydown", undo);
      t.set("line");
      t.settle("line");
      expect(t.read()).toEqual({ text: "line", anchor: 4, head: 4 });
      t.type("s");
      expect(t.log().slice(4)).toEqual(["Enter", "Ctrl+z", "char:s"]);
    });

    it("leave a composition alone, of which the page has nothing yet", () => {
      const t = setup({ editable: true });
      t.focus();
      t.type("a");
      t.clear();
      t.emit("compositionstart", { data: "" });
      t.set("ani");
      t.emit("input", { isComposing: true, inputType: "insertCompositionText" });
      const event = t.emit("beforeinput", { inputType: "historyUndo", isComposing: true });
      expect(event.defaultPrevented).toBe(true);
      t.set("a你");
      t.emit("input", { isComposing: false, inputType: "insertCompositionText" });
      t.emit("compositionend", { data: "你" });
      expect(t.log()).toEqual(["text:你"]);
    });
  });

  it("sends an IME's text once when Chrome ends its composition itself (an untrusted event)", () => {
    const t = setup();
    t.focus();
    t.emit("compositionstart", { data: "" });
    t.set("你好");
    t.emit("input", { isComposing: true, inputType: "insertCompositionText" });
    t.emit("compositionend", { data: "你好", isTrusted: false });
    expect(t.log()).toEqual(["text:你好"]);
    t.emit("input", { isComposing: false, inputType: "insertCompositionText" });
    expect(t.log()).toEqual(["text:你好"]);
  });

  it("sends Up, Down, Tab, Escape and Enter to a page menu open for the field", () => {
    const t = setup();
    t.focus();
    t.type("/b");
    t.clear();
    t.field.setAttribute("aria-expanded", "true");
    for (const key of ["ArrowDown", "ArrowUp", "Escape"]) {
      const event = t.emit("keydown", { key, code: key });
      expect(event.defaultPrevented).toBe(true);
      t.emit("keyup", { key, code: key });
    }
    pressEnter(t);
    expect(t.log()).toEqual(["ArrowDown", "ArrowUp", "Escape", "Enter"]);
    expect(t.lab.menuKeys).toBe(4);
    // Enter picked from the menu: the page's rewrite shows, nothing is typed back.
    t.field.setAttribute("aria-expanded", "false");
    t.clear();
    t.hybrid.pageValue(7, "beta ");
    t.settle("beta ");
    expect(t.read().text).toBe("beta ");
    expect(t.log()).toEqual([]);
    // Without the menu, the arrows are the caret's again.
    expect(t.emit("keydown", { key: "ArrowDown", code: "ArrowDown" }).defaultPrevented).toBe(false);
  });

  it("sends a press the page has not focused yet, and then starts from an end", () => {
    const t = setup();
    t.hybrid.remoteFocus({ id: 3, editable: true });
    t.focus();
    t.type("ab");
    expect(t.hybrid.localPress(t.field as never)).toBe(false);
    t.emit("mousedown");
    expect(t.hybrid.model()?.selKnown).toBe(false);
  });
});

describe("hybrid input: the page's changes", () => {
  it("holds the page's value back until every input is acknowledged", () => {
    const t = setup();
    t.focus();
    t.type("a--");
    // The page's input rule made "--" a dash; its value comes while input is outstanding.
    expect(t.hybrid.pageValue(7, "a—")).toBe(true);
    t.advance(1);
    expect(t.read().text).toBe("a--");
    t.settle("a—");
    expect(t.read()).toEqual({ text: "a—", anchor: 2, head: 2 });
    expect(t.hybrid.model()).toMatchObject({ text: "a—", anchor: 2 });
    // Another field's value is not taken.
    expect(t.hybrid.pageValue(9, "x")).toBe(false);
  });

  it("shows a change that came during a composition the person gave up", () => {
    const t = setup();
    t.focus();
    t.type("a");
    t.settle("a");
    t.emit("compositionstart", { data: "" });
    t.set("ani");
    t.emit("input", { isComposing: true, inputType: "insertCompositionText" });
    t.hybrid.pageValue(7, "a, and more");
    t.advance(1);
    expect(t.read().text).toBe("ani");
    // Nothing goes to the page, so no acknowledgement of its comes.
    t.set("a");
    t.emit("compositionend", { data: "" });
    t.advance(1);
    expect(t.read().text).toBe("a, and more");
  });

  it("shows a change the page makes by itself at once when nothing is outstanding", () => {
    const t = setup();
    t.focus();
    t.type("draft");
    t.settle("draft");
    t.hybrid.pageValue(7, "");
    t.advance(1);
    expect(t.read().text).toBe("");
    expect(t.log().filter((entry) => entry.startsWith("text"))).toEqual([]);
  });

  it("keeps what was typed after Enter when the page cleared before it landed", () => {
    const t = setup();
    t.focus();
    t.type("hello");
    t.settle("hello");
    pressEnter(t);
    t.type("world");
    expect(t.read().text).toBe("hello\nworld");
    t.clear();
    t.hybrid.pageValue(7, "world");
    t.settle("world");
    expect(t.read()).toEqual({ text: "world", anchor: 5, head: 5 });
    expect(t.log()).toEqual([]);
  });

  it("types back what was typed after Enter when the page cleared after it landed", () => {
    const t = setup();
    t.focus();
    t.type("hello");
    pressEnter(t);
    t.type("world");
    // The page had not cleared yet when it acknowledged everything.
    t.hybrid.pageValue(7, "helloworld");
    t.settle("helloworld");
    expect(t.read().text).toBe("helloworld");
    t.clear();
    // Then it clears (late), taking what was typed after Enter with it.
    t.hybrid.pageValue(7, "");
    t.advance(1);
    expect(t.read()).toEqual({ text: "world", anchor: 5, head: 5 });
    expect(t.log()).toEqual(["text:world"]);
    expect(t.lab.restores).toBe(1);
    // Never again, and never the sent text.
    t.settle("world");
    t.hybrid.pageValue(7, "world");
    t.advance(1);
    expect(t.log()).toEqual(["text:world"]);
  });

  it("types nothing back that went to another field, as the page never had a press on this one", () => {
    const t = setup();
    t.focus();
    t.type("one");
    pressEnter(t);
    t.type("two");
    t.clear();
    t.hybrid.pageValue(7, "");
    // The page's focus is in another field, which holds it.
    t.settle("two", [3, 3], 9);
    t.advance(1);
    expect(t.log()).toEqual([]);
    expect(t.read().text).toBe("");
  });

  it("leaves an empty editor its line at a Backspace, which a browser would take out", () => {
    for (const [text, isKept] of [
      ["", true],
      ["a", false],
    ] as const) {
      const t = setup({ editable: true });
      t.focus();
      t.type(text);
      t.emit("keydown", { key: "Backspace", code: "Backspace" });
      const deleted = t.emit("beforeinput", { inputType: "deleteContentBackward" });
      expect(deleted.defaultPrevented).toBe(isKept);
    }
  });

  it("shows the page's changes after a Backspace that had nothing to delete", () => {
    const t = setup();
    t.focus();
    t.type("a");
    t.settle("a");
    t.set("a", 0);
    t.emit("keydown", { key: "Backspace", code: "Backspace" });
    t.emit("beforeinput", { inputType: "deleteContentBackward", isComposing: false });
    t.emit("keyup", { key: "Backspace", code: "Backspace" });
    t.hybrid.pageValue(7, "a, and more");
    t.advance(1);
    expect(t.read().text).toBe("a, and more");
  });

  it("types back only the part the page lost", () => {
    const t = setup();
    t.focus();
    t.type("hello");
    pressEnter(t);
    t.type("world");
    t.clear();
    // The page cleared after "wor" had landed: it holds "ld".
    t.hybrid.pageValue(7, "ld");
    t.settle("ld", [2, 2]);
    expect(t.read().text).toBe("world");
    expect(t.log().filter((entry) => entry.startsWith("text"))).toEqual(["text:wor"]);
  });

  it("never types back text the page added late itself, after Enter", () => {
    const t = setup();
    t.focus();
    t.type("late ab");
    pressEnter(t);
    t.clear();
    // A slow page: its field lacked "ab" when it answered, applied it later, then cleared.
    t.hybrid.pageValue(7, "late ");
    t.settle("late ");
    t.hybrid.pageValue(7, "late ab");
    t.advance(1);
    t.hybrid.pageValue(7, "");
    t.advance(1);
    expect(t.read().text).toBe("");
    expect(t.log()).toEqual([]);
  });

  it("lets the page's change win when Enter did not send (a line break)", () => {
    const t = setup();
    t.focus();
    t.type("hello");
    pressEnter(t);
    t.type("x");
    t.clear();
    t.hybrid.pageValue(7, "hello\nx");
    t.settle("hello\nx");
    expect(t.read().text).toBe("hello\nx");
    expect(t.log()).toEqual([]);
  });

  describe("goes on after the line break Enter made in a textarea", () => {
    /** The person presses Enter; the page breaks the line there, and it has come back. */
    const enter = (t: ReturnType<typeof setup>, text: string, at: number) => {
      pressEnter(t);
      t.hybrid.pageValue(7, text);
      t.settle(text, [at, at]);
      t.advance(1);
      t.clear();
    };

    it("at the end of the text", () => {
      const t = setup();
      t.focus();
      t.type("one");
      enter(t, "one\n", 4);
      expect(t.read()).toEqual({ text: "one\n", anchor: 4, head: 4 });
      t.type("two");
      expect(t.read().text).toBe("one\ntwo");
      expect(t.log()).toEqual(["char:t", "char:w", "char:o"]);
    });

    it("and in the lines before it, which Enter did not send", () => {
      const t = setup();
      t.focus();
      t.type("on");
      t.settle("on");
      pressEnter(t);
      t.type("two");
      t.hybrid.pageValue(7, "on\ntwo");
      t.settle("on\ntwo");
      t.set("on\ntwo", 2);
      t.clear();
      t.type("e");
      expect(t.log()).toEqual([...Array(4).fill("ArrowLeft"), "char:e"]);
      expect(t.hybrid.model()?.text).toBe("one\ntwo");
    });

    it("in an empty one, line after line", () => {
      const t = setup();
      t.focus();
      enter(t, "\n", 1);
      enter(t, "\n\n", 2);
      expect(t.read()).toEqual({ text: "\n\n", anchor: 2, head: 2 });
      t.type("x");
      expect(t.log()).toEqual(["char:x"]);
    });

    it("pressed twice before either has come back", () => {
      const t = setup();
      t.focus();
      t.type("one");
      pressEnter(t);
      enter(t, "one\n\n", 5);
      expect(t.read()).toEqual({ text: "one\n\n", anchor: 5, head: 5 });
      t.type("two");
      expect(t.hybrid.model()?.text).toBe("one\n\ntwo");
    });

    it("in the middle of it", () => {
      const t = setup();
      t.focus();
      t.type("onethree");
      t.set("onethree", 3);
      enter(t, "one\nthree", 4);
      expect(t.read()).toEqual({ text: "one\nthree", anchor: 4, head: 4 });
      t.type("two");
      expect(t.read().text).toBe("one\ntwothree");
      expect(t.log()).toEqual(["char:t", "char:w", "char:o"]);
    });

    it("at once, and sends it as the key that makes it there", () => {
      const t = setup();
      t.focus();
      t.type("one");
      pressEnter(t);
      const entered = t.stamped();
      t.type("two");
      expect(t.read()).toEqual({ text: "one\ntwo", anchor: 7, head: 7 });
      expect(t.log().slice(3)).toEqual(["Enter", "char:t", "char:w", "char:o"]);
      // What was typed since is still on its way.
      t.hybrid.pageValue(7, "one\n");
      t.settle("one\n", undefined, 7, undefined, entered);
      t.clear();
      // The line is the person's to edit again.
      t.set("one\ntwo", 3);
      t.edit("deleteContentBackward", "on\ntwo", 2);
      expect(t.log().at(-1)).toBe("Backspace");
      expect(t.hybrid.model()?.text).toBe("on\ntwo");
    });

    it("unless the page has sent the text at Enter before", () => {
      const t = setup();
      t.focus();
      t.type("one");
      pressEnter(t);
      const entered = t.stamped();
      t.type("two");
      t.hybrid.pageValue(7, "");
      t.settle("", undefined, 7, undefined, entered);
      // However much is on its way still.
      expect(t.read()).toEqual({ text: "two", anchor: 3, head: 3 });
      t.type("!");
      pressEnter(t);
      expect(t.read().text).toBe("two!");
      expect(t.hybrid.model()?.text).toBe("two!");
      // And now it only broke the line.
      const again = t.stamped();
      t.type("x");
      t.hybrid.pageValue(7, "two!\n");
      t.clear();
      t.settle("two!\n", undefined, 7, undefined, again);
      expect(t.read()).toEqual({ text: "two!\nx", anchor: 6, head: 6 });
      pressEnter(t);
      expect(t.read().text).toBe("two!\nx\n");
      expect(t.log()).toEqual(["Enter"]);
    });

    it("typed there before the break has come back", () => {
      const t = setup();
      t.focus();
      t.type("onethree");
      t.set("onethree", 3);
      t.settle("onethree", [8, 8]);
      pressEnter(t);
      t.clear();
      t.type("two");
      // The page's caret is after the break already, or in the field it cleared.
      expect(t.log()).toEqual(["char:t", "char:w", "char:o"]);
      t.hybrid.pageValue(7, "one\ntwothree");
      t.settle("one\ntwothree", [7, 7]);
      expect(t.read()).toEqual({ text: "one\ntwothree", anchor: 7, head: 7 });
    });
  });

  describe("sends Up and Down as they are pressed", () => {
    /** The browser here moves the caret between the key's two events; to `head`, if it goes anywhere. */
    const arrow = (t: ReturnType<typeof setup>, key: string, head = t.read().head) => {
      const { defaultPrevented } = t.emit("keydown", { key, code: key });
      if (!defaultPrevented) t.set(t.read().text, head);
      t.emit("keyup", { key, code: key });
      return defaultPrevented;
    };

    it("as the page may have a menu for them that does not say what it is", () => {
      const t = setup({ editable: true });
      t.focus();
      t.type("hi @");
      t.settle("hi @");
      t.clear();
      expect(arrow(t, "ArrowDown")).toBe(false);
      expect(t.log()).toEqual(["ArrowDown"]);
      // Enter picks from it then: what is here is not a message that was sent.
      pressEnter(t);
      expect(t.read().text).toBe("hi @");
      // What is typed after them goes where the caret is.
      t.settle("hi @");
      t.clear();
      arrow(t, "ArrowUp");
      t.type("x");
      expect(t.log()).toEqual(["ArrowUp", "char:x"]);
      t.settle("hi @x");
      t.emit("keydown", { key: "Enter", code: "Enter" });
      // The first that is not for a menu.
      expect(t.read().text).toBe("hi @x");
      t.settle("");
      expect(t.read().text).toBe("");
    });

    it("and takes the page's caret where the one here went", () => {
      const t = setup();
      t.focus();
      t.edit("insertFromPaste", "one\ntwo");
      t.settle("one\ntwo");
      t.clear();
      arrow(t, "ArrowUp", 3);
      t.type("x");
      expect(t.log()).toEqual(["ArrowUp", "char:x"]);
      // The gateway looks whether it is there.
      expect(t.sent.find((m) => m.t === "key" && m.key === "x")).toMatchObject({
        caret: { at: 3 },
      });
      expect(t.hybrid.model()?.text).toBe("onex\ntwo");
      t.settle("onex\ntwo", [4, 4]);
      t.clear();
      // The page's lines are others: its caret went elsewhere.
      arrow(t, "ArrowDown", 8);
      t.settle("onex\ntwo", [7, 7]);
      expect(t.log()).toEqual(["ArrowDown", "ArrowRight"]);
    });

    it("and breaks the line there at an Enter right after", () => {
      const t = setup({ editable: true });
      t.focus();
      t.type("ab");
      pressEnter(t);
      t.settle("ab\n");
      t.type("cd");
      t.settle("ab\ncd");
      t.clear();
      arrow(t, "ArrowUp", 2);
      pressEnter(t);
      expect(t.read()).toEqual({ text: "ab\n\ncd", anchor: 3, head: 3 });
      expect(t.log()).toEqual(["ArrowUp", "Enter"]);
      // The gateway looks whether the page's caret is there.
      expect(t.sent.find((m) => m.t === "key" && m.key === "Enter")).toMatchObject({
        caret: { at: 2 },
      });
      t.type("x");
      t.settle("ab\nx\ncd", [4, 4]);
      expect(t.read()).toEqual({ text: "ab\nx\ncd", anchor: 4, head: 4 });
    });

    it("and shows a break at the page's word where a menu might have taken the arrow", () => {
      const t = setup({ editable: true });
      t.focus();
      t.type("ab");
      t.settle("ab");
      arrow(t, "ArrowDown");
      pressEnter(t);
      const entered = t.stamped();
      t.type("cd");
      expect(t.read().text).toBe("abcd");
      t.settle("ab\n", undefined, 7, undefined, entered);
      expect(t.read()).toEqual({ text: "ab\ncd", anchor: 5, head: 5 });
    });

    it("and takes the page's caret along where the text ends in an empty line", () => {
      const t = setup();
      t.focus();
      t.edit("insertFromPaste", "one\ntwo\n");
      t.settle("one\ntwo\n");
      t.clear();
      // The page's lines are others: its caret went up one more.
      arrow(t, "ArrowUp", 4);
      t.settle("one\ntwo\n", [2, 2]);
      expect(t.log()).toEqual(["ArrowUp", "ArrowRight", "ArrowRight"]);
    });

    it("into the line that Enter has just broken", () => {
      const t = setup();
      t.focus();
      t.type("abc");
      pressEnter(t);
      t.type("abc");
      t.clear();
      expect(arrow(t, "ArrowUp", 3)).toBe(false);
      t.type("1");
      expect(t.read().text).toBe("abc1\nabc");
      expect(t.log()).toEqual(["ArrowUp", "char:1"]);
      expect(t.hybrid.model()?.text).toBe("abc1\nabc");
    });
  });

  it("holds an edit of the sent text after Enter, and drops it when the page cleared", () => {
    const t = setup();
    t.focus();
    t.type("meet teh");
    t.settle("meet teh");
    pressEnter(t);
    t.clear();
    // A keyboard's late autocorrect of the message just sent.
    t.edit("insertReplacementText", "meet the", 8);
    expect(t.log()).toEqual([]);
    t.hybrid.pageValue(7, "");
    t.settle("");
    expect(t.read().text).toBe("");
    expect(t.log()).toEqual([]);
  });

  it("sends a held edit of the sent text once the page kept it, and drops it at an early Enter", () => {
    const held = () => {
      const t = setup();
      t.focus();
      t.type("line");
      t.settle("line");
      pressEnter(t);
      t.clear();
      t.edit("deleteContentBackward", "line");
      expect(t.log()).toEqual([]);
      return t;
    };
    const kept = held();
    kept.hybrid.pageValue(7, "line\n");
    kept.settle("line\n");
    expect(kept.log()).toEqual(["Backspace"]);
    expect(kept.hybrid.model()?.text).toBe("line");
    // Without the page's word on it, after a while.
    const unknown = held();
    unknown.settle("line");
    unknown.advance(RELEASE_MS + 1);
    expect(unknown.log()).toEqual(["Backspace"]);
    // Enter comes before the page has answered: the held edit is not sent into a field that may
    // hold something else by now; the field shows what the page was sent.
    const early = held();
    pressEnter(early);
    expect(early.log()).toEqual(["Enter"]);
    expect(early.read().text).toBe("line\n\n");
  });

  it("sends an edit of a single-line field at once where Enter left its text there", () => {
    const t = setup({ tag: "input" });
    t.focus();
    t.type("a@b.con");
    pressEnter(t);
    t.clear();
    // Before the page has answered it may have cleared the field: the edit waits.
    t.edit("deleteContentBackward", "a@b.co");
    expect(t.log()).toEqual([]);
    // A form it refused: the person mends it.
    t.settle("a@b.con");
    t.advance(1);
    expect(t.log()).toEqual(["Backspace"]);
    t.type("m");
    expect(t.log()).toEqual(["Backspace", "char:m"]);
    expect(t.hybrid.model()?.text).toBe("a@b.com");
  });

  describe("sends an edit that waits before what the person does next", () => {
    const waiting = () => {
      const t = setup();
      t.focus();
      t.type("see teh");
      pressEnter(t);
      t.settle("see teh");
      t.clear();
      t.edit("insertReplacementText", "see the\n");
      expect(t.log()).toEqual([]);
      return t;
    };
    const sent = [...Array(3).fill("Backspace"), "text:he\n"];

    it("a press on a button", () => {
      const t = waiting();
      t.doc.emit(fakeEvent("mousedown", { target: t.doc.createElement("button") }));
      expect(t.log()).toEqual(sent);
    });

    it("a press anywhere else, which the page gets", () => {
      const t = waiting();
      t.hybrid.flush();
      expect(t.log()).toEqual(sent);
    });

    it("Tab", () => {
      const t = waiting();
      t.emit("keydown", { key: "Tab", code: "Tab" });
      expect(t.log()).toEqual([...sent, "Tab"]);
    });

    it("leaving the field, unless the page's focus has left it already", async () => {
      for (const there of [true, false]) {
        const t = waiting();
        if (!there) t.hybrid.remoteFocus({ id: 3, editable: true });
        t.doc.activeElement = null;
        t.emit("focusout");
        await Promise.resolve();
        expect(t.log()).toEqual(there ? sent : []);
        // The field never goes on showing what the page does not have.
        expect(t.read().text).toBe(there ? "see the\n" : "see teh\n");
      }
    });
  });

  it("never sends a held edit into a field the page cleared unseen", () => {
    const t = setup();
    t.focus();
    t.type("see teh");
    t.settle("see teh");
    t.doc.emit(fakeEvent("mousedown", { target: t.doc.createElement("button") }));
    // An autocorrect of the sent text waits; the page's clear has not shown here yet.
    t.edit("insertReplacementText", "see the", 7);
    t.type("meet teh");
    t.clear();
    t.emit("keydown", { key: "Enter", code: "Enter" });
    expect(t.log()).toEqual(["Enter"]);
    expect(t.read().text).toBe("see tehmeet teh\n");
  });

  it("keeps what was typed after a send button the page cleared late", () => {
    const t = setup();
    t.focus();
    t.type("hi");
    t.settle("hi");
    const button = t.doc.createElement("button");
    t.doc.emit(fakeEvent("mousedown", { target: button }));
    t.type("next");
    t.hybrid.pageValue(7, "hinext");
    t.settle("hinext");
    t.clear();
    t.hybrid.pageValue(7, "");
    t.advance(1);
    expect(t.read().text).toBe("next");
    expect(t.log()).toEqual(["text:next"]);
  });

  describe("a control that does not say it sends", () => {
    /** Typed, a press on one (＋, say), another in the page, and typed on in the field. */
    const pressed = (by: string | null) => {
      const t = setup({ editable: true });
      t.focus();
      t.type("Hello");
      t.settle("Hello");
      const control = t.doc.createElement("button");
      if (by !== null) control.closest = () => control;
      t.doc.emit(fakeEvent("mousedown", { target: control }));
      t.doc.emit(fakeEvent("mousedown", { target: t.doc.createElement("div") }));
      if (by === null) expect(t.read().text).toBe("Hello");
      t.type(" there");
      t.settle("Hello there");
      t.clear();
      return t;
    };

    it("has not sent what the page still holds once the person went on from there", () => {
      const t = pressed(null);
      // The page empties its field by itself.
      t.set("");
      t.settle("");
      expect(t.log()).toEqual([]);
      expect(t.read().text).toBe("");
      t.type("Next");
      expect(t.hybrid.model()?.text).toBe("Next");
    });

    it("but not once they pressed another control, which may send as well", async () => {
      const t = setup({ editable: true });
      t.focus();
      t.type("Hello");
      t.settle("Hello");
      const [menu, send] = [t.doc.createElement("button"), t.doc.createElement("button")];
      for (const control of [menu, send])
        control.closest = (selector: string) => (selector === SEND_CONTROLS ? control : null);
      t.doc.emit(fakeEvent("mousedown", { target: menu }));
      t.doc.activeElement = null;
      t.emit("focusout");
      await Promise.resolve();
      t.doc.emit(fakeEvent("mousedown", { target: send }));
      t.settle("Hello");
      t.focus();
      t.type("next");
      t.settle("Hellonext");
      t.clear();
      t.set("");
      t.settle("");
      expect(t.log()).toEqual(["text:next"]);
    });

    it("unlike one that does, whose page may clear its field late", () => {
      const t = pressed("send");
      t.set("");
      t.settle("");
      expect(t.log()).toEqual(["text: there"]);
    });
  });

  it("says where the arrows to the person's caret set out, for the page's boxes that followed", () => {
    const t = setup();
    t.focus();
    t.type("first\nlast");
    t.settle("first\nlast");
    expect(t.passed).toEqual([]);
    t.set("first\nlast", 7);
    t.type("X");
    expect(t.passed).toEqual([10]);
  });

  it("moves the page's caret to the person's however late its acknowledgement says otherwise", () => {
    const t = setup();
    t.focus();
    t.type("hello");
    t.advance(ENGAGED_MS + 10);
    t.clear();
    t.settle("hello", [4, 4]);
    expect(t.read()).toEqual({ text: "hello", anchor: 5, head: 5 });
    expect(t.log()).toEqual(["ArrowRight"]);
  });

  it("moves the page's caret to the person's while they are at the field", () => {
    const t = setup();
    t.focus();
    t.type("hello");
    t.clear();
    t.settle("hello", [0, 0]);
    expect(t.log()).toEqual(Array(5).fill("ArrowRight"));
  });

  it("does not count on the page's caret in a field the person comes back to", async () => {
    const t = setup();
    t.focus();
    t.type("hello");
    t.settle("hello");
    t.doc.activeElement = null;
    t.emit("focusout");
    await Promise.resolve();
    t.clear();
    // The press that brings focus back puts the page's caret somewhere, and the one here at 2.
    t.focus();
    t.set("hello", 2);
    t.type("X");
    expect(t.log()).toEqual(["Ctrl+a", "ArrowLeft", "ArrowRight", "ArrowRight", "char:X"]);
  });

  it("goes on in the same text when the page is rebuilt from before the last keys", () => {
    const t = setup();
    t.set("jkl", 0);
    t.focus();
    t.type("ab");
    t.clear();
    t.rebuiltField("jkl");
    expect(t.read()).toEqual({ text: "abjkl", anchor: 2, head: 2 });
    t.type("c");
    expect(t.log()).toEqual(["char:c"]);
    // What the page has is still what shows in the end.
    t.hybrid.pageValue(7, "abcjkl!");
    t.settle("abcjkl!", [3, 3]);
    expect(t.read()).toEqual({ text: "abcjkl!", anchor: 3, head: 3 });
  });

  it("shows the page's value once a rebuilt field's last input is acknowledged without one", () => {
    const t = setup();
    t.focus();
    t.type("ab");
    t.rebuiltField("page's");
    expect(t.read().text).toBe("ab");
    t.settle("page's");
    expect(t.read().text).toBe("page's");
  });

  it("does not show a field that was left on its way to what was typed", async () => {
    const t = setup();
    t.focus();
    t.type("ab");
    t.other.focus();
    t.emit("focusout");
    await Promise.resolve();
    // Its replay would show it letter by letter.
    expect(t.hybrid.pageValue(7, "a")).toBe(true);
    expect(t.hybrid.pageValue(7, "ab")).toBe(true);
    t.settle("ab");
    expect(t.read().text).toBe("ab");
    expect(t.hybrid.pageValue(7, "")).toBe(false);
  });

  it("shows what the page has in a field whose last keys went to another", async () => {
    const t = setup();
    t.focus();
    t.type("user");
    t.hybrid.pageValue(7, "user");
    t.settle("user");
    // Tab: the page moves on, and the next keys are its next field's.
    t.emit("keydown", { key: "Tab", code: "Tab" });
    t.type("pw");
    t.doc.activeElement = null;
    t.emit("focusout");
    await Promise.resolve();
    t.settle("pw", [2, 2], 9);
    expect(t.read().text).toBe("user");
  });

  it("never types a password's mask", () => {
    const t = setup({ tag: "input" });
    t.field.type = "password";
    t.set("***", 3);
    t.focus();
    // The replay writes the page's longer mask in, past the stream's values.
    t.set("*****", 5);
    t.edit("insertText", "*****d", 6);
    expect(t.log().filter((entry) => entry !== "Ctrl+a" && !entry.startsWith("Arrow"))).toEqual([
      "text:d",
    ]);
    // An edit among characters that look the same is made where it was made here.
    t.settle("", [0, 0]);
    t.clear();
    t.set("*****d", 2);
    t.edit("deleteContentBackward", "****d", 1);
    expect(t.log().slice(-1)).toEqual(["Backspace"]);
    // One the person typed is.
    t.clear();
    t.edit("insertText", "*****d", 2);
    expect(t.log()).toEqual(["text:*"]);
    // A password manager fills the whole field, without a beforeinput.
    t.clear();
    t.set("*secret", 7);
    t.emit("input", { inputType: "insertReplacementText", isComposing: false });
    expect(t.log().filter((entry) => entry.startsWith("text:"))).toEqual(["text:*secret"]);
  });

  it.each(["text", "password"])(
    "shows what the page has when it refused what was typed: %s",
    (type) => {
      const t = setup({ tag: "input" });
      t.field.type = type;
      t.focus();
      t.type("ab");
      t.hybrid.pageValue(7, type === "password" ? "**" : "ab");
      t.settle(type === "password" ? "" : "ab", [2, 2], 7, 2);
      // A dialog of the page's comes up, and takes the focus from the field.
      t.type("cd");
      t.other.focus();
      t.emit("focusout");
      t.settle(type === "password" ? "" : "ab", [2, 2], 7, 2);
      expect(t.read().text).toBe(type === "password" ? "**" : "ab");
      expect(t.log()).toEqual(["char:a", "char:b", "char:c", "char:d"]);
    },
  );

  it("takes only a password's length from its masked value", () => {
    const t = setup({ tag: "input" });
    t.field.type = "password";
    t.focus();
    t.type("pw");
    t.settle("pw");
    expect(t.hybrid.pageValue(7, "**")).toBe(true);
    t.advance(1);
    expect(t.read().text).toBe("pw");
    t.hybrid.pageValue(7, "****");
    t.advance(1);
    expect(t.read().text).toBe("****");
    t.hybrid.pageValue(7, "");
    t.advance(1);
    expect(t.read().text).toBe("");
  });

  describe("a password the page filled in, whose characters are all masks here", () => {
    /** The field shows eight masks; the person put the caret (or a selection) there. */
    const masked = (anchor: number, head = anchor) => {
      const t = setup({ tag: "input" });
      t.field.type = "password";
      t.set("********", anchor, head);
      t.focus();
      return t;
    };

    it("deletes the character the person deleted, and types no mask", () => {
      const t = masked(3);
      t.edit("deleteContentBackward", "*******", 2);
      expect(t.log()).toEqual(["Ctrl+a", "ArrowLeft", ...Array(3).fill("ArrowRight"), "Backspace"]);
    });

    it("and no more than that after Enter, for a login the page refused", () => {
      const t = masked(3);
      pressEnter(t);
      t.settle("", [3, 3], 7, 8);
      t.clear();
      t.edit("deleteContentBackward", "*******", 2);
      t.emit("keydown", { key: "Enter", code: "Enter" });
      expect(t.log()).toEqual(["Backspace", "Enter"]);
    });

    it("types a star over a masked character", () => {
      const t = masked(1, 2);
      t.type("*");
      expect(t.log().slice(-2)).toEqual(["Shift+ArrowRight", "char:*"]);
    });

    it("has the page undo and redo, in the order things were done there", () => {
      const t = masked(3);
      t.edit("deleteContentBackward", "*******", 2);
      t.type("a");
      t.clear();
      expect(t.emit("keydown", { key: "z", code: "KeyZ", ctrlKey: true }).defaultPrevented).toBe(
        true,
      );
      t.emit("beforeinput", { inputType: "historyUndo" });
      t.emit("beforeinput", { inputType: "historyRedo" });
      expect(t.log()).toEqual(["Ctrl+z", "Ctrl+z", "Ctrl+Shift+Z"]);
      // The next edit is one of what the page has then.
      t.clear();
      t.hybrid.pageValue(7, "*******");
      t.settle("", [2, 2]);
      t.type("b");
      expect(t.log().at(-1)).toBe("char:b");
    });
  });
});

describe("hybrid input: editing hosts", () => {
  it("holds the page's echo back while typing, and takes its change once acknowledged", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("a--");
    expect(t.echoed.length).toBeGreaterThan(0);
    // The replay applied the page's rewrite (its echo window closed early, say).
    t.set("a—", 0);
    t.hybrid.replayApplied();
    expect(t.hybrid.model()?.text).toBe("a--");
    t.settle("a—");
    expect(t.hybrid.model()).toMatchObject({ text: "a—", anchor: 2 });
    expect(t.read()).toEqual({ text: "a—", anchor: 2, head: 2 });
  });

  it("asks for the page's copy when it changes the editor a button may have sent from", async () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("abc");
    t.settle("abc");
    t.doc.emit(fakeEvent("mousedown", { target: t.doc.createElement("button") }));
    t.doc.activeElement = null;
    t.emit("focusout");
    await Promise.resolve();
    const asked = t.reconciles.length;
    // Its late clear, which this replay may not have been able to apply.
    t.hybrid.pageMutation([7]);
    t.advance(MUTATION_CHECK_MS);
    expect(t.reconciles).toHaveLength(asked + 1);
  });

  it("asks for the page's copy when its text differs once everything is acknowledged", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("abc");
    t.settle("abcd");
    expect(t.reconciles).toHaveLength(1);
  });

  it("takes a page change shown before the next edit as the page's, not the person's", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("one");
    t.settle("one");
    t.clear();
    // Dictation on the page added words; the replay shows them.
    t.set("one two", 7);
    t.type("!");
    expect(t.log()).toEqual(["Ctrl+a", "ArrowRight", "char:!"]);
    expect(t.lab.adopted).toBe(1);
  });

  it("makes Shift+Enter's line break here as text and sends the key", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("one");
    t.clear();
    const event = t.emit("keydown", { key: "Enter", code: "Enter", shiftKey: true });
    expect(event.defaultPrevented).toBe(true);
    expect(t.read()).toEqual({ text: "one\n", anchor: 4, head: 4 });
    t.type("two");
    expect(t.log()).toEqual(["Shift+Enter", "char:t", "char:w", "char:o"]);
    expect(t.hybrid.model()?.text).toBe("one\ntwo");
  });

  it("never sends the page's own text in the field (dictation) when the person did not type", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("note");
    t.settle("note");
    t.clear();
    // The page types what it hears; the replay shows it; a press elsewhere flushes, focus leaves.
    t.set("note heard0 heard1", 18);
    t.hybrid.flush();
    t.emit("focusout");
    expect(t.log()).toEqual([]);
    expect(t.hybrid.model()?.text ?? "note heard0 heard1").toBe("note heard0 heard1");
  });

  it("empties an editing host at Enter, and shows the text again when the page kept it", () => {
    const t = setup({ editable: true });
    t.focus();
    sendsOne(t);
    t.type("line");
    t.settle("line");
    pressEnter(t);
    // Shown as the page will show it once it has sent.
    expect(t.read().text).toBe("");
    // The page still holds it at first: no copy is asked for, nothing is put back yet.
    t.reconciles.length = 0;
    t.settle("line");
    expect(t.reconciles).toEqual([]);
    expect(t.read().text).toBe("");
    t.clear();
    t.advance(RELEASE_MS + 1);
    expect(t.reconciles.length).toBeGreaterThan(0);
    expect(t.log()).toEqual([]);
    // The page's copy, patched in: it kept the text (Enter did not send). It is the person's again.
    t.set("line", 4);
    t.hybrid.patched();
    expect(t.read().text).toBe("line");
    expect(t.log()).toEqual([]);
    t.advance(RELEASE_MS + 1);
    t.edit("deleteContentBackward", "lin");
    expect(t.log()).toEqual(["Backspace"]);
  });

  it.each([
    ["sends", "", ""],
    ["breaks the line", "one\n", "one\n"],
    ["does nothing yet", "one", "one"],
  ])("keeps the text in sight until the page has told that its Enter %s", (_, told, shown) => {
    const t = setup({ editable: true });
    t.focus();
    t.type("one");
    t.settle("one");
    pressEnter(t);
    // However slow the link is.
    for (let at = 0; at < 50; at++) {
      t.advance(LAYOUT_MS / 10);
      expect(t.read().text).toBe("one");
    }
    t.settle(told);
    expect(t.read().text).toBe(shown);
    t.advance(RELEASE_MS + 1);
    t.type("two");
    expect(t.read().text).toBe(`${shown}two`);
    t.settle(`${told}two`);
    expect(t.read().text).toBe(`${shown}two`);
  });

  it("keeps the text in sight after a press on another button, too, which sent nothing", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("one");
    t.settle("one");
    const button = t.doc.createElement("button");
    button.closest = ((selector: string) => (selector.includes("send") ? null : button)) as never;
    t.doc.emit(fakeEvent("mousedown", { target: button }));
    t.settle("one");
    pressEnter(t);
    t.advance(LAYOUT_MS + 1);
    expect(t.read().text).toBe("one");
    t.settle("");
    expect(t.read().text).toBe("");
  });

  it("asks for the page's copy at once where that has its focus nowhere after the first Enter", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("one");
    t.settle("one");
    pressEnter(t);
    pressEnter(t);
    t.reconciles.length = 0;
    t.settleOutside();
    expect(t.reconciles).toHaveLength(1);
    t.set("", 0);
    t.hybrid.patched();
    expect(t.read().text).toBe("");
    t.type("two");
    t.settle("two");
    pressEnter(t);
    expect(t.read().text).toBe("");
  });

  it("writes the letter itself behind a line that it breaks only then, where a keyboard names no key", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("- one");
    t.settle("one");
    pressEnter(t);
    // The page has made a list of it. Its copy is asked for, and on its way.
    t.settle("one\n");
    expect(t.read().text).toBe("- one");
    t.clear();
    const letter = { inputType: "insertText", data: "t", isComposing: false };
    const event = fakeEvent("beforeinput", { target: t.field, ...letter });
    t.doc.emit(event);
    // The browser would type where its caret was before the line was broken.
    expect(event.defaultPrevented).toBe(true);
    expect(t.read()).toEqual({ text: "- one\nt", anchor: 7, head: 7 });
    expect(t.log()).toEqual(["text:t"]);
  });

  it("breaks the line where one types on while a reply is written, too, which Enter cannot join", () => {
    const t = setup({ editable: true });
    const defaultView = {
      getComputedStyle: () => ({ visibility: "visible", pointerEvents: "auto" }),
    };
    const stop = { getAttribute: () => null, closest: () => null, ownerDocument: { defaultView } };
    const querySelectorAll = (selector: string) => (selector.includes("stop") ? [stop] : []);
    Object.assign(t.field, { parentElement: { querySelectorAll, parentElement: null } });
    t.focus();
    t.type("one");
    t.settle("one");
    pressEnter(t);
    t.advance(LAYOUT_MS + 1);
    expect(t.read().text).toBe("one");
    t.type("t");
    expect(t.read().text).toBe("one\nt");
    // It did nothing.
    t.settle("onet");
    expect(t.read().text).toBe("onet");
  });

  it.each([
    ["sends", "", "c"],
    ["breaks the line", "a\n", "a\nb\nc"],
  ])("breaks a line for each Enter until the page has told that the first %s", (_, told, shown) => {
    const t = setup({ editable: true });
    t.focus();
    t.type("a");
    t.settle("a");
    pressEnter(t);
    const first = t.stamped();
    t.type("b");
    pressEnter(t);
    expect(t.read().text).toBe("a\nb\n");
    t.type("c");
    t.advance(LAYOUT_MS + 1);
    expect(t.read().text).toBe("a\nb\nc");
    t.settle(told, undefined, 7, undefined, first);
    expect(t.read().text).toBe(shown);
  });

  it("never sends the text again when the person is back in the field before the page cleared it", async () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("line");
    t.settle("line");
    t.emit("keydown", { key: "Enter", code: "Enter" });
    // To the send button and back, on a slow link.
    t.other.focus();
    t.emit("focusout");
    await Promise.resolve();
    t.focus();
    t.clear();
    t.type("x");
    expect(t.log()).toEqual(["Ctrl+a", "ArrowRight", "char:x"]);
    // Not known yet: as if the line was broken.
    expect(t.read().text).toBe("line\nx");
    // The page sent it by the time that came.
    t.settle("x");
    expect(t.read().text).toBe("x");
    t.type("y");
    expect(t.log().slice(3)).toEqual(["char:y"]);
    expect(t.hybrid.model()?.text).toBe("xy");
  });

  it("goes on in the page's text when focus was elsewhere since Enter (a page's dialog)", async () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("line");
    t.settle("line");
    pressEnter(t);
    t.doc.activeElement = null;
    t.emit("focusout");
    await Promise.resolve();
    t.focus();
    // The page kept its text, which is not typed again with what follows.
    t.settle("line");
    t.clear();
    t.type("s");
    expect(t.log()).toEqual(["Ctrl+a", "ArrowRight", "char:s"]);
    t.settle("lines");
    t.advance(RELEASE_MS + 1);
    t.set("lines");
    t.hybrid.patched();
    expect(t.read().text).toBe("lines");
  });

  it("lets the text go when the page's copy shows the field cleared", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("line");
    t.settle("line");
    pressEnter(t);
    t.settle("line");
    t.clear();
    t.advance(RELEASE_MS + 1);
    t.set("", 0);
    t.hybrid.patched();
    expect(t.log()).toEqual([]);
    expect(t.read().text).toBe("");
    // The next message starts at the page's empty field.
    t.type("x");
    expect(t.log()).toEqual(["char:x"]);
  });

  it("follows the page's clear by its acknowledgement, never writing under a composition", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("line");
    t.settle("line");
    pressEnter(t);
    expect(t.read().text).toBe("line");
    // Straight into the next sentence's pinyin.
    t.emit("compositionstart");
    expect(t.read().text).toBe("line\n");
    t.set("line\nxia", 8);
    t.emit("input", { inputType: "insertCompositionText", data: "xia", isComposing: true });
    // The page sent and cleared: its acknowledgement shows an empty field. What was sent goes, the
    // composition stays as it is, and nothing is sent.
    t.clear();
    t.settle("");
    expect(t.read()).toEqual({ text: "xia", anchor: 3, head: 3 });
    expect(t.log()).toEqual([]);
    // The phrase is committed: it goes to the page's empty field, not after the sent text.
    t.set("下", 1);
    t.emit("input", { inputType: "insertFromComposition", data: "下", isComposing: false });
    t.emit("compositionend", { data: "下" });
    expect(t.log()).toEqual(["text:下"]);
    expect(t.read().text).toBe("下");
    t.settle("下");
    // The next Enter's check is against what the field here shows, the page's text.
    t.clear();
    t.emit("keydown", { key: "Enter", code: "Enter" });
    expect(t.read().text).toBe("");
  });

  it("has the text in sight that Enter may have sent, as one types on before the page has told", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("- one");
    t.settle("- one");
    pressEnter(t);
    t.type("tw");
    expect(t.read().text).toBe("- one\ntw");
    // The page has made a list of it, which none of the guesses is.
    t.settle("one\nt", [5, 5], 7, undefined, t.stamped() - 1);
    t.type("o");
    expect(t.read().text).toBe("- one\ntwo");
    t.settle("one\ntwo");
    t.set("one\ntwo");
    t.hybrid.patched();
    t.type("!");
    expect(t.read().text).toBe("one\ntwo!");
    expect(t.log().slice(-4)).toEqual(["char:t", "char:w", "char:o", "char:!"]);
  });

  it.each(["Enter", "Shift+Enter"])("types on in the code that the page makes at %s", (by) => {
    for (const early of ["", "le"]) {
      const t = setup({ editable: true });
      t.focus();
      t.type("```");
      t.settle("```");
      if (by === "Enter") pressEnter(t);
      else t.emit("keydown", { key: "Enter", code: "Enter", shiftKey: true });
      t.type(early);
      // The line is gone, and an empty one stands under the block. The page says nothing of its caret there.
      t.settle(`${early}\n`);
      t.set(`${early}\n`);
      t.hybrid.patched();
      expect(t.read()).toEqual({ text: `${early}\n`, anchor: early.length, head: early.length });
      t.clear();
      t.type("t");
      // Where the page has its caret: that is not moved to find the place.
      expect(t.log()).toEqual(["char:t"]);
      expect(t.read().text).toBe(`${early}t\n`);
    }
  });

  it.each([
    ["sends", "", "x"],
    ["breaks the line", "one\n", "x"],
  ])("has what is typed over all the text right after an Enter that %s", (_does, left, wanted) => {
    const t = setup({ editable: true });
    t.focus();
    t.type("one");
    t.settle("one");
    pressEnter(t);
    t.emit("keydown", { key: "a", code: "KeyA", ctrlKey: true });
    t.set(t.read().text, 0, t.read().text.length);
    t.type("x");
    expect(t.read().text).toBe("x");
    expect(t.log().at(-1)).toBe("char:x");
    t.settle(`${left}x`);
    if (left !== "") t.advance(RELEASE_MS + 1);
    expect(t.read().text).toBe(wanted);
    expect(t.hybrid.model()?.text).toBe(wanted);
  });

  it("does not type a word again that a keyboard corrects right after an Enter that sends", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("teh");
    t.settle("teh");
    pressEnter(t);
    t.set("teh", 0, 3);
    t.clear();
    t.edit("insertReplacementText", "the");
    t.settle("");
    t.advance(RELEASE_MS + 1);
    expect(t.read().text).toBe("");
    expect(t.log()).toEqual([]);
  });

  it("shows no line for an Enter that is undone at once, before the page has told what it did", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("one");
    t.settle("one");
    pressEnter(t);
    for (const key of ["Control", "z"]) {
      t.emit("keydown", { key, code: key, ctrlKey: true });
      expect(t.read().text).toBe("one");
    }
    t.advance(LAYOUT_MS + 1);
    expect(t.read().text).toBe("one");
    t.settle("one");
    expect(t.read().text).toBe("one");
  });

  it("does not show what the page put in place of text typed here beside that", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("hi @");
    t.settle("hi @");
    t.emit("keydown", { key: "ArrowDown", code: "ArrowDown" });
    t.emit("keyup", { key: "ArrowDown", code: "ArrowDown" });
    pressEnter(t);
    t.clear();
    // The page's own nodes come; those it took away are not here.
    t.set("hi @hi Anna ", 4);
    t.settle("hi Anna ", [8, 8]);
    expect(t.read().text).toBe("hi @");
    // It goes in where the pick has left the page's caret.
    t.type("x");
    expect(t.log()).toEqual(["char:x"]);
    t.settle("hi Anna x");
    t.set("hi Anna x", 9);
    t.hybrid.patched();
    expect(t.read()).toEqual({ text: "hi Anna x", anchor: 9, head: 9 });
  });

  describe("goes on in an editor whose Enter only breaks the line", () => {
    const enter = (t: ReturnType<typeof setup>) => {
      pressEnter(t);
    };
    /** Of a page whose Enter is known to send: so one there is taken to have done, until the page says else. */
    const started = (text: string, at = text.length) => {
      const t = setup({ editable: true });
      t.focus();
      sendsOne(t);
      t.type(text);
      t.settle(text);
      t.set(text, at);
      t.doc.emit(fakeEvent("selectionchange"));
      t.advance(200);
      t.settle(text, [at, at]);
      enter(t);
      expect(t.read().text).toBe("");
      t.clear();
      return t;
    };

    it("with all of its text back at the page's word, and the next line broken here at once", () => {
      const t = started("one");
      // The page's break comes, to a field that was emptied: it alone shows.
      t.hybrid.pageMutation([7]);
      t.set("\n", 0);
      t.settle("one\n");
      expect(t.read()).toEqual({ text: "one\n", anchor: 4, head: 4 });
      t.type("two");
      expect(t.log()).toEqual(["char:t", "char:w", "char:o"]);
      t.settle("one\ntwo");
      enter(t);
      expect(t.read()).toEqual({ text: "one\ntwo\n", anchor: 8, head: 8 });
      t.type("three");
      expect(t.log().slice(3)).toEqual(
        ["Enter", ..."three"].map((key) => (key === "Enter" ? key : `char:${key}`)),
      );
      expect(t.hybrid.model()?.text).toBe("one\ntwo\nthree");
    });

    /** The page tells of the input until `iseq` only: its field held `text` by then. */
    const told = (t: ReturnType<typeof setup>, iseq: number, text: string) => {
      t.hybrid.pageMutation([7]);
      t.settle(text, undefined, 7, undefined, iseq);
    };

    it("at the page's word on that Enter, however much typed since is on its way", () => {
      const t = started("one");
      const entered = t.stamped();
      t.type("two");
      expect(t.read().text).toBe("two");
      told(t, entered, "one\n");
      expect(t.read()).toEqual({ text: "one\ntwo", anchor: 7, head: 7 });
      expect(t.hybrid.model()).toMatchObject({ text: "one\ntwo", anchor: 7, selKnown: true });
      t.type("!");
      expect(t.log()).toEqual([..."two!"].map((key) => `char:${key}`));
    });

    it("but not at a word that says nothing of a break: the page may clear its field late", () => {
      const t = started("one");
      const entered = t.stamped();
      t.type("two");
      t.settle("one", undefined, 7, undefined, entered);
      expect(t.read().text).toBe("two");
      t.settle("onetwo");
      expect(t.read().text).toBe("two");
      t.settle("two");
      expect(t.hybrid.model()?.text).toBe("two");
    });

    it("with every line that was broken before the page told of the first", () => {
      const t = started("a");
      const entered = t.stamped();
      t.type("b");
      enter(t);
      t.type("c");
      expect(t.read().text).toBe("c");
      told(t, entered, "a\n");
      expect(t.read()).toEqual({ text: "a\nb\nc", anchor: 5, head: 5 });
      expect(t.hybrid.model()).toMatchObject({ text: "a\nb\nc", anchor: 5 });
    });

    it("in a field without text, where a page that sends does nothing", () => {
      for (const breaks of [true, false]) {
        const t = setup({ editable: true });
        t.focus();
        enter(t);
        const entered = t.stamped();
        t.type("ab");
        expect(t.read().text).toBe("ab");
        if (breaks) told(t, entered, "\n");
        else t.settle("", undefined, 7, undefined, entered);
        expect(t.read().text).toBe(breaks ? "\nab" : "ab");
        expect(t.hybrid.model()?.text).toBe(breaks ? "\nab" : "ab");
        enter(t);
        expect(t.read().text).toBe(breaks ? "\nab\n" : "");
      }
    });

    it("and in lines without text, which are the person's to delete at once", () => {
      const t = setup({ editable: true });
      t.focus();
      t.emit("keydown", { key: "Enter", code: "Enter", shiftKey: true });
      enter(t);
      expect(t.read().text).toBe("\n");
      t.clear();
      t.edit("deleteContentBackward", "");
      expect(t.log()).toEqual(["Backspace"]);
    });

    it("with the lines before the first text, too", () => {
      const t = setup({ editable: true });
      t.focus();
      t.emit("keydown", { key: "Enter", code: "Enter", shiftKey: true });
      enter(t);
      t.type("x");
      enter(t);
      const entered = t.stamped();
      t.type("y");
      expect(t.read().text).toBe("\nx\ny");
      t.settle("\n\nx\n", undefined, 7, undefined, entered);
      expect(t.read()).toEqual({ text: "\n\nx\ny", anchor: 5, head: 5 });
    });

    it("but not in an item of a list without text, which Enter takes out of the list", () => {
      for (const shiftKey of [false, true]) {
        const t = started("one");
        told(t, t.stamped(), "one\n");
        t.settle("one\n");
        t.editable!.field.isInEmptyItem = () => true;
        const press = { key: "Enter", code: "Enter", shiftKey };
        t.clear();
        t.others.length = 0;
        t.emit("keydown", press);
        t.emit("keyup", press);
        expect(t.read()).toEqual({ text: "one\n", anchor: 4, head: 4 });
        expect(t.log()).toEqual([shiftKey ? "Shift+Enter" : "Enter"]);
        // The same text, in other nodes: they are asked for at once.
        t.settle("one\n");
        expect(t.others).toContain(true);
        t.editable!.field.isInEmptyItem = () => false;
        t.type("u");
        expect(t.read().text).toBe("one\nu");
        expect(t.log().at(-1)).toBe("char:u");
        expect(t.hybrid.model()?.text).toBe("one\nu");
      }
    });

    it("and with an empty one at the end, which only the page's copy tells of", () => {
      const t = started("a");
      told(t, t.stamped(), "a\n");
      t.settle("a\n");
      t.emit("keydown", { key: "Enter", code: "Enter", shiftKey: true });
      enter(t);
      t.settle("a\n\n\n");
      t.hybrid.patched();
      // The page empties its field by itself, a while after: that is not what Enter did.
      t.set("", 0);
      t.hybrid.patched();
      t.type("b");
      enter(t);
      expect(t.read().text).toBe("b\n");
    });

    it("but not for a line typed before, whose place in the page comes after Enter", () => {
      const t = setup({ editable: true });
      t.focus();
      t.type("a");
      t.settle("a");
      t.emit("keydown", { key: "Enter", code: "Enter", shiftKey: true });
      enter(t);
      const entered = t.stamped();
      t.type("next");
      // The page holds its message until its server has it.
      told(t, entered, "a\n");
      expect(t.read().text).toBe("next");
      t.settle("next");
      expect(t.hybrid.model()?.text).toBe("next");
    });

    it("with the page's copy of a text it had changed itself, without waiting for a late clear", () => {
      const t = started("- one");
      t.type("two");
      t.reconciles.length = 0;
      told(t, t.stamped(), "one\ntwo");
      expect(t.reconciles).toHaveLength(1);
      t.set("one\ntwo");
      t.hybrid.patched();
      expect(t.read().text).toBe("one\ntwo");
      t.settle("one\ntwo");
      enter(t);
      expect(t.read().text).toBe("one\ntwo\n");
    });

    it("at the page's caret in that copy, where nothing was typed since", () => {
      for (const after of ["", "three"]) {
        const t = started(`- one${after}`, 5);
        t.settle(`one\n${after}`, [4, 4]);
        // Put there around the caret of an empty field.
        t.set(`one\n${after}`, 0);
        t.hybrid.patched();
        expect(t.read()).toEqual({ text: `one\n${after}`, anchor: 4, head: 4 });
        t.type("t");
        expect(t.read().text).toBe(`one\nt${after}`);
        expect(t.log().at(-1)).toBe("char:t");
      }
    });

    it("at the caret, which was moved since", () => {
      const t = started("onethree", 3);
      const entered = t.stamped();
      t.type("two");
      t.set("two", 1);
      told(t, entered, "one\nthree");
      expect(t.read()).toEqual({ text: "one\ntwothree", anchor: 5, head: 5 });
      // The next line is broken here, and what is typed goes behind all of the text.
      enter(t);
      const next = t.stamped();
      expect(t.read()).toEqual({ text: "one\nt\nwothree", anchor: 6, head: 6 });
      t.set("one\nt\nwothree");
      t.type("!");
      told(t, next, "one\nt\nwothree");
      expect(t.read()).toEqual({ text: "one\nt\nwothree!", anchor: 14, head: 14 });
      expect(t.hybrid.model()?.text).toBe("one\nt\nwothree!");
    });

    it("around the letters that an IME is composing", () => {
      const t = started("onethree", 3);
      const entered = t.stamped();
      t.emit("compositionstart", { data: "" });
      t.set("er", 2);
      t.emit("input", { isComposing: true, inputType: "insertCompositionText" });
      const [write, writes] = [t.editable!.field.write, [] as string[]];
      t.editable!.field.write = (text, sel) => (writes.push(text), write(text, sel));
      told(t, entered, "one\nthree");
      expect(t.read()).toEqual({ text: "one\nerthree", anchor: 6, head: 6 });
      expect(writes).toEqual([]);
      t.set("one\n二three", 5);
      t.emit("input", { isComposing: true, inputType: "insertCompositionText" });
      t.emit("compositionend", { data: "二" });
      expect(t.log()).toEqual(["text:二"]);
      expect(t.hybrid.model()).toMatchObject({ text: "one\n二three", anchor: 5 });
    });

    it("until it sends, which shows as well while an IME composes the next word", () => {
      const t = started("one");
      told(t, t.stamped(), "one\n");
      t.type("two");
      t.settle("one\ntwo");
      enter(t);
      const entered = t.stamped();
      const compose = (letters: string, isDone: boolean) => {
        if (letters === "x") t.emit("compositionstart", { data: "" });
        const from = t.read().text.replace(/[a-z]?$/, "");
        t.set(`${letters === "x" ? t.read().text : from}${letters}`);
        const inputType = isDone ? "insertFromComposition" : "insertCompositionText";
        t.emit("input", { inputType, isComposing: !isDone });
        if (isDone) t.emit("compositionend", { data: letters });
      };
      compose("x", false);
      // Nothing is written into what it composes, and what was sent goes from before that.
      const write = vi.spyOn(t.editable!.field, "write");
      told(t, entered, "");
      expect(t.read().text).toBe("x");
      expect(write).not.toHaveBeenCalled();
      compose("下", true);
      expect(t.read()).toEqual({ text: "下", anchor: 1, head: 1 });
      expect(t.hybrid.model()).toMatchObject({ text: "下", anchor: 1 });
      compose("x", false);
      compose("雨", true);
      expect(t.read().text).toBe("下雨");
      expect(t.log().slice(-2)).toEqual(["text:下", "text:雨"]);
    });

    it("also once a message was sent from there, and in the editor the page mounts instead", () => {
      const t = started("one");
      told(t, t.stamped(), "one\n");
      const send = t.doc.createElement("button");
      send.closest = () => send;
      const press = () => {
        t.doc.emit(fakeEvent("mousedown", { target: send }));
        t.set("", 0);
        t.settle("");
      };
      press();
      t.type("two");
      enter(t);
      expect(t.read().text).toBe("two\n");
      press();
      t.doc.body.append(t.next);
      Object.assign(t.nextState, { text: "three", anchor: 5, head: 5 });
      t.next.focus();
      t.emit("focusin", { target: t.next });
      t.emit("keydown", { target: t.next, key: "Enter", code: "Enter" });
      expect(t.nextState.text).toBe("three\n");
    });

    it("until it sends: what was typed on is the next message, and the next Enter empties it", () => {
      const t = started("one");
      told(t, t.stamped(), "one\n");
      t.type("two");
      t.settle("one\ntwo");
      enter(t);
      const entered = t.stamped();
      t.type("next");
      expect(t.read().text).toBe("one\ntwo\nnext");
      t.clear();
      t.settle("", undefined, 7, undefined, entered);
      expect(t.read()).toEqual({ text: "next", anchor: 4, head: 4 });
      expect(t.hybrid.model()).toMatchObject({ text: "next", anchor: 4 });
      expect(t.log()).toEqual([]);
      enter(t);
      expect(t.read().text).toBe("");
    });

    it("and types back what a page took along that cleared its field late", () => {
      const t = started("one");
      told(t, t.stamped(), "one\n");
      enter(t);
      t.type("next");
      t.settle("one\nnext");
      t.clear();
      t.set("", 0);
      t.hybrid.patched();
      expect(t.read().text).toBe("next");
      expect(t.log()).toEqual(["text:next"]);
    });

    it("typed into before the page has said so, in the middle of the text too", () => {
      const t = started("onethree", 3);
      t.type("tw");
      // Nothing takes the page's caret from where Enter left it.
      expect(t.log()).toEqual(["char:t", "char:w"]);
      t.settle("one\ntwthree", [6, 6]);
      expect(t.read()).toEqual({ text: "one\ntwthree", anchor: 6, head: 6 });
      t.type("o");
      expect(t.log()).toEqual(["char:t", "char:w", "char:o"]);
    });

    /** Where the field is, for the test to move. */
    const placed = (t: ReturnType<typeof setup>) => {
      const box = { left: 40, top: 600, width: 200, height: 24 };
      const placedAt = () => ({ ...box, bottom: box.top + box.height });
      Object.assign(t.field, { getBoundingClientRect: placedAt });
      return box;
    };

    describe("a line that goes round the end of a row, which the page has another layout for", () => {
      const round = () => {
        const t = setup({ editable: true });
        const box = placed(t);
        const held: boolean[] = [];
        t.editable!.field.holdRow = (isHeld) => held.push(isHeld);
        const plays = (now: Partial<typeof box>) => {
          const played = t.hybrid.playing();
          Object.assign(box, now);
          played();
        };
        /** The letter that goes round, and the layout for that a round trip later. */
        const goesRound = (letter = "b") => {
          box.height = 48;
          t.type(letter);
        };
        const back = () => {
          t.edit("deleteContentBackward", "a");
          plays({ width: 200, height: 24 });
          t.edit("deleteContentBackward", "");
          t.type("a");
          t.advance(5_000);
        };
        t.focus();
        t.type("a");
        goesRound();
        plays({ width: 300, height: 24 });
        // Not known at first.
        expect(held).toEqual([]);
        back();
        return { t, box, held, plays, goesRound, back };
      };

      it("stays in the row with the first edit since the focus came", async () => {
        const { t, box, held, plays, goesRound, back } = round();
        goesRound();
        plays({ width: 300, height: 24 });
        back();
        held.length = 0;
        t.other.focus();
        t.emit("focusout");
        await Promise.resolve();
        t.focus();
        const letter = { inputType: "insertText", data: "b", isComposing: false };
        t.emit("beforeinput", letter);
        box.height = 48;
        t.set("ab");
        t.emit("input", letter);
        expect(held).toEqual([true]);
      });

      it("stays in the row until that is here", () => {
        const { t, box, held, plays, goesRound } = round();
        goesRound();
        expect(held).toEqual([true]);
        box.height = 24;
        t.type("c");
        // As far as its end is by now.
        expect(held).toEqual([true, true]);
        plays({ width: 300 });
        expect(held).toEqual([true, true, false]);
        t.type("d");
        expect(held).toHaveLength(3);
      });

      it("stays there with the letters of an IME as well", () => {
        const { t, box, held } = round();
        t.emit("compositionstart", { data: "" });
        box.height = 48;
        t.set("an");
        t.emit("input", { isComposing: true, inputType: "insertCompositionText" });
        expect(held).toEqual([true]);
      });

      it("goes round after a moment where the page leaves the field as it is, and from then on at once", () => {
        const { t, held, goesRound, back } = round();
        goesRound();
        t.advance(LAYOUT_MS);
        expect(held).toEqual([true, false]);
        back();
        goesRound();
        expect(held).toEqual([true, false]);
      });

      it("goes round where the caret is in it, or a line is broken", () => {
        const { t, box, held, goesRound } = round();
        box.height = 48;
        t.edit("insertText", "ba", 1);
        expect(held).toEqual([]);
        const { t: other, held: row, goesRound: again } = round();
        again();
        other.emit("keydown", { key: "Enter", code: "Enter", shiftKey: true });
        expect(row).toEqual([true, false]);
        expect(goesRound).toBeDefined();
      });
    });

    it("in one step, where the page says so soon enough", () => {
      const t = setup({ editable: true });
      t.focus();
      t.type("one");
      t.settle("one");
      const [write, writes] = [t.editable!.field.write, [] as string[]];
      t.editable!.field.write = (text, sel) => (writes.push(text), write(text, sel));
      enter(t);
      t.settle("one\n");
      t.advance(LAYOUT_MS);
      expect(writes).toEqual(["one\n"]);
      expect(t.read()).toEqual({ text: "one\n", anchor: 4, head: 4 });
    });

    describe("with the text there for whoever goes on in it, where the page says that it has it still", () => {
      const kept = () => {
        const t = setup({ editable: true });
        const [write, writes] = [t.editable!.field.write, [] as string[]];
        t.focus();
        t.type("one");
        t.settle("one");
        t.editable!.field.write = (text, sel) => (writes.push(text), write(text, sel));
        enter(t);
        t.settle("one");
        t.clear();
        return { t, writes };
      };

      it("at a caret in it, and with a key that takes some of it away", () => {
        const { t, writes } = kept();
        t.set("one", 0);
        t.type("x");
        expect(t.read()).toEqual({ text: "xone", anchor: 1, head: 1 });
        const { t: other, writes: others } = kept();
        other.emit("keydown", { key: "Backspace", code: "Backspace" });
        other.edit("deleteContentBackward", "on");
        expect(other.read().text).toBe("on");
        // The page has it at once, and what is typed after it.
        other.type("ly");
        expect(other.log()).toEqual(["Backspace", "char:l", "char:y"]);
        other.settle("only");
        expect(other.read().text).toBe("only");
        expect([...writes, ...others]).not.toContain("");
      });

      it("at its end only once the page would have cleared it", () => {
        const { t } = kept();
        t.type("next");
        expect(t.read().text).toBe("next");
        const { t: later, writes } = kept();
        // Frame by frame, as timers come.
        for (let ms = 0; ms < KEPT_MS + 20; ms += 16) later.advance(16);
        expect(later.read().text).toBe("one");
        later.type("s");
        expect(later.read().text).toBe("ones");
        expect(later.log()).toEqual(["char:s"]);
        expect(writes).not.toContain("");
      });
    });

    it("with a button pressed before the page has answered, which leaves the text as it is", () => {
      for (const isKeyUp of [true, false]) {
        const t = setup({ editable: true });
        t.focus();
        t.type("one");
        t.settle("one");
        enter(t);
        const button = t.doc.createElement("button");
        button.closest = ((selector: string) =>
          selector.includes("send") ? null : button) as never;
        for (const type of ["touchstart", "touchend"])
          t.doc.emit(fakeEvent(type, { target: button }));
        t.advance(LAYOUT_MS);
        expect(t.read().text).toBe("one");
        // Of the key going down only, at first.
        if (!isKeyUp) t.settle("one\n", undefined, 7, undefined, t.stamped() - 1);
        else t.settle("one\n");
        expect(t.read()).toEqual({ text: "one\n", anchor: 4, head: 4 });
        t.settle("one\n");
        expect(t.read()).toEqual({ text: "one\n", anchor: 4, head: 4 });
      }
    });

    it("with the page's break or layout, which can come before its answer", () => {
      for (const by of ["text", "width"]) {
        const t = setup({ editable: true });
        const box = placed(t);
        t.focus();
        t.type("one");
        t.settle("one");
        enter(t);
        const played = t.hybrid.playing();
        // Held back while one types, but told.
        t.hybrid.pageMutation([7]);
        if (by === "text") t.set("one\n", 3);
        else box.width = 300;
        played();
        expect(t.read()).toEqual({ text: "one\n", anchor: 4, head: 4 });
        t.settle("one\n");
        t.edit("deleteContentBackward", "one");
        expect(t.log().at(-1)).toBe("Backspace");
        // Known now.
        box.width = 200;
        t.advance(5_000);
        enter(t);
        expect(t.read().text).toBe(by === "text" ? "one\n" : "one");
      }
    });

    it("but not where the page clears a field that gets wider", () => {
      const t = setup({ editable: true });
      const box = placed(t);
      t.focus();
      t.type("one");
      t.settle("one");
      enter(t);
      const played = t.hybrid.playing();
      t.hybrid.pageMutation([7]);
      t.set("", 0);
      box.width = 300;
      played();
      expect(t.read().text).toBe("");
      t.settle("");
      expect(t.read().text).toBe("");
      expect(t.hybrid.model()?.text).toBe("");
    });

    it("nor where it makes the field wider as it sends, and clears it later", () => {
      for (const isTouched of [false, true]) {
        const t = setup({ editable: true });
        const box = placed(t);
        t.focus();
        t.type("one");
        t.settle("one");
        enter(t);
        const played = t.hybrid.playing();
        // As the last letters do that come there, or a class.
        if (isTouched) t.hybrid.pageMutation([7]);
        box.width = 300;
        played();
        if (!isTouched) expect(t.read().text).toBe("one");
        // It has the text still.
        t.settle("one");
        t.advance(LAYOUT_MS);
        expect(t.read().text).toBe(isTouched ? "" : "one");
        t.clear();
        t.type("next");
        expect(t.read().text).toBe("next");
        t.settle("next");
        expect(t.read().text).toBe("next");
        expect(t.log()).toEqual([..."next"].map((key) => `char:${key}`));
      }
    });

    it("and knows so from a break in a text that the page had made something else of", () => {
      const t = setup({ editable: true });
      const box = placed(t);
      t.focus();
      t.type("- one");
      enter(t);
      const played = t.hybrid.playing();
      t.hybrid.pageMutation([7]);
      box.width = 300;
      played();
      expect(t.read().text).toBe("- one\n");
      t.settle("one\n");
      t.set("one\n");
      t.hybrid.patched();
      t.type("two");
      enter(t);
      expect(t.read().text).toBe("one\ntwo\n");
    });

    it("with the text there until the page's copy, where that has made something else of it", () => {
      const t = setup({ editable: true });
      t.focus();
      t.type("- one");
      t.settle("one");
      const [write, writes] = [t.editable!.field.write, [] as string[]];
      t.editable!.field.write = (text, sel) => (writes.push(text), write(text, sel));
      enter(t);
      t.reconciles.length = 0;
      // A list, whose second item is empty yet.
      t.settle("one\n");
      expect(t.reconciles.length).toBeGreaterThan(0);
      t.advance(LAYOUT_MS);
      expect(t.read().text).toBe("- one");
      t.set("one\n");
      t.hybrid.patched();
      expect(t.read()).toEqual({ text: "one\n", anchor: 4, head: 4 });
      expect(writes).not.toContain("");
      t.type("two");
      expect(t.read().text).toBe("one\ntwo");
      expect(t.hybrid.model()?.text).toBe("one\ntwo");
      t.settle("one\ntwo");
      enter(t);
      expect(t.read().text).toBe("one\ntwo\n");
    });

    describe.each(["Enter", "Shift+Enter"])(
      "in a field that gets wider with its second line (%s)",
      (key) => {
        const wider = () => {
          const t = setup({ editable: true });
          const box = placed(t);
          const press = () => {
            if (key === "Enter") return enter(t);
            t.emit("keydown", { key: "Enter", code: "Enter", shiftKey: true });
            t.emit("keyup", { key: "Enter", code: "Enter", shiftKey: true });
          };
          /** Some of the page's stream is played, with the field so wide after it, or a frame later. */
          const plays = (now: number, isAtOnce = true) => {
            const played = t.hybrid.playing();
            if (isAtOnce) box.width = now;
            played();
            box.width = now;
          };
          t.focus();
          if (key !== "Enter") plays(200);
          // The first draft: the page answers, and gives the field its layout after that.
          t.type("one");
          t.settle("one");
          press();
          t.settle("one\n");
          expect(t.read().text).toBe("one\n");
          plays(300);
          t.edit("deleteContentBackward", "one");
          t.settle("one");
          plays(200);
          t.clear();
          return { t, box, press, plays };
        };

        it("shows the break with the page's layout, and every one after it at once", () => {
          const { t, press, plays } = wider();
          press();
          expect(t.log()).toEqual([key]);
          expect(t.read().text).toBe("one");
          t.settle("one\n");
          expect(t.read().text).toBe("one");
          plays(300);
          expect(t.read()).toEqual({ text: "one\n", anchor: 4, head: 4 });
          expect(t.hybrid.model()).toMatchObject({ text: "one\n", anchor: 4, selKnown: true });
          press();
          expect(t.read().text).toBe("one\n\n");
        });

        it("shows it with a layout that comes bit by bit", () => {
          const { t, press, plays } = wider();
          press();
          t.settle("one\n");
          plays(204, false);
          expect(t.read().text).toBe("one");
          t.advance(16);
          expect(t.read().text).toBe("one\n");
        });

        it("shows it as the person goes on, however soon, or after a moment", () => {
          for (const goesOn of [true, false]) {
            const { t, press } = wider();
            press();
            if (goesOn) t.type("two");
            else t.advance(LAYOUT_MS);
            expect(t.read().text).toBe(goesOn ? "one\ntwo" : "one\n");
            expect(t.log()).toEqual(goesOn ? [key, "char:t", "char:w", "char:o"] : [key]);
            t.settle(t.read().text);
            expect(t.read().text).toBe(goesOn ? "one\ntwo" : "one\n");
            t.edit("deleteContentBackward", goesOn ? "one\ntw" : "one");
            expect(t.log().at(-1)).toBe("Backspace");
          }
        });

        it("shows it with a layout that leaves the field its width, too", () => {
          const { t, box, press, plays } = wider();
          press();
          box.top = 560;
          plays(200);
          expect(t.read().text).toBe("one\n");
        });

        it("waits for the page the first time in a place, and no longer than it takes to answer", () => {
          for (const hasLayout of [true, false]) {
            const t = setup({ editable: true });
            const box = placed(t);
            const press = () => {
              t.emit("keydown", { key: "Enter", code: "Enter", shiftKey: key !== "Enter" });
              t.emit("keyup", { key: "Enter", code: "Enter" });
            };
            t.focus();
            t.type("one");
            t.settle("one");
            press();
            expect(t.read().text).toBe("one");
            const played = t.hybrid.playing();
            t.hybrid.pageMutation([7]);
            if (hasLayout) box.width = 300;
            played();
            // What Enter does there is not known either, by a change that is held back.
            expect(t.read().text).toBe(hasLayout || key !== "Enter" ? "one\n" : "one");
            t.settle("one\n");
            expect(t.read()).toEqual({ text: "one\n", anchor: 4, head: 4 });
            // The line after it is no other place.
            box.height = 48;
            press();
            expect(t.read().text).toBe("one\n\n");
          }
        });

        it("does not take a line more for another place", () => {
          for (const isAbove of [true, false]) {
            const t = setup({ editable: true });
            const box = placed(t);
            const breaks = () =>
              key === "Enter" ? enter(t) : t.emit("keydown", { key: "Enter", shiftKey: true });
            t.focus();
            t.type("one");
            t.settle("one");
            enter(t);
            // The page's own line, in a composer that stands on its bottom, or in the middle.
            const played = t.hybrid.playing();
            t.set("one\n", 3);
            Object.assign(box, { top: isAbove ? 576 : 588, height: 48 });
            played();
            expect(t.read().text).toBe("one\n");
            t.settle("one\n");
            t.edit("deleteContentBackward", "one");
            t.settle("one");
            Object.assign(box, { top: 600, height: 24 });
            t.advance(5_000);
            breaks();
            expect(t.read().text).toBe("one\n");
          }
        });

        it("shows it before a press, wherever that is, which finds the field as the page has it", () => {
          const { t, press } = wider();
          press();
          const button = t.doc.createElement("button");
          button.closest = ((selector: string) =>
            selector.includes("send") ? null : button) as never;
          t.doc.emit(fakeEvent("touchstart", { target: button }));
          expect(t.read()).toEqual({ text: "one\n", anchor: 4, head: 4 });
          t.doc.emit(fakeEvent("touchend", { target: button }));
          t.settle("one\n");
          expect(t.read()).toEqual({ text: "one\n", anchor: 4, head: 4 });
          t.type("two");
          expect(t.log()).toEqual([key, "char:t", "char:w", "char:o"]);
        });

        it("shows it in a field that the person has left, and leaves the caret where they went", async () => {
          const { t, press } = wider();
          press();
          t.other.focus();
          t.emit("focusout");
          await Promise.resolve();
          const [write, writes] = [t.editable!.field.write, [] as [string, boolean][]];
          t.editable!.field.write = (text, sel, isAway = false) => (
            writes.push([text, isAway]),
            write(text, sel)
          );
          t.settle("one\n");
          t.advance(LAYOUT_MS);
          expect(t.read().text).toBe("one\n");
          expect(writes).toEqual([["one\n", true]]);
        });

        it("does not wait where the page moved the field for something else, or it was not there", () => {
          const { t, box, press, plays } = wider();
          const back = () => {
            t.edit("deleteContentBackward", "one");
            t.settle("one");
            plays(200);
            t.advance(5_000);
          };
          box.left = 60;
          press();
          t.settle("one\n");
          // Once, by chance.
          plays(260);
          back();
          press();
          t.settle("one\n");
          expect(t.read().text).toBe("one");
          t.advance(LAYOUT_MS);
          t.advance(5_000);
          plays(200);
          back();
          press();
          expect(t.read().text).toBe("one\n");
          plays(0);
          t.settle("one\n");
          back();
          press();
          expect(t.read().text).toBe("one\n");
        });

        it("shows it at once again where the page has left the field as it was", () => {
          const { t, press } = wider();
          press();
          t.advance(LAYOUT_MS);
          t.settle("one\n");
          t.edit("deleteContentBackward", "one");
          t.settle("one");
          t.advance(5_000);
          press();
          t.settle("one\n");
          t.edit("deleteContentBackward", "one");
          t.settle("one");
          press();
          expect(t.read().text).toBe("one\n");
        });
      },
    );

    it("and never takes what the page's changes left here for its text", () => {
      const t = started("one");
      // A list, which the page made of the line, in nodes that are not here any more.
      t.set("\n", 0);
      t.type("t");
      expect(t.log()).toEqual(["char:t"]);
      expect(t.read().text).toBe("t");
      t.set("\n- t", 4);
      const asked = t.reconciles.length;
      t.settle("1. one\n2. t", [11, 11]);
      expect(t.reconciles.length).toBeGreaterThan(asked);
      t.type("w");
      expect(t.log()).toEqual(["char:t", "char:w"]);
      // The page's copy says.
      t.settle("1. one\n2. tw");
      t.set("1. one\n2. tw", 12);
      t.hybrid.patched();
      expect(t.read().text).toBe("1. one\n2. tw");
      expect(t.hybrid.model()?.text).toBe("1. one\n2. tw");
      expect(t.log()).toEqual(["char:t", "char:w"]);
    });
  });

  it("types on after a press that sends, where the page's button keeps the focus", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("one");
    t.settle("one");
    const button = t.doc.createElement("button");
    expect(t.hybrid.pressed(button as never)).toBe(false);
    button.closest = () => button;
    t.clear();
    expect(t.hybrid.pressed(button as never)).toBe(true);
    // The button would take the keys: a space presses it again.
    t.type("a b");
    expect(t.log()).toEqual(["text:a", "text: ", "text:b"]);
    expect(t.read().text).toBe("a b");
    // An answer to something from before the press says nothing, nor does one from the button.
    t.settle("one", undefined, 7, undefined, 0);
    t.settle("", undefined, 9, undefined, t.stamped() - 1);
    t.type("c");
    expect(t.log().at(-1)).toBe("text:c");
    t.settle("a bc");
    t.type("d");
    expect(t.log().at(-1)).toBe("char:d");
  });

  it("keeps the caret where the page puts the same text in other nodes under it", () => {
    const t = setup({ editable: true });
    const nodes = [t.doc.createElement("p"), t.doc.createElement("p")];
    let line = nodes[0]!;
    t.field.append(line);
    Object.assign(t.doc, { getSelection: () => ({ anchorNode: line }) });
    t.focus();
    t.type("abcd");
    t.settle("abcd");
    t.set("abcd", 2);
    t.doc.emit(fakeEvent("selectionchange"));
    const played = t.hybrid.playing();
    line.remove();
    line = nodes[1]!;
    t.field.append(line);
    t.set("abcd", 0);
    played();
    expect(t.read()).toEqual({ text: "abcd", anchor: 2, head: 2 });
    // And where its node stays, with less text: nobody moves the caret while the replay plays.
    const again = t.hybrid.playing();
    t.set("abcd", 0);
    again();
    expect(t.read()).toEqual({ text: "abcd", anchor: 2, head: 2 });
  });

  it("keeps a caret that has just moved, as the browser has not told yet, in a patched editor", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("abcd");
    t.settle("abcd");
    t.set("abcd", 3);
    t.hybrid.look(7);
    // Its nodes are new, and the caret somewhere in them.
    t.set("abcd", 0);
    t.hybrid.patched();
    expect(t.read()).toEqual({ text: "abcd", anchor: 3, head: 3 });
  });

  it("goes on at the end of an editor that the focus comes back to with its new nodes", async () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("ab");
    t.settle("ab");
    t.other.focus();
    t.emit("focusout");
    await Promise.resolve();
    // The page has its focus there still, as with a button that takes none.
    expect(t.hybrid.look(7)).toBe(true);
    // As the caret is put into the new nodes, the browser moves the focus there, before the caret.
    t.set("ab\n", 0);
    t.focus();
    t.set("ab\n", 3);
    t.hybrid.patched();
    expect(t.read()).toEqual({ text: "ab\n", anchor: 3, head: 3 });
  });

  it("asks for the page's copy at once where that has another text, and not for its nodes alone", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("- a");
    t.settle("- a");
    expect(t.others).toEqual([false]);
    t.settle("a");
    expect(t.others).toEqual([false, true]);
  });

  it("keeps the one line of a field that it has emptied, whatever the page puts beside it", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("one");
    t.settle("one");
    const send = t.doc.createElement("button");
    send.closest = () => send;
    t.doc.emit(fakeEvent("mousedown", { target: send }));
    for (const [text, shown] of [
      ["\n", ""],
      ["another", "another"],
    ] as const) {
      const played = t.hybrid.playing();
      t.set(text, 0);
      played();
      expect(t.read().text).toBe(shown);
    }
  });

  it("has the focus come back to no other editor than the page's, once that has the last press", () => {
    let isPressed = true;
    const t = setup({ editable: true, pressOutstanding: () => isPressed });
    expect(t.hybrid.look(7)).toBe(false);
    isPressed = false;
    expect(t.hybrid.look(7)).toBe(true);
    expect(t.hybrid.look(8)).toBe(false);
    t.hybrid.remoteFocus(null);
    expect(t.hybrid.look(7)).toBe(false);
  });

  it("keeps the focus in an editor over a press that sends, and over no other", () => {
    // A form's button has the focus then, also where the page stays: the next keys are not for the field.
    const form = setup();
    form.focus();
    form.type("one");
    const submit = form.doc.createElement("button");
    submit.closest = () => submit;
    const click = fakeEvent("mousedown", { target: submit });
    form.doc.emit(click);
    expect(click.defaultPrevented).toBe(false);

    const t = setup({ editable: true });
    t.focus();
    t.type("one");
    const send = t.doc.createElement("button");
    send.closest = () => send;
    const press = (type: string, target: unknown) => {
      const event = fakeEvent(type, { target: target as never });
      t.doc.emit(event);
      return event.defaultPrevented;
    };
    // A tap, with the click that a browser makes of it, is one press.
    expect(press("touchstart", send) || press("touchend", send)).toBe(false);
    expect(press("mousedown", send)).toBe(true);
    expect(t.lab.changes.filter((change) => change.startsWith("send"))).toHaveLength(1);
    t.advance(2_000);
    expect(press("mousedown", send)).toBe(true);
    expect(press("mousedown", t.other)).toBe(false);
    expect(press("mousedown", t.field)).toBe(false);
  });

  it("leaves the field after a tap on Send where the page does, and what was typed since with it", () => {
    for (const [type, typed, node, isLeft] of [
      ["touchend", "", null, true],
      ["touchend", "x", null, true],
      ["touchend", "x", 7, false],
      ["touchend", "", 7, false],
      ["mousedown", "", null, false],
    ] as const) {
      const t = setup({ editable: true });
      t.focus();
      t.type("one");
      t.settle("one");
      const send = t.doc.createElement("button");
      send.closest = () => send;
      t.doc.emit(fakeEvent(type, { target: send }));
      t.type(typed);
      t.others.length = 0;
      if (node === null) t.settleOutside();
      else t.settle(typed);
      expect(t.doc.activeElement).toBe(isLeft ? null : t.field);
      // It is nowhere in the page, whose copy says what the field has.
      if (isLeft) expect(t.others).toEqual(typed === "" ? [] : [true]);
    }
  });

  it("has a text that the page writes in capitals to edit again once Enter has broken its line", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("one");
    pressEnter(t);
    t.type("two");
    t.settle("ONE\nTWO");
    t.set("ONE\nTWO", 7);
    t.hybrid.patched();
    t.clear();
    t.set("ONE\nTWO", 7, 4);
    t.type("n");
    expect(t.read().text).toBe("ONE\nn");
    expect(t.log().at(-1)).toBe("char:n");
  });

  it("leaves no word that an IME has begun after a tap on Send", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("one");
    t.settle("one");
    const send = t.doc.createElement("button");
    send.closest = () => send;
    t.doc.emit(fakeEvent("touchend", { target: send }));
    t.emit("compositionstart", { data: "" });
    t.set("t");
    t.emit("input", { inputType: "insertCompositionText", data: "t", isComposing: true });
    t.settleOutside();
    expect(t.doc.activeElement).toBe(t.field);
    t.clear();
    t.set("天");
    t.emit("compositionend", { data: "天" });
    expect(t.log()).toEqual(["text:天"]);
    t.settle("天");
    expect(t.doc.activeElement).toBe(t.field);
  });

  it("shows a message again soon that the page has not taken from its button", async () => {
    for (const isTap of [true, false]) {
      const t = setup({ editable: true });
      t.focus();
      t.type("one");
      t.settle("one");
      const send = t.doc.createElement("button");
      send.closest = () => send;
      t.doc.emit(fakeEvent(isTap ? "touchend" : "mousedown", { target: send }));
      expect(t.read().text).toBe("");
      t.settleOutside();
      if (isTap) t.emit("focusout");
      await Promise.resolve();
      t.others.length = 0;
      t.advance(KEPT_MS + 1);
      expect(t.others).toEqual([true]);
      // Its copy has it still.
      t.set("one");
      t.hybrid.patched();
      expect(t.read().text).toBe("one");
    }
  });

  it("has what was typed since a press on Send, however late the page clears its field", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("one");
    t.settle("one");
    const send = t.doc.createElement("button");
    send.closest = () => send;
    t.doc.emit(fakeEvent("mousedown", { target: send }));
    t.type("two");
    t.settle("onetwo");
    t.set("onetwo");
    t.hybrid.patched();
    t.advance(KEPT_MS + 1);
    t.clear();
    t.set("");
    t.settle("");
    t.hybrid.replayApplied();
    expect(t.log()).toEqual(["text:two"]);
    expect(t.read().text).toBe("two");
  });

  it("sends an edit of a text that the page did not take, however soon one sends it again", () => {
    for (const shows of ["copy", "timer"] as const) {
      const t = setup({ editable: true });
      t.focus();
      t.type("hello");
      t.settle("hello");
      const send = t.doc.createElement("button");
      send.closest = () => send;
      const press = () => t.doc.emit(fakeEvent("mousedown", { target: send }));
      press();
      t.type("x");
      t.settle("hellox");
      if (shows === "timer") t.advance(KEPT_MS + 1);
      t.set("hellox");
      t.hybrid.patched();
      if (shows === "copy") t.advance(KEPT_MS + 1);
      expect(t.read().text).toBe("hellox");
      t.clear();
      for (const text of ["hello", "hell", "hel"]) t.edit("deleteContentBackward", text);
      t.advance(20);
      press();
      expect([shows, t.log()]).toEqual([shows, ["Backspace", "Backspace", "Backspace"]]);
    }
  });

  it("types on in the field that the page has cleared, also where its answer to the first Enter is behind that", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("one");
    t.settle("one");
    pressEnter(t);
    expect(t.read().text).toBe("one");
    t.set("");
    t.hybrid.replayApplied();
    t.type("f");
    expect(t.read().text).toBe("f");
    t.settle("f");
    t.set("f");
    t.hybrid.patched();
    t.type("g");
    expect(t.read().text).toBe("fg");
  });

  it("sends an edit that waits with the next Enter, also where one types on faster than the page answers", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("see teh");
    t.settle("see teh");
    const pressed = t.stamped() + 2;
    const control = t.doc.createElement("button");
    control.closest = (selector: string) => (selector === SEND_CONTROLS ? control : null) as never;
    t.doc.emit(fakeEvent("mousedown", { target: control }));
    // The press and its release. Nothing comes of them.
    t.typeElsewhere("");
    t.typeElsewhere("");
    t.edit("insertReplacementText", "see the", 7);
    const more = " and some more words";
    for (let at = 1; at <= more.length; at++) {
      t.type(more[at - 1]!);
      t.advance(100);
      if (at >= 3)
        t.settle(`see teh${more.slice(0, at - 3)}`, undefined, 7, undefined, pressed + at - 3);
    }
    t.clear();
    pressEnter(t);
    expect(t.log().slice(-2)).toEqual([`text:he${more}`, "Enter"]);
  });

  it("holds an edit of a text that a button may have sent as long after the page's answer as that may clear it", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("see teh");
    t.settle("see teh");
    const control = t.doc.createElement("button");
    control.closest = (selector: string) => (selector === SEND_CONTROLS ? control : null) as never;
    t.doc.emit(fakeEvent("mousedown", { target: control }));
    // The press, which gets a number as any input.
    t.typeElsewhere("");
    t.clear();
    t.advance(150);
    t.edit("insertReplacementText", "see the", 7);
    // The press was long on its way.
    t.advance(600);
    t.settle("see teh");
    t.reconciles.length = 0;
    t.advance(KEPT_MS - 1);
    expect([t.reconciles.length, t.log()]).toEqual([0, []]);
    // Only now is the page's copy asked for, which has the text still: the edit goes.
    t.advance(1);
    expect([t.reconciles.length, t.log()]).toEqual([1, []]);
    t.set("see teh");
    t.hybrid.patched();
    expect(t.log()).toEqual(["Backspace", "Backspace", "text:he"]);
  });

  it("takes no text that the page has cleared for an edit that waits, as one comes back to the field", async () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("hello");
    t.settle("hello");
    const control = t.doc.createElement("button");
    control.closest = (selector: string) => (selector === SEND_CONTROLS ? control : null) as never;
    t.doc.emit(fakeEvent("mousedown", { target: control }));
    t.doc.activeElement = null;
    t.emit("focusout");
    await Promise.resolve();
    t.clear();
    t.set("");
    t.focus();
    t.hybrid.patched();
    t.advance(KEPT_MS);
    t.hybrid.patched();
    expect([t.read().text, t.log()]).toEqual(["", []]);
  });

  it("shows an edit that waits also as the page's copy comes, and sends it at the next press", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("hello");
    t.settle("hello");
    pressEnter(t);
    t.settle("hello");
    t.type("x");
    t.settle("hellox");
    t.set("hellox");
    t.hybrid.patched();
    t.clear();
    for (const text of ["hello", "hell"]) t.edit("deleteContentBackward", text);
    t.settle("hello");
    t.set("hello");
    t.hybrid.patched();
    expect([t.read().text, t.log()]).toEqual(["hell", ["Backspace"]]);
    pressEnter(t);
    expect(t.log()).toEqual(["Backspace", "Backspace", "Enter"]);
  });

  it("lets a new editor go that has come without the page's focus", () => {
    for (const told of ["there", "nowhere", "reported"] as const) {
      const t = setup({ editable: true });
      t.focus();
      t.type("one");
      t.settle("one");
      pressEnter(t);
      t.doc.body.append(t.next);
      t.next.focus();
      if (told === "reported") t.hybrid.remoteFocus({ id: -1, editable: true });
      expect(t.hybrid.handOver(t.field as never, t.next as never)).toBe(true);
      const letter = { target: t.next, inputType: "insertText", data: "x", isComposing: false };
      t.emit("beforeinput", letter);
      Object.assign(t.nextState, { text: "x", anchor: 1, head: 1 });
      t.emit("input", letter);
      t.others.length = 0;
      if (told === "there") t.settle("x", [1, 1], -1);
      else t.settleOutside();
      expect(t.doc.activeElement).toBe(told === "nowhere" ? null : t.next);
    }
  });

  describe("in the editor for the next message, which the page mounts a while after it is sent", () => {
    /** Sent by Enter, and typed on at once. */
    const sent = (typed: string) => {
      const t = setup({ editable: true });
      t.focus();
      t.type("one");
      t.settle("one");
      pressEnter(t);
      const at = t.stamped();
      for (const key of typed) {
        if (key === "<") {
          t.emit("keydown", { key: "Backspace", code: "Backspace" });
          t.edit("deleteContentBackward", t.read().text.slice(0, -1));
        } else t.type(key);
      }
      return {
        ...t,
        /** The page has taken so many of those by then, and had its focus nowhere. */
        nowhere: (count = Infinity) => t.settleOutside(Math.min(t.stamped(), at + count * 2)),
        mount: (text = "") => {
          t.field.remove();
          t.doc.body.append(t.next);
          t.next.focus();
          Object.assign(t.nextState, { text, anchor: text.length, head: text.length });
          t.emit("focusin", { target: t.next });
          expect(t.hybrid.handOver(t.field as never, t.next as never)).toBe(true);
        },
        /** The page has taken so many, and has this in it now. */
        told: (text: string, count: number) => {
          const until = Math.min(t.stamped(), at + count * 2);
          t.settle(text, [text.length, text.length], -1, text.length, until);
        },
      };
    };

    it("shows nothing that the page had no field for", () => {
      for (const text of ["", " on"]) {
        const t = sent("ty");
        t.nowhere();
        t.mount(text);
        expect(t.nextState.text).toBe(text);
        expect(t.hybrid.model()?.text).toBe(text);
      }
    });

    it("goes on with what the page has not told of yet", () => {
      const t = sent("abc");
      t.nowhere(2);
      t.mount();
      expect(t.nextState).toEqual({ text: "c", anchor: 1, head: 1 });
      t.told("c", 3);
      expect(t.nextState.text).toBe("c");
      expect(t.others).not.toContain(true);
    });

    it("knows by what is in it what came before it", () => {
      const t = sent("abcd");
      t.mount("c");
      expect(t.nextState).toEqual({ text: "cd", anchor: 2, head: 2 });
    });

    it("takes a letter back that was taken back", () => {
      const t = sent("ab<c");
      t.mount();
      expect(t.nextState).toEqual({ text: "ac", anchor: 2, head: 2 });
    });

    it("lets go what turns out to have come before it, and keeps what is on its way", () => {
      const t = sent("abcd");
      t.mount();
      expect(t.nextState.text).toBe("abcd");
      t.told("bc", 3);
      expect(t.nextState).toEqual({ text: "bcd", anchor: 3, head: 3 });
      expect(t.hybrid.model()).toMatchObject({ text: "bcd", anchor: 3, selKnown: true });
      t.told("bcd", 4);
      expect(t.nextState.text).toBe("bcd");
      expect(t.others).not.toContain(true);
    });

    it("takes it for what was typed where the page writes that otherwise, and presses no key there", () => {
      // A Select All, to find the caret, would take the whole page while that has its focus nowhere.
      for (const isTold of [false, true]) {
        const t = sent("ab");
        if (isTold) t.nowhere();
        t.mount("A");
        const text = isTold ? "A" : "ab";
        expect(t.hybrid.model()).toMatchObject({ text, anchor: text.length, selKnown: true });
      }
    });

    it("looks at a long text once", () => {
      const pasted = "a line of a long text\n".repeat(5_000) + "end";
      for (const [here, taken] of [
        ["", "ab"],
        ["", `ab${pasted}`],
        ["b", "ab"],
      ] as const) {
        const t = sent("ab");
        t.typeElsewhere(pasted);
        t.typeElsewhere("c");
        const began = performance.now();
        t.mount(here);
        const left = taken.slice(taken.length - 1);
        expect(t.nextState.text).toBe(`${here === "" ? "ab" : "b"}${pasted}c`);
        // The page's field has come after most of it.
        t.settle(left, [1, 1], -1, 1, taken.length > 2 ? t.stamped() - 1 : t.stamped() - 2);
        expect(t.nextState.text).toBe(`${left}${taken.length > 2 ? "" : pasted}c`);
        expect(performance.now() - began).toBeLessThan(500);
      }
    });

    it("breaks no line there for a second Enter", () => {
      const t = sent("");
      pressEnter(t);
      t.mount();
      expect(t.nextState.text).toBe("");
    });

    it("does the same where the page has emptied the one before at first", () => {
      const t = sent("");
      t.settle("");
      t.type("ab");
      t.settle("ab");
      t.type("c");
      t.mount();
      expect(t.nextState).toEqual({ text: "c", anchor: 1, head: 1 });
    });
  });

  it("stays behind what was on its way as one came into the field", () => {
    for (const isAtOnce of [true, false]) {
      const t = setup({ editable: true });
      Object.assign(t.doc, { getSelection: () => ({ anchorNode: t.field }) });
      t.typeElsewhere("zhong");
      t.emit("mousedown");
      t.focus();
      t.emit("selectionchange");
      const played = t.hybrid.playing();
      t.set("zhong", 0);
      played();
      expect(t.read()).toEqual({ text: "zhong", anchor: 5, head: 5 });
      if (!isAtOnce) {
        // Where the caret is says the page: nothing is sent for it.
        t.advance(1_000);
        expect(t.log()).toEqual([]);
        t.settle("zhong");
      }
      t.type("a");
      expect(t.read().text).toBe("zhonga");
      expect(t.log().at(-1)).toBe("char:a");
      expect(t.log()).not.toContain("ArrowLeft");
    }
  });

  it("takes no new editor for the one that a button was pressed beside", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("one");
    t.settle("one");
    const plus = t.doc.createElement("button");
    plus.closest = ((selector: string) => (selector.includes("send") ? null : plus)) as never;
    t.doc.emit(fakeEvent("mousedown", { target: plus }));
    t.type("x");
    t.clear();
    t.doc.body.append(t.next);
    t.next.focus();
    expect(t.hybrid.handOver(t.field as never, t.next as never)).toBe(false);
    expect(t.nextState.text).toBe("");
  });

  it("goes on, with text and caret, in the editor the page puts in place of the one typed in", () => {
    const t = setup({ editable: true });
    t.focus();
    t.set("jkl", 1);
    t.type("a");
    t.clear();
    // Once out of the page, the old one has no caret any more.
    Object.assign(t.doc, { getSelection: () => ({ anchorNode: null }) });
    t.field.isConnected = false;
    t.set("jakl", 4);
    t.hybrid.playing();
    // The page's new editor holds the text from before the last key.
    t.doc.body.append(t.next);
    t.next.focus();
    Object.assign(t.nextState, { text: "jkl", anchor: 3, head: 3 });
    expect(t.hybrid.handOver(t.field as never, t.next as never)).toBe(true);
    expect(t.nextState).toEqual({ text: "jakl", anchor: 2, head: 2 });
    expect(t.hybrid.model()).toMatchObject({ text: "jakl", anchor: 2, head: 2, selKnown: true });
    expect(t.log()).toEqual([]);
  });

  it("goes on at the caret in an editor that comes anew with the text written otherwise", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("hello");
    t.settle("HELLO");
    t.set("hello", 2);
    t.type("a");
    t.field.isConnected = false;
    t.doc.body.append(t.next);
    t.next.focus();
    Object.assign(t.nextState, { text: "HELLO", anchor: 5, head: 5 });
    expect(t.hybrid.handOver(t.field as never, t.next as never)).toBe(true);
    expect(t.nextState).toEqual({ text: "heallo", anchor: 3, head: 3 });
    expect(t.hybrid.model()).toMatchObject({ text: "heallo", anchor: 3, selKnown: true });
  });

  describe.each([true, false])(
    "in a field that the page puts in another place (editor: %s)",
    (editable) => {
      it("goes on at the caret, with what the page has not got yet", () => {
        const t = setup({ editable });
        t.focus();
        t.type("hello");
        t.settle("hello");
        t.set("hello", 2);
        t.type("ab");
        t.clear();
        const old = t.field;
        t.moved("heallo");
        expect(t.read()).toEqual({ text: "heabllo", anchor: 4, head: 4 });
        expect(t.doc.activeElement).toBe(t.field);
        // Told later that the page has its focus there, it is not taken for a new one.
        expect(t.hybrid.handOver(old as never, t.field as never)).toBe(true);
        t.type("c");
        expect(t.log()).toEqual(["char:c"]);
        expect(t.hybrid.model()).toMatchObject({ text: "heabcllo", anchor: 5, head: 5 });
      });

      it("goes on at the caret where the page has everything", () => {
        const t = setup({ editable });
        t.focus();
        t.type("hello");
        t.settle("hello");
        t.clear();
        t.moved("hello");
        t.type("!");
        expect(t.log()).toEqual(["char:!"]);
        expect(t.read()).toEqual({ text: "hello!", anchor: 6, head: 6 });
      });

      it("takes the page's word for its text once nothing is on its way", () => {
        const t = setup({ editable });
        t.focus();
        t.type("hello");
        t.settle("hello");
        t.moved("");
        expect(t.read().text).toBe("");
      });

      it("keeps the letters of an open composition, which ends there", () => {
        const t = setup({ editable });
        t.focus();
        t.type("a");
        t.settle("a");
        t.clear();
        t.emit("compositionstart", { data: "" });
        t.set("ani");
        t.emit("input", { isComposing: true, inputType: "insertCompositionText" });
        t.moved("a");
        expect(t.read()).toEqual({ text: "ani", anchor: 3, head: 3 });
        expect(t.log()).toEqual(["text:ni"]);
        t.type("b");
        expect(t.log()).toEqual(["text:ni", "char:b"]);
      });
    },
  );

  it("goes on after what was typed since Enter in the editor that the page mounts for the next message", () => {
    for (const typed of ["", "mess"]) {
      const t = setup({ editable: true });
      t.focus();
      t.type("one");
      t.settle("one");
      pressEnter(t);
      t.type(typed);
      t.clear();
      t.doc.body.append(t.next);
      t.next.focus();
      t.emit("focusin", { target: t.next });
      expect(t.hybrid.handOver(t.field as never, t.next as never)).toBe(true);
      const caret = typed.length;
      expect(t.hybrid.model()).toMatchObject({ text: typed, anchor: caret, selKnown: true });
      expect(t.log()).toEqual([]);
    }
  });

  it("goes on in the editor that the page mounts with the text for a line break", () => {
    for (const typed of ["", "t"]) {
      const t = setup({ editable: true });
      t.focus();
      t.type("one");
      t.settle("one");
      pressEnter(t);
      t.type(typed);
      t.clear();
      t.doc.body.append(t.next);
      t.next.focus();
      Object.assign(t.nextState, { text: "one\n", anchor: 0, head: 0 });
      t.emit("focusin", { target: t.next });
      expect(t.hybrid.handOver(t.field as never, t.next as never)).toBe(true);
      const [text, caret] = [`one\n${typed}`, 4 + typed.length];
      expect(t.nextState).toEqual({ text, anchor: caret, head: caret });
      expect(t.hybrid.model()).toMatchObject({ text, anchor: caret, selKnown: true });
      expect(t.log()).toEqual([]);
    }
  });

  it("takes the page's word for an editor put in place of one with nothing on its way", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("a");
    t.settle("a");
    t.doc.body.append(t.next);
    t.next.focus();
    t.nextState.text = "another";
    expect(t.hybrid.handOver(t.field as never, t.next as never)).toBe(false);
    expect(t.nextState.text).toBe("another");
  });

  it("types back what was typed after Enter into a composer the page cleared late", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("hello");
    pressEnter(t);
    t.type("world");
    t.settle("helloworld");
    t.clear();
    // The page's clear, patched into the replay.
    t.set("", 0);
    t.hybrid.patched();
    expect(t.log()).toEqual(["text:world"]);
    expect(t.read()).toEqual({ text: "world", anchor: 5, head: 5 });
  });
});

describe("hybrid input: a page that answers later than one types", () => {
  type Does = "break" | "send" | "nothing";
  /** A field that does this at Enter, and takes every other key as a browser's does. */
  const taker = (does: (text: string) => Does, sent: string[] = [], most = Infinity) => ({
    field: { text: "", anchor: 0, head: 0 } as FieldState,
    sent,
    enter() {
      const did = does(this.field.text);
      if (did === "break") this.type({ t: "newline", shift: true });
      else if (did === "send") this.send();
    },
    send() {
      if (this.field.text.trim() === "") return;
      sent.push(this.field.text);
      this.field = { text: "", anchor: 0, head: 0 };
    },
    type(op: Parameters<typeof play>[1]) {
      const next = play(this.field, op);
      if (next.text.length <= most) this.field = next;
    },
  });

  /** The page: what was sent reaches it one by one, and it answers at an Enter and at the last. */
  const live = (t: ReturnType<typeof setup>, does: (text: string) => Does, most?: number) => {
    const at = taker(does, [], most);
    let [taken, iseq, asked] = [0, 0, 0];
    const answer = () => {
      if (t.editable === null) t.hybrid.pageValue(7, at.field.text);
      const { text, anchor, head } = at.field;
      t.settle(text, [Math.min(anchor, head), Math.max(anchor, head)], 7, undefined, iseq);
      t.advance(1);
    };
    const take = () => {
      const message = t.sent[taken++]!;
      if ((message.t as string) === "press") {
        at.send();
        answer();
      }
      if (message.t !== "key" && message.t !== "text") return;
      iseq += 1;
      let isFenced = false;
      if (message.t === "text") at.type({ t: "insert", text: message.insert });
      else if (message.kind === "down") {
        const shift = (message.mods & 8) !== 0;
        if (message.key === "Enter" && !shift) {
          at.enter();
          isFenced = true;
        } else if (message.key === "Enter") at.type({ t: "newline", shift });
        else if (message.key === "a" && message.mods & 2) at.type({ t: "selectAll" });
        else if (message.text !== undefined) at.type({ t: "char", text: message.text });
        else at.type({ t: "key", key: message.key as "Delete", shift });
      }
      if (isFenced || iseq === t.stamped()) answer();
    };
    /** Its copy of the editor, which comes while nothing is on its way. */
    const patch = () => {
      if (t.editable === null || asked === t.reconciles.length || !t.hybrid.idle()) return;
      asked = t.reconciles.length;
      const end = t.read().text.length - t.read().head;
      t.set(at.field.text, Math.max(0, at.field.text.length - end));
      t.hybrid.patched();
    };
    return {
      at,
      /** It gets the next `most` of what was sent. */
      gets(most = Infinity) {
        for (let n = 0; n < most && taken < t.sent.length; n++) take();
        if (taken === t.sent.length) patch();
      },
    };
  };

  const breakLine = (t: ReturnType<typeof setup>) => {
    const shiftEnter = { key: "Enter", code: "Enter", shiftKey: true };
    if (!t.emit("keydown", shiftEnter).defaultPrevented) {
      const { text, head } = t.read();
      t.edit("insertLineBreak", `${text.slice(0, head)}\n${text.slice(head)}`, head + 1);
    }
  };
  const backspace = (t: ReturnType<typeof setup>) => {
    t.emit("keydown", { key: "Backspace", code: "Backspace" });
    const { text, head } = t.read();
    if (head > 0)
      t.edit("deleteContentBackward", text.slice(0, head - 1) + text.slice(head), head - 1);
    t.emit("keyup", { key: "Backspace", code: "Backspace" });
  };
  const caretTo = (t: ReturnType<typeof setup>, at: number) => {
    t.emit("keydown", { key: "ArrowLeft", code: "ArrowLeft" });
    t.set(t.read().text, at);
    t.doc.emit(fakeEvent("selectionchange"));
    t.emit("keyup", { key: "ArrowLeft", code: "ArrowLeft" });
  };

  it("has the letters in their order after several Enters in an empty field", () => {
    const t = setup({ editable: true });
    const page = live(t, () => "break");
    t.focus();
    pressEnter(t);
    pressEnter(t);
    t.type("a");
    page.gets(2);
    // The first Enter's break is known; the second is taken to have made one as well.
    expect(t.read()).toEqual({ text: "\n\na", anchor: 3, head: 3 });
    t.type("bc");
    page.gets();
    expect(t.read()).toEqual({ text: "\n\nabc", anchor: 5, head: 5 });
    expect(page.at.field).toEqual({ text: "\n\nabc", anchor: 5, head: 5 });
    expect(t.log()).toEqual(["Enter", "Enter", "char:a", "char:b", "char:c"]);
  });

  it("puts nothing before an Enter in a field that a press on Send has emptied", async () => {
    const t = setup({ editable: true });
    const page = live(t, () => "break");
    t.focus();
    t.type("ab");
    const button = t.doc.createElement("button");
    button.closest = () => button;
    t.hybrid.pressed(button as never);
    t.sent.push({ t: "press" } as never);
    t.other.focus();
    t.emit("focusout");
    await Promise.resolve();
    // Back in it before the page has said a word.
    t.focus();
    t.emit("mousedown");
    pressEnter(t);
    t.type("c");
    // An editor takes no Enter after a Select All in an empty field.
    expect(t.log().slice(-2)).toEqual(["Enter", "char:c"]);
    expect(t.log()).not.toContain("Ctrl+a");
    page.gets();
    expect(page.at.sent).toEqual(["ab"]);
    expect(page.at.field.text).toBe("\nc");
    expect(t.read().text).toBe("\nc");
  });

  it("has the line shown that it breaks itself, as a browser does only for what is typed", () => {
    const t = setup({ editable: true });
    const page = live(t, () => "break");
    t.focus();
    t.type("ab");
    pressEnter(t);
    page.gets();
    pressEnter(t);
    breakLine(t);
    expect(t.broke).toEqual([3, 4, 5]);
  });

  it("goes on in a text area whose last Enter sent, with no break that the page does not have", () => {
    const t = setup();
    const page = live(t, (text) => (text.endsWith("ef") ? "send" : "break"));
    t.focus();
    for (const [index, line] of ["ab", "cd", "ef"].entries()) {
      if (index > 0) pressEnter(t);
      t.type(line);
    }
    pressEnter(t);
    t.type("gh");
    page.gets();
    expect(page.at.sent).toEqual(["ab\ncd\nef"]);
    expect(t.read()).toEqual({ text: "gh", anchor: 2, head: 2 });
    t.type("ij");
    page.gets();
    expect(page.at.field.text).toBe("ghij");
    expect(t.read().text).toBe("ghij");
  });

  describe("gives the page its Enter where the browser here makes no break of it", () => {
    for (const does of ["send", "break"] as const)
      for (const by of ["a key", "a soft keyboard"])
        it(`in a text area that is full, by ${by}, where Enter is to ${does}`, () => {
          const t = setup();
          const page = live(t, () => does, 5);
          t.focus();
          t.type("hello");
          page.gets();
          const before = t.log().length;
          // It is let go, and no input event follows.
          if (by === "a key") t.emit("keydown", { key: "Enter", code: "Enter" });
          else {
            t.emit("keydown", { key: "Unidentified", code: "" });
            t.emit("beforeinput", { inputType: "insertLineBreak", isComposing: false });
          }
          t.advance(1);
          t.emit("keyup", { key: "Enter", code: "Enter" });
          expect(t.log().slice(before)).toEqual(["Enter"]);
          page.gets();
          expect(page.at.sent).toEqual(does === "send" ? ["hello"] : []);
          expect(t.read().text).toBe(does === "send" ? "" : "hello");
        });
  });

  it("types back at once what a page took along that cleared its field a moment after Enter", () => {
    for (const [isKnown, isSeen] of [
      [true, true],
      [true, false],
      [false, true],
    ]) {
      const t = setup({ editable: true });
      const page = live(t, () => "break");
      t.focus();
      t.type("a");
      if (isKnown) pressEnter(t);
      page.gets();
      // The next Enter sends the text, and the field is cleared once a letter has come.
      const text = page.at.field.text;
      page.at.enter = () => void page.at.sent.push(page.at.field.text);
      pressEnter(t);
      const entered = t.stamped();
      t.type("next");
      if (isSeen) page.gets(4);
      else {
        // The page answers only once it has cleared the field.
        page.at.enter = () => {};
        page.gets(4);
        page.at.sent.push(text);
        t.settle("", undefined, 7, undefined, entered + 2);
      }
      // It broke no line, where the last one had done so at once.
      expect(t.read().text).toBe("next");
      page.at.field = { text: "", anchor: 0, head: 0 };
      page.gets();
      expect(page.at.sent).toEqual([text]);
      expect(page.at.field.text).toBe("next");
      expect(t.read()).toEqual({ text: "next", anchor: 4, head: 4 });
    }
  });

  it("takes an Enter in an empty field for none, not for the break that follows it", () => {
    const t = setup({ editable: true });
    const page = live(t, () => "send");
    t.focus();
    t.type("hello");
    pressEnter(t);
    page.gets();
    pressEnter(t);
    breakLine(t);
    page.gets(2);
    expect(t.read()).toEqual({ text: "\n", anchor: 1, head: 1 });
    t.type("ab");
    page.gets();
    expect(page.at.field.text).toBe("\nab");
    expect(t.read()).toEqual({ text: "\nab", anchor: 3, head: 3 });
    pressEnter(t);
    expect(t.read().text).toBe("");
  });

  it("remembers what Enter does in a site's editors, whatever was sent with its button since", () => {
    const t = setup({ editable: true });
    const page = live(t, () => "break");
    t.focus();
    t.type("ab");
    pressEnter(t);
    page.gets();
    expect(t.read().text).toBe("ab\n");
    const button = t.doc.createElement("button");
    button.closest = () => button;
    t.hybrid.pressed(button as never);
    t.sent.push({ t: "press" } as never);
    t.type("cd");
    pressEnter(t);
    // Before the page has said a word of the press.
    expect(t.read().text).toBe("cd\n");
    page.gets();
    expect(page.at.sent).toEqual(["ab\n"]);
    expect(page.at.field.text).toBe("cd\n");
    expect(t.read().text).toBe("cd\n");
  });

  it("has the caret where the person put it before a press that takes the page's focus", () => {
    const t = setup({ editable: true });
    const page = live(t, () => "break");
    t.focus();
    breakLine(t);
    page.gets();
    caretTo(t, 0);
    const button = t.doc.createElement("button");
    button.closest = () => button;
    t.clear();
    t.hybrid.pressed(button as never);
    expect(t.log()).toEqual(["ArrowLeft"]);
    t.type("a");
    expect(t.log()).toEqual(["ArrowLeft", "text:a"]);
    expect(t.read().text).toBe("a\n");
  });

  it("does not show the rest of a message of which the page took out what it knows of", () => {
    const t = setup({ editable: true });
    const page = live(t, () => "break");
    t.focus();
    t.type("ab");
    pressEnter(t);
    page.gets();
    t.type("cd");
    page.gets(3);
    // A button that does not say what it does.
    const button = t.doc.createElement("button");
    button.closest = ((selector: string) => (selector.includes("send") ? null : button)) as never;
    t.hybrid.pressed(button as never);
    t.sent.push({ t: "press" } as never);
    const played = t.hybrid.playing();
    t.set("cd", 0);
    played();
    expect(t.read()).toEqual({ text: "ab\ncd", anchor: 5, head: 5 });
    page.gets();
    t.type("e");
    page.gets();
    expect(page.at.sent).toEqual(["ab\ncd"]);
    expect(t.read().text).toBe("e");
    expect(page.at.field.text).toBe("e");
  });

  it("sends no key that could press the button before a text has brought the focus back", () => {
    const t = setup({ editable: true });
    t.focus();
    t.type("ab");
    t.settle("ab");
    const button = t.doc.createElement("button");
    button.closest = () => button;
    t.hybrid.pressed(button as never);
    t.clear();
    pressEnter(t);
    caretTo(t, 0);
    backspace(t);
    t.advance(1_000);
    expect(t.log()).toEqual([]);
    t.type("c");
    expect(t.log()).toEqual(["text:c"]);
    // Nor after the page has answered the press, unless its focus is in the field.
    for (const node of [9, 7]) {
      t.hybrid.pressed(button as never);
      t.settle("abc", undefined, node);
      t.clear();
      pressEnter(t);
      expect(t.log()).toEqual(node === 9 ? [] : ["Enter"]);
    }
  });

  it("types only what is new where text comes without the focus here, as after a tap on Send", async () => {
    const t = setup();
    t.focus();
    t.type("hello");
    t.hybrid.pageValue(7, "hello");
    t.settle("hello");
    t.other.focus();
    t.emit("focusout");
    await Promise.resolve();
    t.clear();
    // The page took the message; a soft keyboard types on into the field that has the selection.
    t.hybrid.pageValue(7, "");
    t.set("", 0);
    t.set("丙");
    t.emit("input", { inputType: "insertText", isComposing: false });
    expect(t.log()).toEqual(["text:丙"]);
    expect(t.hybrid.model()?.text).toBe("丙");
  });

  describe("a word that an IME was composing as Send was tapped", () => {
    /** The browser ends the composition as the focus goes, and after that a keyboard corrects the word. */
    const tapped = async (editable: boolean, by: "IME" | "browser" | "browser, late") => {
      const t = setup({ editable });
      const page = live(t, () => "send");
      t.focus();
      t.type("hello ");
      t.emit("compositionstart", { data: "" });
      t.set("hello wor");
      t.emit("input", { isComposing: true, inputType: "insertCompositionText", data: "wor" });
      const ends = () => t.emit("compositionend", { data: "wor", isTrusted: by === "IME" });
      if (by === "IME") ends();
      const button = t.doc.createElement("button");
      button.closest = () => button;
      t.doc.emit(fakeEvent("mousedown", { target: button }));
      t.sent.push({ t: "press" } as never);
      if (by === "browser") ends();
      t.other.focus();
      t.emit("focusout");
      await Promise.resolve();
      if (by === "browser, late") ends();
      return { t, page };
    };
    const corrects = (t: ReturnType<typeof setup>) => {
      t.set(`${t.read().text}world`);
      // No beforeinput of the field's comes with it: that has no focus.
      t.emit("input", { inputType: "insertText", isComposing: false });
    };

    for (const editable of [true, false])
      for (const by of ["browser", "browser, late"] as const)
        for (const isAnswered of [true, false])
          it(`goes with the message, however a keyboard corrects it (${editable ? "editor" : "text area"}, ${by}, ${isAnswered})`, async () => {
            const { t, page } = await tapped(editable, by);
            if (isAnswered) page.gets();
            corrects(t);
            t.hybrid.pageMutation([7]);
            page.gets();
            t.advance(MUTATION_CHECK_MS);
            page.gets();
            expect(page.at.sent).toEqual(["hello wor"]);
            expect(page.at.field.text).toBe("");
            expect(t.read().text).toBe("");
            // What is typed there later has nothing to do with it, by a keyboard without keys too.
            t.advance(LATE_WORD_MS);
            corrects(t);
            page.gets();
            expect(page.at.field.text).toBe("world");
          });

    it.each(["😊", "？", "Thanks ", "well "])(
      "takes nothing else for that word: %s",
      async (text) => {
        const { t, page, inserts } = await pressed(true, "tap", "kept");
        page.gets();
        inserts(text);
        page.gets();
        // One that begins as the word does may be that word, once.
        const isLost = text === "well ";
        expect(t.read().text).toBe(isLost ? "" : text);
        inserts(text);
        page.gets();
        expect(page.at.field.text).toBe(isLost ? text : text + text);
        expect(t.read().text).toBe(page.at.field.text);
      },
    );

    it("is no letter that is typed after it, be it the same", async () => {
      const { t, page, inserts } = await pressed(true, "click", "kept", "z");
      page.gets();
      t.emit("keydown", { key: "z", code: "KeyZ" });
      inserts("z");
      page.gets();
      expect(page.at).toMatchObject({ sent: ["hello z"], field: { text: "z" } });
    });

    /** The focus stays in the field; what an IME makes of its letters goes where they are, if they are. */
    const pressed = async (
      editable: boolean,
      by: "tap" | "click",
      focus: "kept" | "back",
      word = "wor",
    ) => {
      const t = setup({ editable });
      const page = live(t, () => "send");
      t.focus();
      t.type("hello ");
      t.emit("compositionstart", { data: "" });
      t.set(`hello ${word}`);
      t.emit("input", { isComposing: true, inputType: "insertCompositionText", data: word });
      const button = t.doc.createElement("button");
      button.closest = () => button;
      // One that does not say that it sends takes the focus.
      if (focus === "back")
        button.closest = ((selector: string) =>
          selector.includes("send") ? null : button) as never;
      const events = by === "tap" ? ["touchstart", "touchend", "mousedown"] : ["mousedown"];
      for (const type of events) t.doc.emit(fakeEvent(type, { target: button }));
      t.sent.push({ t: "press" } as never);
      if (focus === "back") {
        t.emit("compositionend", { data: "wor", isTrusted: false });
        t.other.focus();
        t.emit("focusout");
        await Promise.resolve();
        // As the page's copy does, which has the field as the page has it.
        page.gets();
        t.set(page.at.field.text);
        t.focus();
      }
      const inserts = (data: string, inputType = "insertText") => {
        const event = fakeEvent("beforeinput", { target: t.field, inputType, data });
        t.doc.emit(event);
        if (event.defaultPrevented) return;
        const { text, head } = t.read();
        t.set(text.slice(0, head) + data + text.slice(head), head + data.length);
        t.emit("input", { inputType, isComposing: false });
      };
      return { t, page, inserts };
    };
    describe.each([true, false])(
      "where the focus stays, or comes back (editor: %s)",
      (editable) => {
        it.each([
          ["tap", "kept", true],
          ["tap", "kept", false],
          ["click", "kept", true],
          ["click", "kept", false],
          ["tap", "back", true],
          ["click", "back", true],
        ] as const)("goes with the message (%s, %s, %s)", async (by, focus, isAnswered) => {
          for (const [word, type] of [
            ["world", "insertText"],
            ["你", "insertText"],
            ["world", "insertReplacementText"],
          ] as const) {
            const { t, page, inserts } = await pressed(editable, by, focus);
            if (isAnswered) page.gets();
            inserts(word, type);
            page.gets();
            expect(page.at.sent).toEqual(["hello wor"]);
            expect(page.at.field.text).toBe("");
            expect(t.read().text).toBe("");
            // The next message, at once: by letters, by an IME, and by the same word.
            inserts("a");
            t.emit("compositionstart", { data: "" });
            t.set("a你");
            t.emit("input", { inputType: "insertCompositionText", isComposing: false });
            t.emit("compositionend", { data: "你" });
            inserts("world");
            page.gets();
            expect(page.at.field.text).toBe("a你world");
            expect(t.read().text).toBe("a你world");
          }
        });
      },
    );

    for (const editable of [true, false])
      it(`is done with where a press on a picture leaves the focus in the field (${editable ? "editor" : "text area"})`, () => {
        const t = setup({ editable });
        const page = live(t, () => "send");
        t.focus();
        t.type("hello ");
        // An IME's letters stand for those before, until the field is written.
        let word = "";
        let isIme = false;
        const compose = (letters: string, isComposing = true) => {
          const { text } = t.read();
          isIme = true;
          t.set(
            (word !== "" && text.endsWith(word) ? text.slice(0, -word.length) : text) + letters,
          );
          isIme = false;
          word = letters;
          t.emit("input", { isComposing, inputType: "insertCompositionText" });
        };
        let { value } = t.field;
        Object.defineProperty(t.field, "value", {
          get: () => value,
          set(text: string) {
            if (!isIme && text !== value) word = "";
            value = text;
          },
        });
        t.emit("compositionstart", { data: "" });
        compose("ni");
        const button = t.doc.createElement("button");
        button.closest = () => button;
        t.hybrid.pressed(button as never);
        t.sent.push({ t: "press" } as never);
        compose("hao");
        page.gets();
        compose("好", false);
        page.gets();
        expect(page.at.sent).toEqual(["hello ni"]);
        expect(page.at.field.text).toBe("好");
        expect(t.read().text).toBe("好");
      });

    it("is another's than the one that comes next, where the IME was done with it", async () => {
      const { t, page } = await tapped(true, "IME");
      corrects(t);
      page.gets();
      expect(page.at.sent).toEqual(["hello wor"]);
      expect(page.at.field.text).toBe("world");
      expect(t.read().text).toBe("world");
    });
  });

  /** A person's keys, chosen by a seed: how it ends is told from the same keys typed into a field there. */
  const typeAtRandom = (seed: number, editable: boolean, does: (text: string) => Does) => {
    let state = seed * 7919 + 13;
    const random = (below: number) => {
      state = (state * 1103515245 + 12345) & 0x7fffffff;
      return Math.floor((state / 0x80000000) * below);
    };
    const t = setup({ editable });
    const page = live(t, does);
    const wanted = taker(does);
    let next = 0x4e00;
    const said: string[] = [];
    /** A key that depends on where the caret is, and so on what the person sees. */
    const seen = () => {
      t.advance(200);
      page.gets();
      expect(t.read(), said.join(" ")).toEqual(wanted.field);
    };
    t.focus();
    for (let n = 0; n < 40; n++) {
      const letter = String.fromCharCode(next++);
      const key = random(12);
      if (key < 4) {
        said.push(letter);
        t.type(letter);
        wanted.type({ t: "insert", text: letter });
      } else if (key < 6) {
        said.push(`ime:${letter}`);
        t.emit("compositionstart", { data: "" });
        for (const letters of ["z", "zh", letter]) {
          const { text, head } = t.read();
          const from =
            letters.length === 2 || letters === letter ? head - (letters === "zh" ? 1 : 2) : head;
          t.set(text.slice(0, from) + letters + text.slice(head), from + letters.length);
          t.emit("input", { isComposing: true, inputType: "insertCompositionText" });
          page.gets(random(6));
        }
        t.emit("compositionend", { data: letter });
        wanted.type({ t: "insert", text: letter });
      } else if (key < 9) {
        said.push("Enter");
        pressEnter(t);
        wanted.enter();
      } else if (key === 9) {
        said.push("Shift+Enter");
        breakLine(t);
        wanted.type({ t: "newline", shift: true });
      } else if (key === 10) {
        seen();
        said.push("Backspace");
        backspace(t);
        wanted.type({ t: "key", key: "Backspace" });
      } else {
        seen();
        said.push("Left");
        caretTo(t, Math.max(0, t.read().head - 1));
        wanted.type({ t: "key", key: "ArrowLeft" });
      }
      page.gets(random(6));
    }
    seen();
    expect(page.at, said.join(" ")).toEqual({ ...page.at, field: wanted.field, sent: wanted.sent });
  };

  describe("loses, doubles and exchanges nothing of what is typed at random", () => {
    const pages: Record<string, (text: string) => Does> = {
      sends: () => "send",
      breaks: () => "break",
      "does now this, now that": (text) => (text.length % 3 === 1 ? "send" : "break"),
    };
    for (const [name, does] of Object.entries(pages))
      for (const editable of [true, false])
        it(`into ${editable ? "an editor" : "a text area"} whose Enter ${name}`, () => {
          for (let seed = 1; seed <= SEEDS; seed++) typeAtRandom(seed, editable, does);
        });
  });
});
