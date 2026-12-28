import { EventType, IncrementalSource, type eventWithTime } from "@mirror/protocol";
import { describe, expect, it } from "vitest";
import { inParts, sheetsFirst } from "./mirror-steps";

type FullSnapshot = Parameters<typeof inParts>[0];
interface Node {
  id: number;
  tagName?: string;
  attributes?: Record<string, unknown>;
  childNodes?: Node[];
}
let ids = 100;
const element = (tagName: string, childNodes: Node[] = [], attributes = {}): Node => ({
  ...{ type: 2, id: ++ids, tagName, attributes, childNodes },
});
const page = (body: Node[]) => {
  const html = element("html", [element("head", [element("style")]), element("body", body)]);
  const data = { node: { type: 0, id: 1, childNodes: [html] }, initialOffset: { top: 9, left: 0 } };
  return { type: EventType.FullSnapshot, timestamp: 5, data } as unknown as FullSnapshot;
};
const idsIn = (node: Node): number[] => [node.id, ...(node.childNodes ?? []).flatMap(idsIn)];
const addsOf = (event: eventWithTime) =>
  (event.data as { adds: { parentId: number; nextId: null; node: Node }[] }).adds;

describe("a page in parts", () => {
  it("is whole again, each node after what it is in and what is before it there", () => {
    const list = element(
      "ul",
      Array.from({ length: 200 }, () => element("li", [element("p")])),
    );
    const whole = page([element("div", [list]), element("footer")]);
    const { empty, parts } = inParts(whole)!;
    const nodes = new Map<number, Node>();
    const put = (node: Node) => {
      nodes.set(node.id, node);
      node.childNodes?.forEach(put);
    };
    put(empty.data.node as unknown as Node);
    const sizes = [...parts].map((part) => {
      for (const { parentId, node } of addsOf(part)) {
        expect(node.childNodes).toEqual([]);
        nodes.get(parentId)!.childNodes!.push(node);
        nodes.set(node.id, node);
      }
      return addsOf(part).length;
    });
    expect(empty.data.initialOffset.top).toBe(9);
    expect(sizes.length).toBeGreaterThan(2);
    expect(Math.max(...sizes)).toBeLessThan(200);
    expect(idsIn(nodes.get(1)!)).toEqual(idsIn(whole.data.node as unknown as Node));
  });

  it("leaves a list to choose from whole, and says what is scrolled", () => {
    const options = Array.from({ length: 500 }, () => element("option"));
    const select = element("select", options);
    const log = element("pre", [], { rr_scrollTop: 40 });
    const { parts, scrolled } = inParts(page([select, log]))!;
    const [first, second] = [...parts].map(addsOf);
    expect(first).toHaveLength(501);
    expect(second).toHaveLength(1);
    expect(scrolled).toEqual([{ id: log.id, left: 0, top: 40 }]);
  });

  it("gives each text of a sheet what is its own", () => {
    const texts = [1, 2].map(() => ({ type: 3, id: ++ids, textContent: "" }));
    const css = ".a { color: red; }/* rr_split */.b { color: blue; }";
    const { parts } = inParts(page([element("style", texts, { _cssText: css, media: "all" })]))!;
    const [style, ...own] = [...parts].flatMap(addsOf).map(({ node }) => node);
    expect(style!.attributes).toEqual({ media: "all" });
    expect(own.map((node) => (node as { textContent?: string }).textContent)).toEqual(
      css.split("/* rr_split */"),
    );
  });

  it("is not made of a page without a body", () => {
    const frames = page([]);
    const [html] = (frames.data.node as unknown as Node).childNodes!;
    html!.childNodes![1]!.tagName = "frameset";
    expect(inParts(frames)).toBeNull();
  });
});

it("takes the sheets of the empty page before the rest of it, and no others", () => {
  const event = (source: IncrementalSource, data: object) =>
    ({
      type: EventType.IncrementalSnapshot,
      timestamp: 1,
      data: { source, ...data },
    }) as eventWithTime;
  const adopt = (id: number, styleIds: number[], defined = styleIds) =>
    event(IncrementalSource.AdoptedStyleSheet, {
      ...{ id, styleIds, styles: defined.map((styleId) => ({ styleId, rules: [] })) },
    });
  const rule = (of: object) => event(IncrementalSource.StyleSheetRule, of);
  const scroll = event(IncrementalSource.Scroll, { id: 7, x: 0, y: 5 });
  const events = [
    ...[scroll, rule({ id: 2 }), rule({ id: 7 }), adopt(1, [11]), rule({ styleId: 11 })],
    ...[adopt(7, [12]), rule({ styleId: 12 }), adopt(1, [11, 12], [])],
  ];
  const { sheets, rest } = sheetsFirst(events, (id) => id < 5);
  expect(sheets).toEqual([events[1], events[3], events[4]]);
  expect(rest).toEqual([scroll, events[2], events[5], events[6], events[7]]);
});
