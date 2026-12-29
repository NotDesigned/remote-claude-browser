import type { ScrollArea } from "@mirror/protocol";
import { describe, expect, it } from "vitest";
import { MARK_COLUMNS } from "./px-shift";
import { areaAt, createPictureScroll, without } from "./px-scroll";
import type { Under } from "./px-under";

const WIDTH = 100;
const HEIGHT = 600;
const HEADER = 40;
/** The page's lines, each its own brightness: `ink(y)` is what the page has at height y. */
const ink = (y: number) => {
  const mixed = Math.imul(Math.floor(y / 5) ^ 0x5bd1e995, 0x2c1b3c6d);
  return 40 + ((Math.imul(mixed ^ (mixed >>> 13), 0x297a2d39) >>> 24) % 199);
};
const PAPER = 250;
/** Lines that a header or a button stands out from. */
const light = (y: number) => 120 + ink(y) / 2;
/** The page itself is seen there, under the picture. */
const CLEAR = 0;

/** A canvas that is one column of brightness, drawn into like a real one. */
class FakeCanvas {
  pixels: number[] = [];
  private rows = 0;
  width = 0;
  get height() {
    return this.rows;
  }
  set height(value: number) {
    this.rows = value;
    this.pixels = new Array<number>(value).fill(0);
  }
  get ownerDocument() {
    return { createElement: () => new FakeCanvas() };
  }
  getContext() {
    const at = (y: number, value: number) => {
      if (y >= 0 && y < this.rows) this.pixels[y] = value;
    };
    return {
      fillStyle: "",
      fillRect: (_x: number, y: number, _w: number, h: number) => {
        for (let row = y; row < y + h; row++) at(row, PAPER);
      },
      clearRect: (_x: number, y: number, _w: number, h: number) => {
        for (let row = y; row < y + h; row++) at(row, CLEAR);
      },
      imageSmoothingEnabled: true,
      drawImage(source: FakeCanvas, ...box: number[]) {
        const [sy, sh, dy, dh] =
          box.length === 8
            ? [box[1]!, box[3]!, box[5]!, box[7]!]
            : [0, source.height, 0, box[3] ?? source.height];
        for (let row = 0; row < dh; row++) {
          const from = sy + ((row + 0.5) * sh) / dh;
          const above = Math.max(0, Math.floor(from - 0.5));
          const share = this.imageSmoothingEnabled ? from - 0.5 - above : 0;
          const near = source.pixels[share === 0 ? Math.floor(from) : above]!;
          const next = source.pixels[Math.min(source.height - 1, above + 1)]!;
          at(dy + row, share > 0 ? (1 - share) * near + share * next : near);
        }
      },
      getImageData: (_x: number, _y: number, width: number, height: number) => ({
        data: Uint8ClampedArray.from({ length: width * height * 4 }, (_, index) => {
          const row = Math.floor(index / 4 / MARK_COLUMNS);
          // Every second column is paper, so that lines have an edge.
          return Math.floor(index / 4) % 2 ? PAPER : this.pixels[row]!;
        }),
      }),
    };
  }
}

const HEADER_BOX = { x: 0, y: 0, w: WIDTH, h: HEADER };
/** A button over the page, as wide as it for the one column there is. */
const BUTTON = { x: 0, y: 300, w: WIDTH, h: 40 };

interface Look {
  line?: (y: number) => number;
  /** As much of it as this has slid in, or all. */
  header?: boolean | number;
  /** Whether it is there, or this far down. */
  button?: boolean | number;
  /** Pixels of the picture to one of the page. */
  sharp?: number;
  /** As a video has it, which leaves the middle row out. */
  isEven?: boolean;
}

