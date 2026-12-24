/** Agent-side detection of EME-protected video. Media tracks still use the canvas RTC adapter. */
import type { EachDocument } from "./each-document";

interface NodeMirror {
  getId(node: Node): number;
}

export interface VideoDrmMonitorOptions {
  eachDocument: EachDocument;
  onBlocked(id?: number): void;
}

export interface VideoDrmMonitor {
  /** Pass this beside the RTC record plugin so encrypted events can be associated with rrweb ids. */
  plugin: {
    name: string;
    options: Record<string, never>;
    getMirror(mirrors: { nodeMirror: NodeMirror }): void;
  };
}

function isVideoElement(value: EventTarget | null): value is HTMLVideoElement {
  const node = value as Node | null;
  return node?.nodeType === 1 && node.nodeName.toLowerCase() === "video";
}

export function installVideoDrmMonitor(options: VideoDrmMonitorOptions): VideoDrmMonitor {
  let mirror: NodeMirror | null = null;

  const encrypted = (event: Event) => {
    const target = isVideoElement(event.target) ? event.target : null;
    const id = target === null ? -1 : (mirror?.getId(target) ?? -1);
    options.onBlocked(id >= 0 ? id : undefined);
  };
  options.eachDocument((document) => document.addEventListener("encrypted", encrypted, true));

  // Observing encrypted media is sufficient. Keep the native EME method untouched: wrappers
  // alter API identity on every page, including pages that only probe ClearKey support.

  return {
    plugin: {
      name: "@mirror/video-drm",
      options: {},
      getMirror(mirrors) {
        mirror = mirrors.nodeMirror;
      },
    },
  };
}
