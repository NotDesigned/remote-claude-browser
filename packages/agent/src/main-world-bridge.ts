/**
 * The agent's side of the private bridge between the page's main world and the gateway's isolated
 * world (gateway browser/bridge.ts), carried by DOM events on the document under the session's own
 * names. Outbound: `lane` newline `payload` on the outbound event, once the isolated side has sent
 * the ready event. Inbound: a JSON `{method, args}` envelope on the inbound event; a node request is
 * answered with the node-response event, whose submitter is the node. The other world reads it there
 * whichever frame of the page or shadow root it is in; an event on the node itself would not leave it.
 *
 * The browser's own functions are taken when the bridge is made, at agent start, before any page
 * script can replace them.
 */
import type { AgentBridgeConfig } from "./config";
import type { EachDocument } from "./each-document";
import type { BindingFn, RuntimeBindingHandle } from "./emit";

export interface MainWorldBridge {
  emitBinding: RuntimeBindingHandle;
  notifyVideoBlocked(id?: number): void;
  install(handlers: {
    command(value: unknown): void;
    node(nodeId: number): Node | null;
    voice(value: unknown): void;
    notify(value: unknown): void;
  }): void;
}

export function createMainWorldBridge(
  config: AgentBridgeConfig,
  eachDocument: EachDocument,
): MainWorldBridge {
  const nativeAddEventListener = EventTarget.prototype.addEventListener;
  const nativeDispatchEvent = EventTarget.prototype.dispatchEvent;
  const NativeCustomEvent = CustomEvent;
  const NativeSubmitEvent = SubmitEvent;
  const nativeCustomEventDetail = Object.getOwnPropertyDescriptor(
    CustomEvent.prototype,
    "detail",
  )?.get;
  const apply = Reflect.apply;
  const isArray = Array.isArray;
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  let ready = false;
  const readyListeners: (() => void)[] = [];

  // The isolated side repeats this until the first message arrives. Listeners run once the binding
  // is there, each time; an index loop, as an iterator's methods are the page's to replace.
  const onReady = () => {
    ready = true;
    for (let index = 0; index < readyListeners.length; index++) readyListeners[index]!();
  };
  eachDocument((document) => {
    // Until the isolated side listens on this document too. Who waited in the last one does no more.
    ready = false;
    readyListeners.length = 0;
    apply(nativeAddEventListener, document, [config.readyEventName, onReady]);
  });

  // `lane` newline `payload`, read by the isolated bridge (gateway browser/bridge.ts). A payload is
  // already a JSON chunk of up to 256K characters: wrapping it in another JSON envelope cost a
  // stringify and a parse of all of it, with every quote escaped, for each chunk. The event's init
  // has no prototype: the browser looks up the members it lacks (bubbles, cancelable, composed),
  // and on a plain object that reached getters the page may put on Object.prototype, with the
  // message as their `this`.
  const eventBinding =
    (lane: "agent" | "rtc-blocked"): BindingFn =>
    (payload) => {
      const init = { __proto__: null, detail: `${lane}\n${payload}` } as CustomEventInit<string>;
      apply(nativeDispatchEvent, document, [new NativeCustomEvent(config.outboundEventName, init)]);
    };
  const emit = eventBinding("agent");
  const blocked = eventBinding("rtc-blocked");
  const bindingHandle = (binding: BindingFn): RuntimeBindingHandle => ({
    get: () => (ready ? binding : undefined),
    onReady: (listener) => {
      readyListeners[readyListeners.length] = listener;
    },
  });

  return {
    emitBinding: bindingHandle(emit),
    notifyVideoBlocked: (id) => blocked(stringify({ id })),
    install(handlers) {
      const onInbound = (event: Event): void => {
        const detail =
          nativeCustomEventDetail !== undefined
            ? apply(nativeCustomEventDetail, event, [])
            : (event as CustomEvent<unknown>).detail;
        if (typeof detail !== "string") return;
        let envelope: unknown;
        try {
          envelope = parse(detail);
        } catch {
          return;
        }
        if (typeof envelope !== "object" || envelope === null) return;
        const method = (envelope as { method?: unknown }).method;
        const args = (envelope as { args?: unknown }).args;
        if (!isArray(args)) return;
        switch (method) {
          case "command":
            handlers.command(args[0]);
            return;
          case "voice":
            handlers.voice(args[0]);
            return;
          case "notify":
            handlers.notify(args[0]);
            return;
          case "node": {
            if (typeof args[0] !== "number") return;
            const init = { __proto__: null, submitter: handlers.node(args[0]) } as SubmitEventInit;
            let answer;
            try {
              answer = new NativeSubmitEvent(config.nodeResponseEventName, init);
            } catch {
              // No HTML element. Only frames, canvases and videos are asked for.
              return;
            }
            apply(nativeDispatchEvent, document, [answer]);
            return;
          }
        }
      };
      eachDocument((document) => {
        apply(nativeAddEventListener, document, [config.inboundEventName, onInbound]);
      });
    },
  };
}
