// What the page here is told of the device's colours, in each engine that people use: a page in a frame goes
// by the scheme of its frame, and what a frame without one means, each engine says for itself. The real style
// sheets of the workbench, in either of its themes, on a dark and on a light device.
//
//   pnpm run test:frame-colours [chrome] [webkit] [firefox]     (webkit and firefox: playwright install)
import { readFile } from "node:fs/promises";
import { firefox, webkit, type Browser } from "playwright";
import { launchOnDevice } from "./lib/chrome.mjs";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Run through scripts/limited-run.sh");
type Scheme = "dark" | "light";
const ENGINES: Record<string, (device: Scheme) => Promise<Browser>> = {
  chrome: launchOnDevice,
  // It has no switch for the device itself; what the context says is the device's to it, frames and all.
  webkit: () => webkit.launch(),
  firefox: (device) =>
    firefox.launch({
      firefoxUserPrefs: { "ui.systemUsesDarkTheme": device === "dark" ? 1 : 0 },
    }),
};
const styles = await Promise.all(
  ["tokens", "mirror"].map((name) => readFile(`packages/viewer/src/styles/${name}.css`, "utf8")),
);
const FOLLOWS =
  "<style>:root{color-scheme:light}@media (prefers-color-scheme: dark){:root{color-scheme:dark}}</style>";
const workbench = (theme: Scheme) => `<!doctype html><html data-theme="${theme}">
  <style>${styles.join("\n")}</style>
  <div class="mirror-replayer"><div class="replayer-wrapper"><iframe id="follows" srcdoc="${FOLLOWS}<p>x"></iframe></div></div>
  <div class="mirror-replayer"><div class="replayer-wrapper"><iframe id="plain" srcdoc="<p>x"></iframe></div></div>`;

let wrong = 0;
const wanted = process.argv.slice(2);
for (const [engine, launch] of Object.entries(ENGINES)) {
  if (wanted.length > 0 ? !wanted.includes(engine) : engine !== "chrome") continue;
  for (const device of ["dark", "light"] as const) {
    const browser = await launch(device);
    try {
      const context = await browser.newContext({
        colorScheme: engine === "webkit" ? device : null,
      });
      const page = await context.newPage();
      for (const theme of ["dark", "light"] as const) {
        await page.setContent(workbench(theme));
        const told = await page
          .frameLocator("#follows")
          .locator("html")
          .evaluate(() => (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"));
        /** What lies under a page that names no ground of its own. */
        const groundOf = async (frame: string) => {
          const picture = (await page.locator(frame).screenshot()).toString("base64");
          return page.evaluate(async (data) => {
            const image = Object.assign(new Image(), { src: `data:image/png;base64,${data}` });
            await image.decode();
            const canvas = document.createElement("canvas");
            [canvas.width, canvas.height] = [image.width, image.height];
            const ink = canvas.getContext("2d")!;
            ink.drawImage(image, 0, 0);
            return [...ink.getImageData(image.width / 2, image.height - 20, 1, 1).data]
              .slice(0, 3)
              .join();
          }, picture);
        };
        const [paper, ground] = [await groundOf("#plain"), await groundOf("#follows")];
        // Its text is light on a dark device: so is its ground to be dark.
        const isDark = ground.split(",").every((shade) => Number(shade) < 128);
        const isRight =
          told === device && paper === "255,255,255" && isDark === (device === "dark");
        if (!isRight) wrong += 1;
        console.log(
          `${isRight ? "ok   " : "WRONG"} ${engine} ${browser.version()}, ${device} device, workbench ${theme}: a page is told ${told} and lies on ${ground}, one without colours on ${paper}`,
        );
      }
    } finally {
      await browser.close();
    }
  }
}
process.exitCode = wrong > 0 ? 1 : 0;
