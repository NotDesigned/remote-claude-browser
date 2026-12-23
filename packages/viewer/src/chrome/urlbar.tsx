/**
 * URL bar with back, forward, and reload controls.
 * (The gateway half is gateway/src/browser/nav.ts. Split at the wire: this component only sends
 * `nav` Up msgs and renders `chrome` Down msgs.)
 */
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Down, TabId, Up } from "@mirror/protocol";
import { Icon } from "../ui";

type ChromeState = Extract<Down, { t: "chrome" }>;
type NavAction = Extract<Up, { t: "nav" }>["action"];

export interface UrlBarProps {
  tab: TabId | null;
  chrome: ChromeState | null;
  fallbackUrl?: string;
  send(message: Extract<Up, { t: "nav" }>): void;
}

export function UrlBar({ tab, chrome, fallbackUrl = "", send }: UrlBarProps) {
  const pageUrl = chrome?.url ?? fallbackUrl;
  // The page's address must not replace what someone is typing, as when it redirects or finishes
  // loading meanwhile. Once sent or left (`from` is the page's address then) it stands until that
  // moves. Another tab has an address of its own, so switching takes that one.
  const [draft, setDraft] = useState<{ tab: TabId; text: string; from?: string } | null>(null);
  const stands = draft?.tab === tab && (draft.from ?? pageUrl) === pageUrl;
  if (draft && !stands) setDraft(null);
  const value = stands ? draft.text : pageUrl;
  const release = () => setDraft((typed) => typed && { from: pageUrl, ...typed });
  // An address selected whole, to be typed over, stays selected as it moves. Set by the input's
  // `value` it would not, and what is typed would be added to it.
  const field = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const input = field.current!;
    if (input.value === value) return;
    const whole =
      document.activeElement === input &&
      input.selectionStart === 0 &&
      input.selectionEnd === input.value.length;
    input.value = value;
    if (whole) input.select();
  });
  const navigate = (action: NavAction, url?: string) => {
    if (tab === null) return;
    send(url === undefined ? { t: "nav", tab, action } : { t: "nav", tab, action, url });
  };

  return (
    <nav id="urlbar" aria-label="Browser navigation">
      <button
        type="button"
        className="icon-btn"
        aria-label="Back"
        title="后退"
        disabled={tab === null || !chrome?.canBack}
        onClick={() => navigate("back")}
      >
        <Icon name="back" />
      </button>
      <button
        type="button"
        className="icon-btn"
        aria-label="Forward"
        title="前进"
        disabled={tab === null || !chrome?.canFwd}
        onClick={() => navigate("fwd")}
      >
        <Icon name="forward" />
      </button>
      <button
        type="button"
        className="icon-btn"
        aria-label="Reload"
        title="刷新页面"
        disabled={tab === null}
        onClick={() => navigate("reload")}
      >
        <Icon name="reload" />
      </button>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const url = normalizeNavigationUrl(value);
          if (url === null) return;
          release();
          navigate("go", url);
        }}
      >
        <span className="address-icon" aria-hidden="true">
          <Icon name="globe" />
        </span>
        {chrome?.loading && <span className="spinner" aria-hidden="true" />}
        <input
          ref={field}
          aria-label="Address"
          type="text"
          placeholder="输入网址，按 Enter 打开"
          disabled={tab === null}
          autoCapitalize="off"
          autoCorrect="off"
          spellcheck={false}
          onInput={(event) => {
            if (tab !== null) setDraft({ tab, text: event.currentTarget.value });
          }}
          onBlur={release}
        />
      </form>
    </nav>
  );
}

export function normalizeNavigationUrl(input: string): string | null {
  const value = input.trim();
  if (value === "") return null;
  return /^[a-z][a-z\d+.-]*:/i.test(value) ? value : `https://${value}`;
}
