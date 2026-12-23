/** The chip that offers text the page may not have got: 「重发」, 「放回」 or away with it. */
export interface UndeliveredChip {
  readonly element: HTMLElement;
  /** `maybe`: it may have arrived. A password's text is counted, never shown. */
  offer(text: string, maybe: boolean, password: boolean): void;
  /**
   * Another field is typed into now: a password's text goes, or 「放回」 would type it there.
   */
  fieldLeft(): void;
}

/** How much of the text the chip shows. */
const SHOWN = 60;

export function createUndeliveredChip(
  doc: Document,
  actions: { resend?(text: string): void; putBack?(text: string): void },
): UndeliveredChip {
  const element = doc.createElement("div");
  Object.assign(element.style, {
    position: "fixed",
    left: "50%",
    bottom: "16px",
    transform: "translateX(-50%)",
    maxWidth: "min(90vw, 420px)",
    padding: "6px 10px",
    borderRadius: "8px",
    background: "#7a2e0e",
    color: "#fff",
    font: "13px/1.4 system-ui, sans-serif",
    pointerEvents: "auto",
    display: "none",
  });
  element.className = "proxy-undelivered";
  let password = false;

  const clear = () => {
    element.style.display = "none";
    element.replaceChildren();
  };
  const button = (name: string, action?: () => void) => {
    const made = doc.createElement("button");
    made.type = "button";
    made.textContent = name;
    Object.assign(made.style, { marginLeft: "8px", font: "inherit" });
    made.addEventListener("mousedown", (event) => event.preventDefault());
    made.addEventListener("click", () => {
      clear();
      action?.();
    });
    return made;
  };

  return {
    element,
    offer(text, maybe, isPassword) {
      password = isPassword;
      const label = doc.createElement("span");
      label.textContent = isPassword
        ? `未送达 ${[...text].length} 个字符`
        : `${maybe ? "可能未送达" : "未送达"}：${text.length > SHOWN ? text.slice(0, SHOWN) + "…" : text}`;
      element.replaceChildren(
        label,
        ...(isPassword ? [] : [button("重发", () => actions.resend?.(text))]),
        button("放回", () => actions.putBack?.(text)),
        button("×"),
      );
      element.style.display = "block";
    },
    fieldLeft() {
      if (password) clear();
    },
  };
}
