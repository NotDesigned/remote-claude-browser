/** The parts the surfaces share. Their looks, and those of plain buttons and fields: styles/ui.css. */
import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { writeLocalClipboard } from "./chrome/clipboard";
import { dismissOnOutsideOrEscape } from "./outside-press";
import type { Polling } from "./polling";

/** Something could not be read: what went wrong, and another try. */
export function LoadError(props: { error: string; onRetry(): void }) {
  return (
    <p class="message" data-tone="bad" role="alert">
      <span>{props.error}</span>
      <button type="button" class="btn" onClick={props.onRetry}>
        重试
      </button>
    </p>
  );
}

/** What the last actions did, in sight while the panel scrolls under it; a failure shows once. */
export function Notices({
  errors,
  polled,
  notice,
}: {
  errors: readonly (string | null | undefined)[];
  /** What the panel keeps reading. */
  polled?: Pick<Polling<unknown>, "error" | "refresh">;
  notice?: string | null;
}) {
  const shown = [...new Set(errors.filter((error) => !!error))];
  if (shown.length === 0 && !polled?.error && !notice) return null;
  return (
    <div class="notices">
      {polled?.error && <LoadError error={polled.error} onRetry={() => void polled.refresh()} />}
      {shown.map((error) => (
        <p key={error} class="message" data-tone="bad" role="alert">
          {error}
        </p>
      ))}
      {notice && (
        <p class="message" data-tone="ok" role="status">
          {notice}
        </p>
      )}
    </div>
  );
}

/** In place of what is still being read. */
export function Loading({ children }: { children: ComponentChildren }) {
  return (
    <p class="empty" role="status">
      <span class="spinner" aria-hidden="true" />
      {children}
    </p>
  );
}

/** A command to run in a terminal, whole, and the button that copies it. */
export function Command({ children }: { children: string }) {
  const [copied, setCopied] = useState(false);
  const label = copied ? "已复制" : "复制命令";
  return (
    <div class="command-line">
      <code class="command">{children}</code>
      <button
        type="button"
        class="icon-btn"
        aria-label={label}
        title={label}
        onClick={() =>
          void writeLocalClipboard(children).then(
            () => setCopied(true),
            () => undefined,
          )
        }
      >
        <Icon name={copied ? "check" : "copy"} />
      </button>
    </div>
  );
}

/**
 * A form that a press opened, in its place among other things. The first field is what comes next;
 * a form that is simply there (no `onCancel`) leaves the focus alone.
 */
export function FormCard(props: {
  title: string;
  onSubmit(): void;
  onCancel?(): void;
  children: ComponentChildren;
}) {
  const root = useRef<HTMLFormElement>(null);
  useLayoutEffect(() => {
    if (!props.onCancel) return;
    root.current!.querySelector<HTMLElement>("input")?.focus({ preventScroll: true });
    root.current!.scrollIntoView({ block: "nearest" });
  }, []);
  return (
    <form
      class="card stack"
      ref={root}
      onSubmit={(event) => {
        event.preventDefault();
        props.onSubmit();
      }}
      onKeyDown={(event) => {
        // In a panel, Escape is the panel's.
        if (event.key === "Escape") props.onCancel?.();
      }}
    >
      <h3>{props.title}</h3>
      {props.children}
    </form>
  );
}

/** The end of a form: what went wrong, and what can be done. */
export function FormEnd(props: {
  error?: string | null;
  submit: string;
  busy: boolean;
  disabled?: boolean;
  onCancel?(): void;
  children?: ComponentChildren;
}) {
  return (
    <>
      {props.error && (
        <p class="message" data-tone="bad" role="alert">
          {props.error}
        </p>
      )}
      <div class="actions">
        <button type="submit" class="btn primary" disabled={props.busy || props.disabled}>
          {props.submit}
        </button>
        {props.onCancel && (
          <button type="button" class="btn quiet" disabled={props.busy} onClick={props.onCancel}>
            取消
          </button>
        )}
        {props.children}
      </div>
    </>
  );
}

export interface MenuItem {
  text: string;
  /** The accessible name, where the text does not say what it is done to. */
  label?: string;
  danger?: boolean;
  disabled?: boolean;
  onPick(): void;
}

