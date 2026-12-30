// Somebody reads a long conversation on its picture (fixtures/chat-sim, a coding one, in Chinese): up over what
// they have not seen yet, back down over what they have just read, up and down in turn. In every frame of the
// screen the text goes on without a hole. What the last picture does not show is there from the page under it
// (px-under.ts), though its code is drawn with another font here, as on most people's computers.
//
// The picture is read off a display, as in production, or is Chromium's screencast, which a browser without one
// has: that comes at the page's own size, and the encoder makes odd ones even.
//
//   pnpm run test:picture-read [--path grab|cast] [--device phone|computer] [--lang zh|en] [--wrapped]
import { parseArgs } from "node:util";
import { devices, type CDPSession } from "playwright";
import { ownDisplay } from "../packages/gateway/src/browser/own-display.test-util";
import { ScratchDirectory } from "../packages/gateway/src/browser/scratch-directory.test-util";
import { startChatSim } from "./lib/chat-sim.mts";
import { startE2EGateway } from "./lib/e2e-gateway.mts";
import { needsEncoder } from "./lib/encoder.mts";
import { openViewer } from "./lib/viewer-page.mts";
import { delay, watchdog } from "./lib/wait.mts";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Run through scripts/limited-run.sh");
needsEncoder();
const { values: args } = parseArgs({
  options: {
    path: { type: "string", default: "cast" },
    device: { type: "string" },
    lang: { type: "string", default: "zh" },
    wrapped: { type: "boolean", default: false },
  },
});
const isGrabbed = args.path === "grab";
const display = isGrabbed ? await ownDisplay() : undefined;
const timer = watchdog(240_000);
const LINK = { rttMs: 130, jitterMs: 6, stallRate: 0, lossRate: 0 };
/** Between two lines of the page there is never so much. */
const HOLE_PX = 100;
/** A hole for one frame is hardly seen. */
const MOST_MS = 40;
const FRAME_MS = 16;
/** Fewer show nothing: a machine as slow as production's draws about ten in a second of these scenes. */
const LEAST_FRAMES = 20;
const { defaultBrowserType: _, ...PHONE } = devices["Pixel 7"]!;
const DEVICES = {
  phone: PHONE,
  computer: { viewport: { width: 1180, height: 900 }, deviceScaleFactor: 2 },
};

const sim = await startChatSim();
const gateway = await startE2EGateway({
  scratch: await ScratchDirectory.make("picture-read"),
  password: "picture-read-only",
  env: {
    MIRROR_START_URL: sim.address("/code/read", {
      ...(args.lang === "zh" && { lang: "zh" }),
      ...(args.wrapped && { wrapped: 1 }),
    }),
    CHROME_HEADFUL: isGrabbed ? "1" : "0",
    ...(isGrabbed ? {} : { MIRROR_SCREEN_GRAB: "0" }),
  },
});
await gateway.ready(60_000);

/** How far each step of a stroke on a trackpad goes: faster and faster, then its own momentum. */
const stroke = (way: number, peak: number, slowing = 14) =>
  Array.from({ length: 10 + Math.round(slowing * Math.log(2 * peak)) }, (_, at) =>
    Math.round(way * peak * (at < 10 ? (at + 1) / 10 : Math.exp((10 - at) / slowing))),
  );

