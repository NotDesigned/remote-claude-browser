/** What the agent records of a page, shown next to it by the parts the viewer shows it with. */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { decodeChunks } from "./harness.mjs";

const viewer = resolve(dirname(fileURLToPath(import.meta.url)), "../../viewer");

/** To run in each document before the agent: only the top one's messages are the page's. */
export const collectChunks = () => {
  window.__mirror_chunks = [];
  if (window === window.top)
    window.__mirror_emit = (payload) => window.__mirror_chunks.push(payload);
};

/** The replay is `window.replayer` of `mirror`; `follow` gives it what the page has said since. */
export async function openReplay(browser, page) {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import { Replayer } from "@rrweb/replay";
        import { attachDefaultActionContainment } from "./src/input/default-actions";
        import { popoverReplay } from "./src/popovers";
        window.replay = (events) => {
          if (window.replayer) return events.forEach((event) => window.replayer.addEvent(event));
          const replayer = new Replayer(events, {
            root: document.body,
            liveMode: true,
            useVirtualDom: false,
            UNSAFE_replayCanvas: true,
            plugins: [popoverReplay()],
          });
          replayer.play(events.at(-1).timestamp - events[0].timestamp + 1);
          replayer.pause();
          replayer.startLive(events.at(-1).timestamp);
          replayer.enableInteract();
          attachDefaultActionContainment({ doc: replayer.iframe.contentDocument });
          window.replayer = replayer;
        };`,
      resolveDir: viewer,
    },
    bundle: true,
    format: "iife",
    write: false,
    logLevel: "error",
  });
  const mirror = await browser.newPage();
  await mirror.setContent("<!doctype html><body></body>");
  await mirror.addScriptTag({ content: outputFiles[0].text });
  const follow = async () => {
    await new Promise((done) => setTimeout(done, 100));
    const chunks = await page.evaluate(() => window.__mirror_chunks.splice(0));
    const events = decodeChunks(chunks).flatMap(({ kind, e }) => (kind === "rrweb" ? [e] : []));
    if (events.length > 0) await mirror.evaluate((events) => window.replay(events), events);
    await new Promise((done) => setTimeout(done, 50));
    return events;
  };
  await follow();
  return { mirror, follow };
}