/** A ⋯ button, and what can be done behind it: an item closes the menu, then does it. */
export function MoreMenu(props: {
  /** The accessible names of the button and of the menu. */
  label: string;
  menuLabel: string;
  disabled?: boolean;
  items: (MenuItem | false | undefined)[];
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const close = () => {
    setOpen(false);
    toggle.current!.focus();
  };
  useLayoutEffect(() => {
    if (!open) return;
    root.current!.querySelector<HTMLElement>(".item:not([disabled])")?.focus();
    return dismissOnOutsideOrEscape(
      (target) => target instanceof Node && !!root.current?.contains(target),
      () => setOpen(false),
      close,
    );
  }, [open]);
  return (
    <div class="more-menu" ref={root}>
      <button
        type="button"
        class="icon-btn"
        ref={toggle}
        aria-label={props.label}
        aria-expanded={open}
        disabled={props.disabled}
        onClick={() => setOpen(!open)}
      >
        <Icon name="more" />
      </button>
      {open && (
        <div
          class="sheet-layer"
          onClick={(event) => {
            if (event.target === event.currentTarget) setOpen(false);
          }}
        >
          <div class="floating popover" role="group" aria-label={props.menuLabel}>
            {props.items.map(
              (item) =>
                item && (
                  <button
                    key={item.text}
                    type="button"
                    class={item.danger ? "item danger" : "item"}
                    aria-label={item.label}
                    disabled={item.disabled}
                    onClick={() => {
                      close();
                      item.onPick();
                    }}
                  >
                    {item.text}
                  </button>
                ),
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** One entry of a `.list`: its name and a mark beside it, what to know, and what can be done. */
export function Row(props: {
  title: ComponentChildren;
  mark?: ComponentChildren;
  children?: ComponentChildren;
  actions?: ComponentChildren;
}) {
  return (
    <li>
      <div class="row">
        <p class="row-title">
          <strong>{props.title}</strong>
          {props.mark}
        </p>
        {props.children}
      </div>
      {props.actions && <div class="actions">{props.actions}</div>}
    </li>
  );
}

export interface SegmentedProps<T extends string> {
  label: string;
  /** Null when no choice applies. */
  value: T | null;
  options: readonly (readonly [T, ComponentChildren])[];
  onChange(value: T): void;
  disabled?: boolean;
  /** An attribute that carries each button's value. */
  dataAttr?: string;
}

/** One of a few choices, the current one pressed. */
export function Segmented<T extends string>(props: SegmentedProps<T>) {
  return (
    <div class="segmented" role="group" aria-label={props.label}>
      {props.options.map(([value, label]) => (
        <button
          key={value}
          type="button"
          {...(props.dataAttr ? { [props.dataAttr]: value } : {})}
          aria-pressed={props.value === value}
          disabled={props.disabled}
          onClick={() => props.onChange(value)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/** One setting in a ⋯ menu: its name, the choices, and what to know about them. */
export function MenuChoices<T extends string>({
  heading,
  children,
  ...choices
}: SegmentedProps<T> & {
  /** Shown instead of the group's accessible name where it says more. */
  heading?: string;
  children?: ComponentChildren;
}) {
  return (
    <div class="menu-section">
      <span>{heading ?? choices.label}</span>
      <Segmented {...choices} />
      {children}
    </div>
  );
}

const ICONS = {
  close: "m7 7 10 10M17 7 7 17",
  plus: "M12 5v14M5 12h14",
  back: "m14 6-6 6 6 6",
  forward: "m10 6 6 6-6 6",
  down: "m6 9 6 6 6-6",
  reload: "M20 10a8 8 0 1 0-2 8M20 4v6h-6",
  globe: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM3 12h18M12 3c4 4 4 14 0 18-4-4-4-14 0-18Z",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  copy: "M9 9h11v11H9ZM5 15H4V4h11v1",
  check: "m5 13 4 4L19 7",
} as const;

/** A line drawing in the text's colour, hidden from screen readers: its button carries the name. */
export function Icon({ name }: { name: keyof typeof ICONS }) {
  return (
    <svg class="icon" data-icon={name} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d={ICONS[name]} />
    </svg>
  );
}
