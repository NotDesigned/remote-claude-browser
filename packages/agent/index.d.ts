/**
 * Hand-written public surface of @mirror/agent (checked in so dependents typecheck without a
 * prior build; `pnpm -F @mirror/agent build` generates dist/index.js to match).
 */

export interface CanvasSnapshotConfig {
  /**
   * Unhardened only: let rrweb record every canvas with its Worker (MIRROR_CANVAS_SNAPSHOTS). It can
   * start one only in a document that was already loaded when the agent arrived; elsewhere, and
   * when hardened, the site sampler runs instead. Defaults to true; independent of RTC/pixel mode.
   */
  enabled?: boolean;
  /** rrweb's own canvas recording rate (unhardened), bounded in-page to 4–15 FPS. */
  fps?: number;
  /** WebP quality from 0.1 through 1, for both rrweb's recording and the site sampler. */
  quality?: number;
  /** Sites whose canvases the sampler reads, at a fixed 4 FPS. Defaults to the challenges. */
  sites?: string[];
}

/** Session-facing controls for the injected recorder. */
export interface AgentConfig {
  canvas?: CanvasSnapshotConfig;
  /** Private gateway transport names. Production generates fresh names for each target session. */
  bridge?: {
    bindingName?: string;
    rtcBindingName?: string;
    bridgeKey?: string;
    outboundEventName?: string;
    inboundEventName?: string;
    nodeResponseEventName?: string;
    readyEventName?: string;
    /** Hardening: frames of one browser message each other under this name (8-32 of [0-9a-z]). */
    stitchKey?: string;
  };
  /**
   * Defaults to true: replaced built-ins look native, no hidden frame, no fixed message names, no
   * synthetic wheel. False restores the earlier agent exactly (MIRROR_AGENT_HARDENING=0).
   */
  hardening?: boolean;
}

export declare const DEFAULT_AGENT_CONFIG: Readonly<{
  canvas: Readonly<{ enabled: true; fps: 8; quality: 0.7 }>;
  bridge: Readonly<{
    bindingName: "__mirror_emit";
    rtcBindingName: "__mirror_rtc_emit";
    bridgeKey: "__mirror_bridge";
    outboundEventName: "__mirror_outbound";
    inboundEventName: "__mirror_inbound";
    nodeResponseEventName: "__mirror_node_response";
    readyEventName: "__mirror_ready";
    stitchKey: "";
  }>;
  hardening: true;
}>;

/** Build an injectable agent string with configuration embedded for one browser session. */
export declare function createAgentBundle(config?: AgentConfig): string;

/** The complete in-page agent with default config, ready for Page.addScriptToEvaluateOnNewDocument. */
export declare const AGENT_BUNDLE: string;

/** Gateway-only bundle, evaluated exclusively inside its private isolated world. */
export declare const ISOLATED_RTC_BUNDLE: string;

/**
 * Gateway-only: what of the page scrolls (src/scroll-areas.ts), for its private isolated world; with
 * `true`, only what has come over it since. It gives the `answer` and the `ms` of the page's time that
 * it took.
 */
export declare const SCROLL_AREAS_FUNCTION: string;

/** Gateway-only: where its text fields are (src/text-fields.ts), there too. */
export declare const TEXT_FIELDS_FUNCTION: string;
