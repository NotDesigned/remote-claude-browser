/**
 * The page's text fields, through holes in its picture.
 *
 * One types into page mode's own copy of a field, which lies under the picture: what is typed, composed
 * and selected shows there at once, and reaches the page as in page mode (input/hybrid-input.ts). So the
 * picture has a hole over each field that the page (px-areas) and the copy have at the same place, on
 * top of all else. Any other field takes its keys through the picture's hidden one (px-ime.ts).
 */
import { fieldBox, textFields, type Box, type ScrollArea } from "@mirror/protocol";
import { frameTransform } from "./input/keyboard-reveal";
import { isPasswordField } from "./input/password";
import { isElement } from "./input/pointer";
import { keepHeight } from "./px-behind";
import { without } from "./px-scroll";

/** The page rounds for itself, and a font may be a little higher here. */
const SAME_PX = 3;
/** And so may each line of a field be: all of them by less than half a line. */
const LINES_PX = 10;
/**
 * A field grows here with what is typed, and the page says so only later. Once that is all with the
 * page, one that is another size there for longer than this, without a change, is laid out otherwise.
 */
const SETTLED_MS = 2_000;
/** What is not the same yet is looked at so often, and only while something changes. */
const LOOK_MS = 250;
/** One that is further off than a line at both its ends has moved, and is not there in the picture yet. */
const LINE_PX = 30;
/** The picture shows what the page has taken with the next one that comes, or it has by then. */
const NEXT_PICTURE_MS = 60;
/** The page says that a list of the browser's own is open within this, or none has opened. */
const ASIDE_MS = 1_000;
/** What the copy has only the place of, or a picture from before. */
const UNLIKE = "canvas, video, iframe, object, embed";
/** What scrolls a field is no higher than it by more than this, and the card it is on by that. */
const AROUND_PX = 40;
const CARD_PX = 120;

interface Place {
  field: HTMLElement;
  /** In the window of the copy, which has the page's coordinates. */
  box: Box;
}

const near = (a: number, b: number) => Math.abs(a - b) <= SAME_PX;
const edgesApart = (a: Box, b: Box) => ({
  aside: !near(a.x, b.x) || !near(a.x + a.w, b.x + b.w),
  top: !near(a.y, b.y),
  bottom: !near(a.y + a.h, b.y + b.h),
});
const same = (a: Box, b: Box) => {
  const { aside, top, bottom } = edgesApart(a, b);
  return !aside && !top && !bottom;
};
/** Whether two boxes are of one field: it lies at the same height, or ends there. */
const alike = (a: Box, b: Box) => {
  const { aside, top, bottom } = edgesApart(a, b);
  return !aside && (!top || !bottom) && Math.abs(a.h - b.h) <= LINES_PX;
};
const meet = (a: Box, b: Box) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
/** Whether one is the other as it grows. */
const goesOn = (a: Box, b: Box) =>
  meet(a, b) && Math.min(Math.abs(a.y - b.y), Math.abs(a.y + a.h - b.y - b.h)) <= LINE_PX;

/**
 * Whether the copy has all that is seen where the field is: what is in it, and what shows through it,
 * down to the first ground.
 */
function standsFor(field: HTMLElement): boolean {
  const others = [...field.ownerDocument.querySelectorAll(UNLIKE)];
  if (others.length === 0) return true;
  const view = field.ownerDocument.defaultView!;
  const covers = (element: Element) => {
    const { backgroundColor, opacity } = view.getComputedStyle(element);
    return opacity === "1" && !/^rgba|\/|^transparent$/.test(backgroundColor);
  };
  let ground: Element | null = field;
  while (ground !== null && !covers(ground)) ground = ground.parentElement;
  const boxOf = (element: Element): Box => {
    const { x, y, width: w, height: h } = element.getBoundingClientRect();
    return { x, y, w, h };
  };
  const box = boxOf(field);
  return !others.some(
    (other) => (ground === null || ground.contains(other)) && meet(box, boxOf(other)),
  );
}

/** A password that the page shows. Its letters are only there and in the picture: the copy has none of them. */
const isShownPassword = (field: HTMLElement) =>
  field.localName === "input" && isPasswordField(field) && field.type !== "password";

