/**
 * What of the agent runs in the gateway's isolated world (gateway browser/bridge.ts): media peers
 * belong there, never in the visited page's JS realm, and its listeners need each document too.
 */
import { captureRtcConstructors, installCanvasRtcRecord } from "./canvas-rtc";

export { followDocument } from "./each-document";

export function createIsolatedRtc(options: {
  nodeFor(id: number): Node | null;
  signalBinding(): ((payload: string) => void) | undefined;
}) {
  const media = installCanvasRtcRecord({
    constructors: captureRtcConstructors(globalThis),
    signalBinding: options.signalBinding,
    exposeReceiver: false,
  });
  // The only MAIN-world round trip resolves an rrweb id to a DOM node. SDP/ICE and peer objects
  // remain in this world, whose native prototypes the site's scripts cannot replace.
  (
    media.plugin as unknown as {
      getMirror(mirror: { nodeMirror: { getNode(id: number): Node | null } }): void;
    }
  ).getMirror({ nodeMirror: { getNode: options.nodeFor } });
  return {
    receive: media.receiveSignal,
    videoBlocked: media.notifyVideoBlocked,
  };
}