/** What the page shows when it is scrolled this far, under a header that stays. */
function pictureAt(
  top: number,
  { line = ink, header = true, button, sharp = 1, isEven = false }: Look = {},
) {
  const canvas = new FakeCanvas();
  canvas.width = WIDTH * sharp;
  canvas.height = HEIGHT * sharp - (isEven ? 1 : 0);
  canvas.pixels = canvas.pixels.map((_, row) => {
    const y = Math.floor(row / sharp) + (isEven && row >= HEIGHT / 2 ? 1 : 0);
    if (header && y < (header === true ? HEADER : header)) return 1;
    const at = button === true ? BUTTON.y : button;
    if (at && y >= at && y < at + BUTTON.h) return 2;
    return line(y + top);
  });
  return canvas;
}

const area = (over: Partial<ScrollArea> = {}): ScrollArea => ({
  x: 0,
  y: 0,
  w: WIDTH,
  h: HEIGHT,
  top: 1000,
  max: 5000,
  still: [HEADER_BOX],
  ...over,
});

function setup(areas = [area()], enabled = true, look: Look = {}, under?: Under | (() => Under)) {
  let clock = 0;
  const frames: (() => void)[] = [];
  const canvas = pictureAt(1000, look);
  const rested: FakeCanvas[] = [];
  const page = { width: WIDTH, height: HEIGHT };
  const scroll = createPictureScroll({
    canvas: canvas as unknown as HTMLCanvasElement,
    size: () => page,
    enabled: () => enabled,
    ...(under && { under: typeof under === "function" ? under : () => under }),
    rest(picture) {
      rested.push(picture as unknown as FakeCanvas);
      canvas.pixels = [...(picture as unknown as FakeCanvas).pixels];
    },
    now: () => clock,
    nextFrame: (callback) => frames.push(callback),
  });
  /** The page is asked, and answers, with something new or as before. */
  const answers = (next?: ScrollArea[]) => {
    scroll.asked();
    if (next) scroll.areas(next);
    scroll.answered();
  };
  /** A picture that the page has not been asked about yet. */
  const isNew = (top: number, look: Look = {}) => {
    const picture = pictureAt(top, look);
    const { width, height } = picture;
    const shown = scroll.picture(picture as unknown as CanvasImageSource, width, height);
    if (!shown) Object.assign(canvas, { width, height, pixels: picture.pixels });
    return shown;
  };
  answers(areas);
  return {
    page,
    scroll,
    answers,
    isNew,
    canvas,
    rested,
    frame(ms = 16) {
      clock += ms;
      for (const callback of frames.splice(0)) callback();
    },
    /** A wheel as the hand gives it: the picture moves, the page is told. */
    wheel(dy: number): number {
      const n = scroll.number();
      if (scroll.begin(50, 300, dy)) {
        scroll.move(dy);
        scroll.told(scroll.toTell(0), n);
      }
      return n;
    },
    /** A picture, and the page is asked right after it. */
    comes(top: number, look: Look = {}) {
      const shown = isNew(top, look);
      answers();
      return shown;
    },
  };
}