/** Whether a box moves with one of the areas when that scrolls, as a composer over it does not. */
const rides = ({ x, y, w, h }: Box, areas: readonly ScrollArea[]) => {
  const holds = (box: Box) =>
    x + w / 2 >= box.x &&
    x + w / 2 < box.x + box.w &&
    y + h / 2 >= box.y &&
    y + h / 2 < box.y + box.h;
  const isOver = (area: ScrollArea) => area.still.some((one) => !one.gone && holds(one));
  return areas.some((area) => !area.blind && holds(area) && !isOver(area));
};

/** Where the copy has the field now; null when nothing of it is in sight. */
function placeOf(field: HTMLElement, root: Document): Box | null {
  const box = field.isConnected ? fieldBox(field) : null;
  const from = box && frameTransform(field.ownerDocument, root);
  return from && { ...box!, x: Math.round(from.x + box!.x), y: Math.round(from.y + box!.y) };
}

/**
 * What a field is drawn on, and grows with it. Until the picture shows a line more, all of that is seen
 * through it: the line would stand over the old edge.
 */
function cardOf(field: HTMLElement): HTMLElement {
  const view = field.ownerDocument.defaultView!;
  const most = field.getBoundingClientRect().height + CARD_PX;
  let card = field;
  for (let at = field.parentElement; at !== null; at = at.parentElement) {
    if (at.getBoundingClientRect().height > most) break;
    const { backgroundColor, borderTopWidth, boxShadow } = view.getComputedStyle(at);
    const isDrawn = !/, 0\)$|^transparent$/.test(backgroundColor) || borderTopWidth !== "0px";
    if (isDrawn || boxShadow !== "none") card = at;
  }
  return card;
}

/** A field that got lower here, as one is whose message is sent, and is not yet in the picture. */
interface Lower {
  /** How high it was, and when it got lower. */
  from: number;
  at: number;
  /** Whether the page has all that was typed until then. */
  taken(): boolean;
  /** When that was seen to be so, and how many pictures had come by then. */
  known?: { at: number; pictures: number };
}

/** The fields on top in a document and those inside it. */
function placesIn(document: Document, root = document): Place[] {
  const own = textFields<HTMLElement>(document).map(({ field }) => field);
  const inner = [...document.querySelectorAll("iframe")].flatMap((frame) => {
    const within = frame.contentDocument;
    if (within === null) return [];
    return placesIn(within, root).filter(({ box }) => {
      const hit = root.elementFromPoint(box.x + box.w / 2, box.y + box.h / 2);
      return hit !== null && (hit === frame || hit.ownerDocument !== document);
    });
  });
  const places = own.flatMap((field) => {
    const box = placeOf(field, root);
    return box === null ? [] : { field, box };
  });
  return [...places, ...inner];
}

export interface FieldHoles {
  /** Where the page has its text fields now, and what of it scrolls. */
  told(boxes: readonly Box[], areas?: readonly ScrollArea[]): void;
  /** The picture scrolls ahead of the page, or no longer does. */
  scrolling(on: boolean): void;
  /** The copy has changed, or what is typed in it, or the picture is another size. */
  update(): void;
  /** Another picture is shown. */
  painted(): void;
  has(field: Element): boolean;
  /** Whether this is in one of them, around it or beside it: a change there is seen through the picture. */
  touches(node: Node | null): boolean;
  /** The page opens a list of its browser's own, which is not to lie under the fields. */
  stepAside(): void;
  /** Whether this scrolls one of them: the field itself, or what is just around it. */
  scrolls(scroller: Node | null): boolean;
  dispose(): void;
}

export interface FieldHolesOptions {
  /** The frame of the copy, which lies where the picture does. */
  frame(): HTMLIFrameElement | null;
  canvas(): HTMLCanvasElement | null;
  /** Cuts these boxes of it out, and none of those before. */
  cut(holes: readonly Box[]): void;
  /** Whether something typed here is still on its way to the page. */
  typing(): boolean;
  /** Takes note of what has been typed here: what it returns says whether the page has that. */
  typed(): () => boolean;
  /** Calls back once nobody waits for this browser. */
  calm(work: () => void): void;
  /** Other fields than before are seen. */
  onChange(): void;
  /** The page has its fields elsewhere now: the copy is to have what has moved them, too. */
  onMoved(): void;
}

