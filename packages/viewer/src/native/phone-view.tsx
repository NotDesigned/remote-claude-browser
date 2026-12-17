/**
 * When the phone view takes over the mirror: on a phone, in page mode, on a claude.ai page it can
 * read, once the person turned it on (remembered on this device). Until then a button offers it.
 */
import { useEffect, useState, type MutableRef } from "preact/hooks";
import type { NativeBridge } from "./bridge";
import { claudePageKind } from "./claude-page";
import { NativeView } from "./native-view";

const PHONE = "(pointer: coarse) and (max-width: 760px)";
const STORAGE_KEY = "mirror-phone-view";

function remembered(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === "on";
  } catch {
    return false;
  }
}

function remember(on: boolean): void {
  try {
    if (on) localStorage.setItem(STORAGE_KEY, "on");
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Private browsing: the choice lasts this page only.
  }
}

function usePhone(): boolean {
  const [phone, setPhone] = useState(() => matchMedia(PHONE).matches);
  useEffect(() => {
    const query = matchMedia(PHONE);
    const changed = () => setPhone(query.matches);
    query.addEventListener("change", changed);
    return () => query.removeEventListener("change", changed);
  }, []);
  return phone;
}

export interface PhoneViewProps {
  bridge: NativeBridge | null;
  url: string | undefined;
  title: string;
  /** The picture is shown instead of the page. */
  pixelMode: boolean;
  hostRef: MutableRef<HTMLElement | null>;
}

export function PhoneView({ bridge, url, title, pixelMode, hostRef }: PhoneViewProps) {
  const phone = usePhone();
  const [on, setOn] = useState(remembered);
  const kind = claudePageKind(url);
  if (!phone || pixelMode || bridge === null || kind === null) return null;
  if (!on) {
    const top = hostRef.current?.getBoundingClientRect().top ?? 0;
    return (
      <button
        type="button"
        class="nv-return"
        style={{ top: `${top + 8}px` }}
        onClick={() => {
          remember(true);
          setOn(true);
        }}
      >
        手机视图
      </button>
    );
  }
  return (
    <NativeView
      // A new page or session starts the list over.
      key={url}
      bridge={bridge}
      kind={kind}
      title={title}
      hostRef={hostRef}
      onLeave={() => {
        remember(false);
        setOn(false);
      }}
    />
  );
}