describe("a picture that scrolls with the hand", () => {
  it("moves at once, leaves blank what no picture has shown, and keeps the header", () => {
    const { wheel, frame, canvas } = setup();
    wheel(100);
    frame();
    expect(canvas.pixels[HEADER - 1]).toBe(1);
    // What was 100 further down is here now.
    for (const y of [HEADER, 200, HEIGHT - 101]) expect(canvas.pixels[y]).toBe(ink(y + 1100));
    for (const y of [HEIGHT - 100, HEIGHT - 1]) expect(canvas.pixels[y]).toBe(PAPER);
  });

  it("does not take what lay under the header for text when it scrolls up", () => {
    const { wheel, frame, canvas } = setup();
    wheel(-100);
    frame();
    for (const y of [HEADER, HEADER + 99]) expect(canvas.pixels[y]).toBe(PAPER);
    expect(canvas.pixels[HEADER + 100]).toBe(ink(HEADER + 1000));
  });

  it("puts each picture where it belongs, and shows the last one plainly", () => {
    const { wheel, frame, canvas, comes, scroll, rested } = setup();
    wheel(100);
    const last = wheel(50);
    frame();
    // The page has got to the first wheel: the hand stays where it is.
    expect(comes(1100)).toBe(true);
    expect(canvas.pixels[200]).toBe(ink(200 + 1150));
    frame();
    expect(canvas.pixels[HEIGHT - 51]).toBe(ink(HEIGHT - 51 + 1150));
    expect(canvas.pixels[HEIGHT - 50]).toBe(PAPER);
    expect(comes(1150)).toBe(true);
    expect(canvas.pixels).toEqual(pictureAt(1150).pixels);
    scroll.taken(last, true);
    expect(rested).toHaveLength(1);
    expect(comes(1150)).toBe(false);
  });

  it("shows the page itself where no picture is, once that knows what is there", () => {
    let knows: number | null = null;
    const asked: unknown[] = [];
    const { wheel, frame, canvas, comes } = setup(
      [area()],
      true,
      {},
      {
        look: (_picture, at, down) => (asked.push(["look", at, down]), null),
        show: (to) => (asked.push(to), knows),
        lost: () => void asked.push("lost"),
        rebase: () => {},
        far: () => void asked.push("far"),
        stands: () => true,
        end: () => {},
      },
    );
    wheel(60);
    frame();
    // The hand is followed before anything is looked for.
    expect(asked).toEqual([]);
    expect(canvas.pixels[HEIGHT - 61]).toBe(ink(HEIGHT - 61 + 1060));
    wheel(40);
    asked.length = 0;
    frame();
    expect(asked).toEqual([["look", 0, true], 100]);
    expect(canvas.pixels.slice(HEIGHT - 100)).toEqual(Array<number>(100).fill(PAPER));
    knows = 0;
    frame();
    // Without the last rows of the picture, which what lies next to it shades.
    expect(canvas.pixels.slice(HEIGHT - 103)).toEqual(Array<number>(103).fill(CLEAR));
    expect(canvas.pixels[HEIGHT - 104]).toBe(ink(HEIGHT - 104 + 1100));
    expect(canvas.pixels[HEADER - 1]).toBe(1);
    // Nor with the line that the picture ends within, which the page here has whole.
    knows = 12;
    frame();
    expect(canvas.pixels.slice(HEIGHT - 112)).toEqual(Array<number>(112).fill(CLEAR));
    expect(canvas.pixels[HEIGHT - 113]).toBe(ink(HEIGHT - 113 + 1100));
    // Each picture says anew where the page is, and the hand may have turned back.
    comes(1100);
    wheel(-200);
    asked.length = 0;
    frame();
    expect(asked).toEqual([["look", 100, false], -100]);
    expect(canvas.pixels[HEADER]).toBe(CLEAR);
    comes(1100, { line: (y) => ink(y + 77777) });
    expect(asked).toContain("lost");
  });

  it("leaves the page itself in its place where that has gone further than a picture is high", () => {
    const said: string[] = [];
    const amiss = 40;
    const { wheel, frame, canvas, scroll, isNew, answers } = setup(
      [area()],
      true,
      {},
      {
        look: () => (said.push("look"), amiss),
        show: () => 0,
        lost: () => void said.push("lost"),
        rebase: () => {},
        far: () => void said.push("far"),
        stands: () => true,
        end: () => {},
      },
    );
    wheel(400);
    frame();
    const last = wheel(400);
    frame();
    said.length = 0;
    scroll.taken(last, false);
    // Nothing of the picture before is on this one: nor does that say that it is another page.
    isNew(1800);
    frame();
    expect(said).toEqual(["far"]);
    // The page has not said yet what of it is text.
    wheel(50);
    frame();
    expect(canvas.pixels[HEIGHT / 2]).toBe(CLEAR);
    // The page itself says then that this one was further down than was thought.
    answers();
    frame();
    frame();
    expect(said).toEqual(["far", "look"]);
    expect(canvas.pixels[HEIGHT / 2]).toBe(ink(HEIGHT / 2 + 1800 + 50 - amiss));
  });

  it("knows the page again on a picture of a video, which lacks the middle row", () => {
    // Thin strokes: between two rows of them there is neither the one nor the other.
    const line = (y: number) => (ink(y * 5) < 140 ? 40 : 240);
    let made = 0;
    const { wheel, frame, comes, isNew, scroll } = setup([area()], true, { line }, () => {
      made++;
      return {
        look: () => null,
        show: () => 0,
        rebase: () => {},
        lost: () => {},
        far: () => {},
        stands: () => true,
        end: () => {},
      };
    });
    const last = wheel(100);
    frame();
    frame();
    comes(1100, { line });
    scroll.taken(last, true);
    expect(scroll.on()).toBe(false);
    isNew(1100, { line, isEven: true });
    wheel(50);
    frame();
    frame();
    // Nothing has changed: the page itself is where the last scroll has left it.
    expect(made).toBe(1);
  });

  it("looks for the page itself on the newest picture, not on one before it, if that is asked about", () => {
    const looks: number[] = [];
    const { wheel, frame, isNew, answers, scroll } = setup([area()], true, {}, () => ({
      look: (_, at) => (looks.push(Math.round(at)), null),
      show: () => null,
      rebase: () => {},
      lost: () => {},
      far: () => {},
      stands: () => true,
      end: () => {},
    }));
    isNew(1010);
    scroll.asked();
    for (let at = 0; at < 3; at++) {
      wheel(20);
      frame();
    }
    // The older one is 10 px further up. To look all around on it would take time, and not be done again so soon.
    expect(looks).toEqual([]);
    scroll.answered();
    frame();
    expect(looks).toEqual([0]);
    answers();
  });

  it("knows to the row how far it has gone when the page itself has got another height", () => {
    const line = (y: number) => ink(y * 5);
    const [y, h] = [100, 500];
    const all = setup([area({ y, h, still: [] })], true, { line, header: false });
    all.wheel(20);
    all.frame();
    // By so little that the picture has as many pixels as before.
    all.page.height = HEIGHT + 4;
    all.comes(1020, { line, header: false });
    all.wheel(80);
    all.frame();
    const row = 200;
    expect(all.canvas.pixels[row]).toBe(
      line(row + 1020 + Math.round((80 * HEIGHT) / (HEIGHT + 4))),
    );
  });

  it("shows no picture beside the page itself as long as nothing says where that picture is", () => {
    let amiss: number | null = null;
    const { wheel, frame, canvas, scroll, isNew, answers } = setup(
      [area()],
      true,
      {},
      {
        look: () => amiss,
        show: () => 0,
        lost: () => {},
        rebase: () => {},
        far: () => {},
        stands: () => true,
        end: () => {},
      },
    );
    wheel(400);
    frame();
    const last = wheel(400);
    frame();
    scroll.taken(last, false);
    // It has nothing in common with the one before, and nor does the page itself know it.
    isNew(1800);
    answers();
    wheel(50);
    frame();
    frame();
    expect(canvas.pixels.slice(HEADER)).toEqual(Array(HEIGHT - HEADER).fill(CLEAR));
    amiss = 40;
    answers();
    frame();
    frame();
    expect(canvas.pixels[HEIGHT / 2]).toBe(ink(HEIGHT / 2 + 1800 + 50 - amiss));
  });

  it.each([
    ["finds the place of the page itself while nobody scrolls", ink, true, 1],
    // It would not look all around for it again so soon.
    ["looks for it anew where that found nothing", ink, true, 2, null],
    // It shows another page, or another part of this one: what was found is none of it.
    ["finds it again once another picture has come", (y: number) => ink(y + 77777), true, 2],
    ["finds it again once the page has put another thread there", ink, false, 2],
  ])("%s", (_, line, stands, places, found: number | null = 0) => {
    const asked: unknown[] = [];
    let made = 0;
    const { scroll, wheel, frame, isNew, comes, answers } = setup([area()], true, {}, () => {
      const nth = ++made;
      return {
        look: () => (asked.push(`${nth} looks`), found),
        show: () => (asked.push(`${nth} shows`), null),
        lost: () => {},
        rebase: () => {},
        far: () => {},
        stands: () => stands,
        end: () => {},
      };
    });
    isNew(1000);
    // The page has not said yet what of this picture is its own.
    scroll.prepare();
    expect(asked).toEqual([]);
    answers();
    scroll.prepare();
    expect(asked).toEqual(["1 looks"]);
    if (line !== ink) comes(1000, { line });
    for (let at = 0; at < 2; at++) {
      wheel(-50);
      frame();
    }
    // Until the hand has been followed once, nothing is looked for.
    const known = places === 1 ? ["1 shows"] : [];
    expect(asked.slice(1)).toEqual([...known, `${places} looks`, `${places} shows`]);
  });

  it("goes on from where the last scroll has left the page itself, if that is still there", () => {
    const said: string[] = [];
    let made = 0;
    const { wheel, frame, comes, isNew, scroll } = setup([area()], true, {}, () => {
      const nth = ++made;
      return {
        look: () => (said.push(`${nth} looks`), null),
        show: (to) => (said.push(`${nth} at ${to}`), 0),
        rebase: (at) => void said.push(`${nth} from ${at}`),
        lost: () => {},
        far: () => {},
        stands: () => true,
        end: () => {},
      };
    });
    const scrolls = (from: number) => {
      const last = wheel(100);
      frame();
      frame();
      comes(from + 100);
      scroll.taken(last, true);
      expect(scroll.on()).toBe(false);
    };
    scrolls(1000);
    expect(said.slice(-2)).toEqual(["1 at 100", "1 from 100"]);
    // The page has moved a little by itself since, and at rest its picture has more pixels.
    isNew(1112, { sharp: 2 });
    said.length = 0;
    wheel(50);
    frame();
    expect(said).toEqual(["1 from 12", "1 at 50"]);
    comes(1162);
    scroll.taken(3, true);
    // Something has opened in it now: what is beyond that is elsewhere.
    isNew(1162, { line: (y) => ink(y < 1500 ? y : y - 200) });
    wheel(50);
    frame();
    frame();
    expect(made).toBe(2);
  });

  it("leaves in its place what comes over the page only as it scrolls", () => {
    const { wheel, frame, canvas, comes, isNew, answers } = setup();
    wheel(100);
    // On the picture before the page has named it, and on the next one.
    isNew(1100, { button: true });
    answers([area({ still: [HEADER_BOX, BUTTON] })]);
    wheel(60);
    frame();
    const shown = () =>
      canvas.pixels.map((pixel, y) => (pixel === 2 ? y : -1)).filter((y) => y >= 0);
    const place = Array.from({ length: BUTTON.h }, (_, at) => BUTTON.y + at);
    expect(shown()).toEqual(place);
    // The text it lies over on the picture is on none.
    expect(canvas.pixels[250]).toBe(PAPER);
    comes(1160, { button: true });
    wheel(150);
    frame();
    expect(shown()).toEqual(place);
  });

  it("moves the text of a picture once the page has answered about it, and of the one before till then", () => {
    const { wheel, frame, canvas, isNew, answers, scroll } = setup();
    /** The last row of the page's text on the canvas, the hand 300 px down. */
    const end = () => {
      frame();
      return canvas.pixels.reduce((last, pixel, y) => (pixel === ink(y + 1300) ? y : last), 0);
    };
    wheel(300);
    expect(end()).toBe(HEIGHT - 301);
    isNew(1050);
    expect(end()).toBe(HEIGHT - 301);
    // It says nothing of what came after it was asked.
    scroll.asked();
    isNew(1100);
    scroll.answered();
    expect(end()).toBe(HEIGHT - 251);
    answers();
    expect(end()).toBe(HEIGHT - 201);
  });

  it("never moves what has come over the page, whatever the page has said of it so far", () => {
    for (const button of [300, 470, 550])
      for (const steps of [
        [100, 100, 100],
        [0, 0, 100, 60],
        [4, 4, 4, 4, 4, 4],
        [0, 30, 0, 30],
      ]) {
        const { wheel, frame, canvas, isNew, answers, scroll } = setup([area()], true, {
          line: light,
        });
        const there = { button, line: light };
        const place = Array.from({ length: BUTTON.h }, (_, at) => button + at);
        const astray = () => {
          frame();
          return canvas.pixels.flatMap((pixel, y) => (pixel === 2 && !place.includes(y) ? y : []));
        };
        wheel(500);
        let top = 1000;
        const said = area({ still: [HEADER_BOX, { ...BUTTON, y: button }] });
        steps.forEach((step, nth) => {
          // Asked before it was there first, and answered after its picture has come.
          scroll.asked();
          isNew((top += step), there);
          expect(astray(), `${button} ${steps.join(",")}`).toEqual([]);
          if (nth === 1) scroll.areas([said]);
          scroll.answered();
          expect(astray(), `${button} ${steps.join(",")}`).toEqual([]);
        });
        // The text around it was on the pictures before.
        expect(canvas.pixels[60]).toBe(light(60 + 1500));
        answers();
        isNew((top += 20), there);
        expect(astray()).toEqual([]);
        expect(canvas.pixels.filter((pixel) => pixel === 2)).toHaveLength(BUTTON.h);
        // It goes, and is on the picture that came before the page was asked again, and on one after that.
        answers([area({ still: [HEADER_BOX, { ...BUTTON, y: button, gone: true }] })]);
        expect(astray()).toEqual([]);
        isNew((top += 20), there);
        answers();
        expect(astray()).toEqual([]);
      }
  });

  it("never moves a header that slides in", () => {
    for (const slides of [
      [10, 25, 35, 40],
      [40, 40, 40, 40],
      [3, 6, 9, 12, 15],
    ])
      for (const step of [6, 12, 25, 90]) {
        const { wheel, frame, canvas, isNew, answers } = setup([area({ still: [] })], true, {
          header: false,
          line: light,
        });
        wheel(-400);
        frame();
        let top = 1000;
        slides.forEach((header, nth) => {
          isNew((top -= step), { header, line: light });
          if (nth === 2) answers([area()]);
          frame();
          const seen = canvas.pixels.flatMap((pixel, y) => (pixel === 1 ? y : []));
          expect(Math.max(-1, ...seen), `${slides.join(",")} ${step}`).toBeLessThan(header);
        });
      }
  });

  it("moves nothing that has come over the page since it was asked, when a scroll begins", () => {
    const button = { button: true, line: light };
    const seen = (canvas: FakeCanvas) => canvas.pixels.filter((pixel) => pixel === 2).length;
    const { wheel, frame, canvas, comes, isNew, scroll } = setup([area()], true, { line: light });
    isNew(1000, button);
    let n = wheel(80);
    frame();
    expect(seen(canvas)).toBe(0);
    // The rest of the page is as it was.
    for (const y of [100, 480]) expect(canvas.pixels[y]).toBe(light(y + 1080));
    // One scroll after the other, before the page has said more.
    comes(1060, { line: light });
    isNew(1080, button);
    scroll.taken(n, true);
    expect(isNew(1080, button)).toBe(false);
    scroll.asked();
    n = wheel(80);
    frame();
    expect(seen(canvas)).toBe(0);
    for (const y of [100, 470]) expect(canvas.pixels[y]).toBe(light(y + 1160));
    // Asked before the scroll, about the picture that this has begun on.
    scroll.areas([area({ top: 1080, still: [HEADER_BOX, BUTTON] })]);
    scroll.answered();
    frame();
    for (const y of [100, 510]) expect(canvas.pixels[y]).toBe(light(y + 1160));
    expect(canvas.pixels.flatMap((pixel, y) => (pixel === 2 ? y : []))[0]).toBe(BUTTON.y);
    expect(seen(canvas)).toBe(BUTTON.h);
  });

  it("does not go back when something comes over the page far ahead of its picture", () => {
    const { wheel, frame, canvas, answers } = setup();
    wheel(390);
    frame();
    const before = canvas.pixels[60];
    expect(before).toBe(ink(60 + 1390));
    answers([area({ still: [HEADER_BOX, BUTTON] })]);
    frame();
    expect(canvas.pixels[60]).toBe(before);
  });

  it("takes for text again what a header that has gone lay over, once a picture says so", () => {
    const { wheel, frame, canvas, comes, answers } = setup();
    wheel(100);
    // It has been told to go, and is on the picture still.
    answers([area({ still: [{ ...HEADER_BOX, gone: true }] })]);
    comes(1100);
    wheel(50);
    frame();
    expect(canvas.pixels.slice(0, HEADER)).toEqual(Array<number>(HEADER).fill(1));
    comes(1150, { header: false });
    wheel(50);
    frame();
    expect(canvas.pixels[10]).toBe(ink(10 + 1200));
  });

  it("does not go back, nor end elsewhere, where all lines are the same", () => {
    const line = (y: number) => (y % 40 < 5 ? 60 : 250);
    const { wheel, frame, comes, scroll, rested, canvas } = setup([area()], true, { line });
    let last = 0;
    for (let step = 1; step <= 6; step++) {
      last = wheel(90);
      // The page answers one wheel late.
      scroll.taken(last - 1, false);
      comes(1000 + step * 90, { line });
      frame();
      const lines = canvas.pixels.map((pixel, y) => (pixel === 60 ? y : -1)).filter((y) => y > 45);
      expect(lines[0]! % 40).toBe((((-1000 - step * 90) % 40) + 40) % 40);
    }
    scroll.taken(last, false);
    comes(1540, { line });
    scroll.taken(last, true);
    expect(rested).toHaveLength(1);
  });

  it("leaves its last picture whole when the person goes to another tab", () => {
    const { wheel, frame, canvas, scroll } = setup();
    const before = [...canvas.pixels];
    wheel(300);
    frame();
    expect(canvas.pixels).toContain(PAPER);
    scroll.dispose();
    expect(canvas.pixels).toEqual(before);
  });

  it("forgets its pictures when the page shows something else", () => {
    const { wheel, frame, canvas, comes, scroll } = setup();
    // Darker than any line of the first page.
    const other = (y: number) => 3 + (ink(y) % 30);
    scroll.taken(wheel(300), false);
    comes(1300);
    comes(1300, { line: other });
    // What is above now was on a picture of the page before.
    wheel(-250);
    frame();
    expect(canvas.pixels.filter((pixel) => pixel >= 40 && pixel !== PAPER)).toEqual([]);
    expect(canvas.pixels.slice(HEADER)).toContain(PAPER);
  });

  it("stays where it is for a hand that does not reach the page", () => {
    const { wheel, frame, canvas } = setup([area()], false);
    wheel(100);
    frame();
    expect(canvas.pixels).toEqual(pictureAt(1000).pixels);
  });

  it("stops at the page's ends", () => {
    const { wheel, frame, canvas } = setup([area({ top: 1000, max: 1030 })]);
    wheel(400);
    frame();
    expect(canvas.pixels[200]).toBe(ink(200 + 1030));
  });

  it("goes back to a page that did not scroll, and does not run ahead of it again", () => {
    const { wheel, frame, canvas, scroll, comes } = setup();
    for (let time = 0; time < 2; time++) {
      const n = wheel(100);
      frame();
      expect(canvas.pixels[200]).toBe(ink(200 + 1100));
      // It takes the wheel for something else.
      scroll.taken(n, false);
      comes(1000);
      expect(canvas.pixels[200]).toBe(ink(200 + 1100));
      scroll.taken(n, true);
      frame();
      frame(200);
      expect(canvas.pixels).toEqual(pictureAt(1000).pixels);
    }
    wheel(100);
    frame();
    expect(canvas.pixels).toEqual(pictureAt(1000).pixels);
  });

  it("neither runs ahead of a map nor lets a finger throw it, wherever on it", () => {
    const { scroll, frame, comes } = setup();
    const drag = (y: number) => {
      const n = scroll.number();
      expect(scroll.begin(50, y, 40)).toBe(true);
      expect(scroll.move(40)).toBe(40);
      scroll.told(40, n);
      comes(1000);
      scroll.taken(n, true);
      // It ends there: the hand is told that nothing moves any more.
      expect(scroll.move(40)).toBe(0);
      frame();
      frame(200);
    };
    expect(scroll.scrollable(50, 460)).toBe(true);
    drag(460);
    expect(scroll.scrollable(50, 460)).toBe(false);
    drag(200);
    for (const y of [120, 330, 540]) {
      expect(scroll.begin(50, y, 40)).toBe(false);
      expect(scroll.scrollable(50, y)).toBe(false);
    }
    // The rest of the page scrolls as before.
    expect(scroll.scrollable(50, 590)).toBe(true);
    expect(scroll.begin(50, 590, 40)).toBe(true);
  });

  it("goes to where a page that went less far is", () => {
    const { wheel, frame, canvas, scroll, comes } = setup();
    const n = wheel(200);
    comes(1120);
    expect(canvas.pixels[200]).toBe(ink(200 + 1200));
    scroll.taken(n, true);
    frame();
    frame(200);
    expect(canvas.pixels).toEqual(pictureAt(1120).pixels);
  });

  it("stays with a hand that slows down while the page has gone ahead of it", () => {
    const { scroll, frame, canvas, comes } = setup();
    expect(scroll.begin(50, 300, 40)).toBe(true);
    scroll.move(40);
    scroll.told(200, 1);
    comes(1200);
    scroll.taken(1, true);
    scroll.move(10);
    frame();
    expect(canvas.pixels[200]).toBe(ink(200 + 1050));
    // It rests, and the page is asked back.
    scroll.told(scroll.toTell(0), 2);
    comes(1050);
    scroll.taken(2, true);
    expect(canvas.pixels).toEqual(pictureAt(1050).pixels);
    expect(comes(1050)).toBe(false);
  });

  it("times the way there and back by the pictures", () => {
    const { wheel, frame, scroll, comes } = setup();
    for (let time = 1; time < 20; time++) {
      wheel(20);
      frame(400);
      comes(1000 + time * 20);
    }
    expect(scroll.delay()).toBeGreaterThan(370);
  });
});

