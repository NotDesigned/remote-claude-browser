import { describe, expect, it } from "vitest";
import { createPictureHoles } from "./px-holes";

const CLEAR = " ";

/** A canvas of letters, drawn into like a real one. */
class FakeCanvas {
  rows: string[][] = [];
  readonly style: Record<string, string> = {};
  constructor(readonly ownerDocument: { createElement(name: string): unknown }) {}
  private across = 0;
  get width() {
    return this.across;
  }
  set width(value: number) {
    this.size(value, this.height);
  }
  get height() {
    return this.rows.length;
  }
  set height(value: number) {
    this.size(this.width, value);
  }
  size(width: number, height: number) {
    this.across = width;
    this.rows = Array.from({ length: height }, () => Array<string>(width).fill(CLEAR));
  }
  getBoundingClientRect = () => ({ width: 10, height: 5 });
  getContext = () => ({
    drawImage: (source: FakeCanvas, x: number, y: number) =>
      this.each((letter, column, row) => source.rows[row - y]?.[column - x] ?? letter),
    clearRect: (x: number, y: number, w: number, h: number) =>
      this.each((letter, column, row) =>
        column >= x && column < x + w && row >= y && row < y + h ? CLEAR : letter,
      ),
  });
  private each(next: (letter: string, column: number, row: number) => string) {
    this.rows = this.rows.map((row, y) => row.map((letter, x) => next(letter, x, y)));
  }
  shows = () => this.rows.map((row) => row.join(""));
}

/** A picture ten wide and five high on the screen, of so many pixels to one of its. */
function setup(sharp = 1, moves = () => false) {
  const document = {
    createElement: (name: string) =>
      name === "canvas" ? new FakeCanvas(document) : { style: {}, className: "" },
  };
  const canvas = new FakeCanvas(document);
  const holes = createPictureHoles(canvas as unknown as HTMLCanvasElement, moves);
  const draws = (letter: string, density = sharp) => {
    const whole = holes.whole() as unknown as FakeCanvas;
    whole.size(10 * density, 5 * density);
    whole.rows = whole.rows.map((row) => row.map(() => letter));
    holes.drawn();
  };
  draws("a");
  return { canvas, holes, draws };
}
const HOLE = { x: 2, y: 1, w: 3, h: 2 };

describe("a hole in the picture", () => {
  it("is clear, in the next picture too, and shows what came meanwhile once it is closed", () => {
    const { canvas, holes, draws } = setup();
    holes.cut([HOLE]);
    const open = ["aaaaaaaaaa", "aa   aaaaa", "aa   aaaaa", "aaaaaaaaaa", "aaaaaaaaaa"];
    expect(canvas.shows()).toEqual(open);
    draws("b");
    expect(canvas.shows()).toEqual(open.map((row) => row.replaceAll("a", "b")));
    // One that moves.
    holes.cut([{ ...HOLE, x: 6 }]);
    expect(canvas.shows()[1]).toBe("bbbbbb   b");
    holes.cut([]);
    expect(canvas.shows()).toEqual(Array<string>(5).fill("bbbbbbbbbb"));
  });

  it("lets a press through where it is, and only there", () => {
    const { holes } = setup();
    expect(holes.glass.style.clipPath).toBeUndefined();
    holes.cut([HOLE]);
    expect(holes.glass.style.clipPath).toBe('path(evenodd, "M0 0h10v5h-10zM2 1h3v2h-3z")');
    holes.cut([]);
    expect(holes.glass.style.clipPath).toBe("");
  });

  it("is not cut again where it is, though the browser names its path in its own way", () => {
    const { canvas, holes } = setup();
    holes.cut([HOLE]);
    holes.glass.style.clipPath = 'path(evenodd, "M 0 0 h 10 v 5 h -10 Z M 2 1 h 3 v 2 h -3 Z")';
    const last = canvas.rows;
    holes.cut([{ ...HOLE }]);
    expect(canvas.rows).toBe(last);
  });

  it("is where it was in a picture with more pixels", () => {
    const { canvas, holes, draws } = setup();
    holes.cut([HOLE]);
    draws("b", 2);
    expect(canvas.shows()[1]).toBe("b".repeat(20));
    expect(canvas.shows()[2]).toBe(`bbbb${CLEAR.repeat(6)}${"b".repeat(10)}`);
    expect(canvas.shows()[6]).toBe("b".repeat(20));
  });

  it("is not there for what reads the picture", () => {
    const { holes } = setup();
    holes.cut([HOLE]);
    const whole = holes.whole() as unknown as FakeCanvas;
    expect(whole.shows()).toEqual(Array<string>(5).fill("aaaaaaaaaa"));
  });

  it("is there with the next frame of a picture that moves, and closed with it", () => {
    let moves = false;
    const { canvas, holes, draws } = setup(1, () => moves);
    holes.cut([HOLE]);
    moves = true;
    const frame = () => {
      canvas.rows = canvas.rows.map((row) => row.map(() => "m"));
      holes.moved();
    };
    frame();
    expect(canvas.shows()[1]).toBe("mm   mmmmm");
    holes.cut([{ ...HOLE, x: 6 }]);
    expect(canvas.shows()[1]).toBe("mm   mmmmm");
    frame();
    expect(canvas.shows()[1]).toBe("mmmmmm   m");
    holes.cut([]);
    frame();
    expect(canvas.shows()[1]).toBe("mmmmmmmmmm");
    moves = false;
    draws("c");
    expect(canvas.shows()[1]).toBe("cccccccccc");
  });

  it("goes with the picture's size: the glass is as large", () => {
    const { canvas, holes } = setup(2);
    canvas.style.width = "9.5px";
    holes.fit();
    expect(holes.glass.style).toMatchObject({ aspectRatio: "20 / 10", width: "9.5px" });
  });
});