async function read(device: keyof typeof DEVICES): Promise<string[]> {
  const viewer = await openViewer({
    gateway,
    owner: `read-${device}`,
    link: LINK,
    context: DEVICES[device],
    picture: true,
  });
  const { page } = viewer;
  const wrong: string[] = [];
  try {
    await viewer.shows("coding");
    const canvas = page.locator("canvas.px-canvas").first();
    await canvas.waitFor();
    await viewer.mirror.locator("html").evaluate((root) => {
      root.append(
        Object.assign(document.createElement("style"), {
          textContent: "pre,code{font-family:serif!important}",
        }),
      );
    });
    await delay(3_000);
    const [tab] = await viewer.tabs();
    const shown = (await canvas.boundingBox())!;
    /** Where the text goes by: under the question that stays at the top, over the composer. */
    const [left, top, right, bottom] = (await viewer.remote(
      tab!,
      `(() => {
        const [asked, dock] = [".asked", ".dock"].map((it) => document.querySelector(it).getBoundingClientRect());
        return [asked.left, 48 + 100, asked.right, dock.top - 60].map((at) => at * ${shown.width} / innerWidth);
      })()`,
    )) as [number, number, number, number];
    const place = { x: shown.x + left, y: shown.y + top, w: right - left, h: bottom - top };
    const cdp: CDPSession = await page.context().newCDPSession(page);
    const reader = await page.context().newPage();
    await page.bringToFront();
    const hand = { x: shown.x + shown.width / 2, y: shown.y + shown.height / 2 };
    const wheel = async (steps: number[]) => {
      const begin = performance.now();
      for (const [at, step] of steps.entries()) {
        await delay(Math.max(0, begin + at * FRAME_MS - performance.now()));
        if (step !== 0) void page.mouse.wheel(0, step);
      }
    };
    const flick = async (way: number) => {
      const touch = (type: "touchStart" | "touchMove" | "touchEnd", y?: number) =>
        cdp.send("Input.dispatchTouchEvent", {
          type,
          touchPoints: y === undefined ? [] : [{ x: hand.x, y }],
        });
      await touch("touchStart", hand.y);
      for (let step = 1; step <= 12; step++) {
        await delay(FRAME_MS);
        void touch("touchMove", hand.y - way * 18 * step);
      }
      await touch("touchEnd");
    };
    const goes = async (way: number, peak: number) => {
      await (device === "phone" ? flick(way) : wheel(stroke(way, peak)));
      await delay(device === "phone" ? 1_100 : 500);
    };
    const scenes: Record<string, () => Promise<void>> = {
      "up over what is new": async () => {
        for (let round = 0; round < 4; round++) await goes(-1, 60);
      },
      "down over what was read": async () => {
        for (let round = 0; round < 3; round++) await goes(1, 45);
      },
      "up and down in turn": async () => {
        for (let round = 0; round < 3; round++) {
          await goes(-1, 30);
          await goes(1, 30);
        }
      },
    };
    if (device === "computer") await page.mouse.move(hand.x, hand.y);
    for (const [name, act] of Object.entries(scenes)) {
      const frames: { at: number; data: string }[] = [];
      const take = ({
        data,
        metadata,
        sessionId,
      }: {
        data: string;
        metadata: { timestamp?: number };
        sessionId: number;
      }) => {
        frames.push({ at: (metadata.timestamp ?? 0) * 1_000, data });
        void cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => undefined);
      };
      cdp.on("Page.screencastFrame", take);
      await cdp.send("Page.startScreencast", { format: "jpeg", quality: 70 });
      await act();
      await delay(300);
      await cdp.send("Page.stopScreencast");
      cdp.off("Page.screencastFrame", take);
      /** The highest hole in the text of each frame. */
      const holes: number[] = [];
      for (const { data } of frames)
        holes.push(
          await reader.evaluate(
            async ({ data, place, width }) => {
              const picture = new Image();
              picture.src = `data:image/jpeg;base64,${data}`;
              await picture.decode();
              const scale = picture.naturalWidth / width;
              const [w, h] = [Math.round(place.w), Math.round(place.h)];
              const pad = document.createElement("canvas");
              [pad.width, pad.height] = [w, h];
              const ink = pad.getContext("2d", { willReadFrequently: true })!;
              const from = [
                place.x * scale,
                place.y * scale,
                place.w * scale,
                place.h * scale,
              ] as const;
              ink.drawImage(picture, ...from, 0, 0, w, h);
              const pixels = ink.getImageData(0, 0, w, h).data;
              let [hole, most] = [0, 0];
              for (let row = 0; row < h; row++) {
                let [light, dark] = [0, 255];
                for (let at = row * w * 4; at < (row + 1) * w * 4; at += 4) {
                  light = Math.max(light, pixels[at + 1]!);
                  dark = Math.min(dark, pixels[at + 1]!);
                }
                hole = light - dark < 60 ? hole + 1 : 0;
                most = Math.max(most, hole);
              }
              return most;
            },
            { data, place, width: page.viewportSize()!.width },
          ),
        );
      const lasting = frames.reduce(
        (sum, { at }, index) =>
          sum +
          (holes[index]! > HOLE_PX
            ? Math.min(100, (frames[index + 1]?.at ?? at + FRAME_MS) - at)
            : 0),
        0,
      );
      const told = `${args.path}${args.wrapped ? ", wrapped" : ""}, ${device}, ${name}: ${Math.round(lasting)} ms with a hole in the text, the highest ${Math.max(...holes)} px, in ${frames.length} frames`;
      const isRight = lasting <= MOST_MS && frames.length > LEAST_FRAMES;
      console.log(`${isRight ? "ok  " : "WRONG"} ${told}`);
      if (!isRight) wrong.push(told);
    }
  } finally {
    await viewer.close();
  }
  return wrong;
}

try {
  const wrong: string[] = [];
  for (const device of ["computer", "phone"] as const)
    if ((args.device ?? device) === device) wrong.push(...(await read(device)));
  process.exitCode = wrong.length > 0 ? 1 : 0;
} finally {
  clearTimeout(timer);
  await gateway.stop();
  sim.close();
  display?.close();
}
process.exit();