describe("what a wheel scrolls", () => {
  const inner = area({ x: 20, y: 100, w: 50, h: 100, top: 0, max: 90, still: [] });
  const outer = area({
    still: [
      { x: 0, y: 0, w: 100, h: 40 },
      { x: 0, y: 500, w: 100, h: 100, inside: true },
    ],
  });

  it("is the innermost that can go that way", () => {
    expect(areaAt([inner, outer], 30, 150, 10)).toBe(inner);
    expect(areaAt([inner, outer], 30, 150, -10)).toBe(outer);
    expect(areaAt([inner, outer], 5, 150, 10)).toBe(outer);
  });

  it("is not what lies under a header beside it, but is under a composer in it", () => {
    expect(areaAt([outer], 50, 20, 10)).toBeNull();
    expect(areaAt([outer], 50, 550, 10)).toBe(outer);
  });

  it("is not known inside another document", () => {
    expect(
      areaAt([{ ...inner, blind: { x: 20, y: 100, hit: [30, 110] } }, outer], 30, 150, 10),
    ).toBeNull();
  });
});

it("cuts holes out of a box", () => {
  const box = { x: 0, y: 0, w: 100, h: 100 };
  expect(without(box, [{ x: -5, y: 0, w: 200, h: 10 }])).toEqual([{ x: 0, y: 10, w: 100, h: 90 }]);
  const rest = without(box, [
    { x: 40, y: 40, w: 20, h: 20 },
    { x: 50, y: 50, w: 100, h: 5 },
  ]);
  expect(rest.reduce((sum, { w, h }) => sum + w * h, 0)).toBe(100 * 100 - 20 * 20 - 40 * 5);
});
