/** Page-local clipboard virtualization keeps shared Chrome's OS clipboard out of client data. */
import type { EachDocument } from "./each-document";
import type { Emitter } from "./emit";
import type { NativeMask } from "./native-mask";

interface ClipboardLike {
  writeText(text: string): Promise<void>;
  readText?(): Promise<string>;
  read?(): Promise<ClipboardItem[]>;
  write?(items: ClipboardItem[]): Promise<void>;
}

interface NavigatorLike {
  readonly clipboard?: ClipboardLike;
}

interface SelectionLike {
  /** "Range" when something is selected, in a text field too. */
  readonly type: string;
  toString(): string;
}

interface CopyEventLike {
  readonly clipboardData?: { getData(format: string): string; clearData?(): void } | null;
  readonly isTrusted?: boolean;
  readonly defaultPrevented?: boolean;
  composedPath?(): EventTarget[];
  preventDefault?(): void;
  stopImmediatePropagation?(): void;
}

interface WindowLike {
  addEventListener(
    type: "copy" | "cut" | "paste",
    listener: (event: CopyEventLike) => void,
    capture?: boolean,
  ): void;
  removeEventListener(
    type: "copy" | "cut" | "paste",
    listener: (event: CopyEventLike) => void,
    capture?: boolean,
  ): void;
  getSelection(): SelectionLike | null;
  readonly document?: Pick<Document, "execCommand">;
}

export interface ClipboardHookOptions {
  /** navigator.clipboard as it was at agent start (captureClipboard), or null for none. */
  readonly clipboard: ClipboardLike | null;
  readonly emitter: Pick<Emitter, "emitClipboard">;
  readonly window?: WindowLike;
  readonly eachDocument: EachDocument;
  /** Hardening: the replacements go on the prototype and look like the browser's own. */
  readonly mask?: NativeMask;
}

/**
 * The Clipboard object at agent start, before page code can replace navigator.clipboard, if it has
 * the methods the hooks replace. The hooks check every call's receiver against it.
 */
export function captureClipboard(navigatorLike: NavigatorLike): ClipboardLike | null {
  const clipboard = navigatorLike.clipboard;
  if (clipboard === undefined || typeof clipboard.writeText !== "function") return null;
  return clipboard;
}