export function createFieldHoles(options: FieldHolesOptions): FieldHoles {
  let page: readonly Box[] = [];
  let areas: readonly ScrollArea[] = [];
  let scrolls = false;
  /** Those with a hole, and what ends the watch on their size: text goes in and out in several ways. */
  const shown = new Map<HTMLElement, () => void>();
  const show = (field: HTMLElement) => {
    if (shown.has(field)) return;
    const observer = new field.ownerDocument.defaultView!.ResizeObserver(() => void cut());
    observer.observe(field);
    shown.set(field, () => observer.disconnect());
  };
  const hide = (field: HTMLElement) => {
    shown.get(field)?.();
    shown.delete(field);
    keepHeight(field, null);
  };
  /** How high each is by itself, and where it got lower, the first time first. */
  const heights = new WeakMap<HTMLElement, { own: number; lower: Lower[] }>();
  /** Where each was seen last. One that has `left` there waits for a picture that shows it elsewhere. */
  const seen = new WeakMap<HTMLElement, { box: Box; left?: { at: number; pictures: number } }>();
  let pictures = 0;
  let paintedAt = -Infinity;
  /** To look whether what was apart is the same by now. */
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** What was apart when that was looked at last, and since when it is. */
  let apart = { sizes: "", since: 0 };
  let due = false;
  /** The page has a field that the copy has not, or not there. */
  let missing = false;
  /** Until then none is seen. */
  let aside: ReturnType<typeof setTimeout> | undefined;
  const comeBack = () => {
    clearTimeout(aside);
    aside = undefined;
  };

  /**
   * Where a field is, which gets lower only when its picture does: the page would be seen in its place
   * with other text, and then a card in another, and the text moves when that comes in the picture.
   */
  const settled = (field: HTMLElement, root: Document): Box | null => {
    keepHeight(field, null);
    const box = placeOf(field, root);
    if (box === null) return null;
    const { own, lower } = heights.get(field) ?? { own: box.h, lower: [] };
    if (box.h < own - LINES_PX)
      lower.push({ from: own, at: performance.now(), taken: options.typed() });
    const left = lower.filter((one) => one.from > box.h && !isSeen(one));
    heights.set(field, { own: box.h, lower: left });
    if (left.length === 0) return box;
    keepHeight(field, left[0]!.from);
    watchLower();
    return placeOf(field, root);
  };
  /** Whether the picture has it by now: that mostly comes a moment before the page's word. */
  const isSeen = (one: Lower): boolean => {
    if (!one.taken()) return false;
    const now = performance.now();
    one.known ??= { at: now, pictures };
    const isNew = paintedAt > one.at && one.known.at - paintedAt < NEXT_PICTURE_MS;
    return isNew || pictures > one.known.pictures || now - one.known.at >= NEXT_PICTURE_MS;
  };
  let isWatched = false;
  const watchLower = () => {
    if (isWatched) return;
    isWatched = true;
    requestAnimationFrame(() => {
      isWatched = false;
      const lower = [...shown.keys()].flatMap((field) => heights.get(field)?.lower[0] ?? []);
      if (lower.some(isSeen)) cut();
      else if (lower.length > 0) watchLower();
    });
  };

  /** Cuts the holes where the copy has the fields now. Whether the page has them there too. */
  const cut = (): boolean => {
    const frame = options.frame();
    const canvas = options.canvas();
    if (!frame?.contentDocument || !canvas) return true;
    let there = true;
    const from = canvas.getBoundingClientRect();
    const at = frame.getBoundingClientRect();
    const scale = at.width / (frame.clientWidth || 1);
    const holes: Box[] = [];
    // A picture of the page in another width has nothing where the copy has it by now.
    const isSeenThrough = aside === undefined && canvas.dataset.otherWidth === undefined;
    for (const field of isSeenThrough ? shown.keys() : []) {
      if (isShownPassword(field)) continue;
      let box = settled(field, frame.contentDocument);
      if (box === null) continue;
      // The picture of one moves with the hand, and the copy may not.
      if (scrolls && rides(box, areas)) {
        seen.delete(field);
        continue;
      }
      const before = seen.get(field);
      if (before !== undefined && !goesOn(before.box, box)) {
        const now = performance.now();
        const { at, pictures: then } = (before.left ??= { at: now, pictures });
        if (then === pictures && now - at < LOOK_MS) {
          look();
          continue;
        }
      }
      there &&= page.some((theirs) => alike(theirs, box!));
      if (!page.some((theirs) => goesOn(theirs, box!))) continue;
      seen.set(field, { box });
      if (heights.get(field)!.lower.length > 0 || !page.some((theirs) => same(theirs, box!)))
        box = placeOf(cardOf(field), frame.contentDocument) ?? box;
      holes.push({
        x: Math.floor(at.left - from.left + box.x * scale),
        y: Math.floor(at.top - from.top + box.y * scale),
        w: Math.ceil(box.w * scale),
        h: Math.ceil(box.h * scale),
      });
    }
    // One that comes to lie over another: twice cut out is not cut out at all.
    options.cut(holes.flatMap((hole, at) => without(hole, holes.slice(0, at))));
    return there;
  };

  const look = () => {
    timer ??= setTimeout(() => options.calm(lookNow), LOOK_MS);
  };
  const lookNow = () => {
    if (timer === undefined) return;
    timer = undefined;
    const document = options.frame()?.contentDocument;
    if (!document) return;
    const sizes = JSON.stringify([page, placesIn(document).map(({ box }) => box)]);
    const now = performance.now();
    if (options.typing() || sizes !== apart.sizes) apart = { sizes, since: now };
    settle(now - apart.since >= SETTLED_MS);
  };
  /** Compares the page's fields with the copy's. `sure`: what is apart now stays so. */
  const settle = (sure = false) => {
    const document = options.frame()?.contentDocument;
    if (!document) return;
    const before = [...shown.keys()];
    // Every tab that is left in page mode comes here: there is nothing to look for then.
    if (page.length === 0 && before.length === 0) return;
    const alikes = (page.length === 0 ? [] : placesIn(document)).filter(({ box }) =>
      page.some((there) => alike(box, there)),
    );
    const here = alikes.filter(({ field }) => standsFor(field));
    const others = page.filter((there) => !alikes.some(({ box }) => alike(box, there)));
    for (const field of before) {
      if (here.some((place) => place.field === field)) continue;
      const box = placeOf(field, document);
      const grows = !sure && box !== null && others.some((there) => goesOn(box, there));
      if (!grows || !standsFor(field)) hide(field);
    }
    for (const { field } of here) show(field);
    // What is laid out otherwise here may only have to get its text, or its style.
    missing = alikes.length < page.length;
    if (!missing) apart.sizes = "";
    else if (!sure) look();
    cut();
    if (before.length !== shown.size || before.some((field) => !shown.has(field)))
      options.onChange();
  };

  const update = () => {
    if (page.length === 0 || due) return;
    due = true;
    requestAnimationFrame(() => {
      due = false;
      // The page may put another in its place, where the first was.
      if ([...shown.keys()].some((field) => !field.isConnected)) settle();
      else if (!cut() || missing) look();
    });
  };

  return {
    told(boxes, scrolling = []) {
      if (JSON.stringify(boxes) !== JSON.stringify(page)) options.onMoved();
      page = boxes;
      areas = scrolling;
      comeBack();
      settle();
    },
    scrolling(on) {
      scrolls = on;
      if (shown.size > 0) cut();
    },
    update,
    painted() {
      pictures++;
      paintedAt = performance.now();
      update();
    },
    has: (field) => shown.has(field as HTMLElement) && !isShownPassword(field as HTMLElement),
    touches(node) {
      if (node === null) return false;
      // What stands beside a field, or beside what that is in, may move it or come to lie over it.
      const around = (isElement(node) ? node : node.parentNode)?.parentNode ?? node;
      return [...shown.keys()].some((field) => field.contains(node) || around.contains(field));
    },
    stepAside() {
      clearTimeout(aside);
      aside = setTimeout(() => {
        comeBack();
        cut();
      }, ASIDE_MS);
      cut();
    },
    scrolls(scroller) {
      if (!isElement(scroller)) return false;
      const height = scroller.getBoundingClientRect().height - AROUND_PX;
      return [...shown.keys()].some(
        (field) =>
          field.contains(scroller) ||
          (scroller.contains(field) && height <= (fieldBox(field)?.h ?? 0)),
      );
    },
    dispose() {
      clearTimeout(timer);
      comeBack();
      for (const field of [...shown.keys()]) hide(field);
      page = [];
    },
  };
}