/** Installs the observation hooks and returns a test/dev cleanup function. */
export function installClipboardHooks(options: ClipboardHookOptions): () => void {
  const view = options.window ?? (window as unknown as WindowLike);
  const clipboard = options.clipboard ?? undefined;
  const descriptors = new Map<string, PropertyDescriptor | undefined>();
  const prototypeDescriptors = new Map<string, { owner: object; descriptor: PropertyDescriptor }>();
  let text = "";
  let writeVersion = 0;
  let items: ClipboardItem[] = [];
  const remember = (value: string) => {
    text = value;
    options.emitter.emitClipboard(value);
  };
  const mask = options.mask;
  const realm = view as unknown as {
    TypeError?: TypeErrorConstructor;
    DOMException?: typeof DOMException;
    navigator?: { userActivation?: { isActive?: boolean } };
  };
  const NativeTypeError = realm.TypeError ?? TypeError;
  const NativeDOMException =
    realm.DOMException ?? (typeof DOMException !== "undefined" ? DOMException : Error);
  const assertReceiver = (self: unknown, name: string): void => {
    if (clipboard !== undefined && self !== clipboard) {
      throw new NativeTypeError(`Failed to execute '${name}' on 'Clipboard': Illegal invocation`);
    }
  };
  const assertReadAllowed = (name: string): void => {
    if (mask === undefined || writeVersion > 0) return;
    throw new NativeDOMException(
      `Failed to execute '${name}' on 'Clipboard': Read permission denied.`,
      "NotAllowedError",
    );
  };
  const replace = (name: string, value: unknown) => {
    if (clipboard === undefined) return;
    if (mask !== undefined) {
      // On the prototype, where the browser keeps them, and looking like its own methods: an
      // own property of navigator.clipboard is something no browser has.
      const owner = Object.getPrototypeOf(clipboard) as object | null;
      const native = owner === null ? undefined : Object.getOwnPropertyDescriptor(owner, name);
      if (owner === null || typeof native?.value !== "function") return;
      try {
        Object.defineProperty(owner, name, {
          ...native,
          value: mask.method(name, value as () => unknown, native.value as () => unknown),
        });
        prototypeDescriptors.set(name, { owner, descriptor: native });
      } catch {
        // Event interception still protects native keyboard copy in constrained embeddings.
      }
      return;
    }
    const previous = Object.getOwnPropertyDescriptor(clipboard, name);
    try {
      Object.defineProperty(clipboard, name, { configurable: true, writable: true, value });
      descriptors.set(name, previous);
    } catch {
      // Event interception still protects native keyboard copy in constrained embeddings.
    }
  };
  replace("writeText", async function (this: unknown, value: string) {
    assertReceiver(this, "writeText");
    if (arguments.length < 1) {
      throw new NativeTypeError(
        "Failed to execute 'writeText' on 'Clipboard': 1 argument required, but only 0 present.",
      );
    }
    writeVersion++;
    items = [];
    remember(String(value));
  });
  replace("readText", async function (this: unknown) {
    assertReceiver(this, "readText");
    assertReadAllowed("readText");
    return text;
  });
  replace("write", async function (this: unknown, value: ClipboardItem[]) {
    assertReceiver(this, "write");
    if (arguments.length < 1) {
      throw new NativeTypeError(
        "Failed to execute 'write' on 'Clipboard': 1 argument required, but only 0 present.",
      );
    }
    const version = ++writeVersion;
    items = Array.from(value);
    text = "";
    const item = items.find((entry) => entry.types.includes("text/plain"));
    if (item) {
      const nextText = await (await item.getType("text/plain")).text();
      if (version === writeVersion) remember(nextText);
    }
  });
  replace("read", async function (this: unknown) {
    assertReceiver(this, "read");
    assertReadAllowed("read");
    if (items.length > 0) return [...items];
    return text === ""
      ? []
      : [new ClipboardItem({ "text/plain": new Blob([text], { type: "text/plain" }) })];
  });

  /** What a field holds there: the selection gives it as it looks, in capitals by its style. */
  const selectedInField = (event: CopyEventLike): string => {
    const field = (event.composedPath?.()[0] ?? {}) as Partial<HTMLInputElement>;
    // Some kinds have no range, and a password is not to be copied.
    if (typeof field.selectionStart !== "number" || field.type === "password") return "";
    return field.value!.slice(field.selectionStart, field.selectionEnd!);
  };
  const onCopy = (event: CopyEventLike): void => {
    const copied =
      event.clipboardData?.getData("text/plain") ||
      selectedInField(event) ||
      (view.getSelection()?.toString() ?? "");
    event.preventDefault?.();
    event.clipboardData?.clearData?.();
    // By key the event comes with nothing selected too: what was copied before then stays.
    if (copied === "") return;
    writeVersion++;
    items = [];
    remember(copied);
  };
  const onCut = (event: CopyEventLike): void => {
    // An editor that cuts by itself has done so, and says it by preventing the browser's cut.
    const cuts = event.defaultPrevented !== true && view.getSelection()?.type === "Range";
    onCopy(event);
    if (cuts) view.document?.execCommand("delete");
  };
  const onPaste = (event: CopyEventLike): void => {
    // Untrusted synthetic ClipboardEvents carry no OS clipboard data; let page listeners run.
    if (event.isTrusted === false) return;
    // This fallback covers remote context-menu paste. Client keyboard paste uses Input.insertText.
    event.preventDefault?.();
    event.stopImmediatePropagation?.();
    if (text) view.document?.execCommand("insertText", false, text);
  };
  options.eachDocument(() => {
    view.addEventListener("copy", onCopy, false);
    view.addEventListener("cut", onCut, false);
    view.addEventListener("paste", onPaste, true);
  });

  return () => {
    view.removeEventListener("copy", onCopy, false);
    view.removeEventListener("cut", onCut, false);
    view.removeEventListener("paste", onPaste, true);
    for (const [name, { owner, descriptor }] of prototypeDescriptors)
      Object.defineProperty(owner, name, descriptor);
    if (clipboard === undefined) return;
    for (const [name, previous] of descriptors) {
      if (previous === undefined) delete (clipboard as unknown as Record<string, unknown>)[name];
      else Object.defineProperty(clipboard, name, previous);
    }
  };
}
