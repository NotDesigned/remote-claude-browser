import {
  EventType,
  IncrementalSource,
  NATURAL_SIZE,
  POPOVER_OPEN,
  type eventWithTime,
} from "@mirror/protocol";
import { expect, it } from "vitest";
import { captureDocumentContext } from "./document-context";

const none = () => null;
const closed = () => false;

it("keeps each document's URL and base through snapshots and late iframe documents", () => {
  const root = { type: 0, id: 1, childNodes: [{ type: 0, id: 2 }] };
  const child = { type: 0, id: 3 };
  const urls = new Map([
    [1, ["https://icloud.example/", "https://icloud.example/"]],
    [2, ["https://icloud.example/embedded", "https://cdn.example/"]],
    [3, ["https://appleid.example/widget/", "https://appleid.example/widget/"]],
  ]);
  const nodeFor = (id: number) => {
    const [URL, baseURI] = urls.get(id)!;
    return { nodeType: 9, URL, baseURI } as Document;
  };
  captureDocumentContext(
    { type: EventType.FullSnapshot, data: { node: root } } as eventWithTime,
    nodeFor,
    none,
    closed,
  );
  captureDocumentContext(
    {
      type: EventType.IncrementalSnapshot,
      data: { source: IncrementalSource.Mutation, attributes: [], adds: [{ node: child }] },
    } as unknown as eventWithTime,
    nodeFor,
    none,
    closed,
  );
  expect(root).toMatchObject({ documentUrl: urls.get(1)![0], baseUrl: urls.get(1)![1] });
  expect(root.childNodes[0]).toMatchObject({
    documentUrl: urls.get(2)![0],
    baseUrl: urls.get(2)![1],
  });
  expect(child).toMatchObject({ documentUrl: urls.get(3)![0], baseUrl: urls.get(3)![1] });
});

it("returns the frames of each tree it walks, so they need no second walk", () => {
  const frame = (id: number, ...childNodes: unknown[]) => ({
    type: 2,
    id,
    tagName: "iframe",
    childNodes,
  });
  expect(
    captureDocumentContext(
      {
        type: EventType.FullSnapshot,
        data: { node: { type: 0, id: 1, childNodes: [frame(5), { type: 2, id: 6 }] } },
      } as unknown as eventWithTime,
      none,
      none,
      closed,
    ),
  ).toEqual([[5]]);
  expect(
    captureDocumentContext(
      {
        type: EventType.IncrementalSnapshot,
        data: {
          source: IncrementalSource.Mutation,
          attributes: [],
          adds: [
            { node: { type: 2, id: 7, tagName: "div", childNodes: [frame(8)] } },
            { node: { type: 3, id: 9 } },
          ],
        },
      } as unknown as eventWithTime,
      none,
      none,
      closed,
    ),
  ).toEqual([[8], []]);
  expect(
    captureDocumentContext(
      { type: EventType.Meta, data: {} } as unknown as eventWithTime,
      none,
      none,
      closed,
    ),
  ).toBeUndefined();
});

it("records each picture with the size it has by then", () => {
  const picture = (id: number) => ({ type: 2, id, tagName: "img", attributes: { src: "a.png" } });
  const [there, coming] = [picture(2), picture(3)];
  captureDocumentContext(
    {
      type: EventType.FullSnapshot,
      data: { node: { type: 0, id: 1, childNodes: [there, coming] } },
    } as unknown as eventWithTime,
    (id) => ({ id }) as unknown as Node,
    (node) => ((node as unknown as { id: number }).id === 2 ? "300 160" : null),
    closed,
  );
  expect(there.attributes).toEqual({ src: "a.png", [NATURAL_SIZE]: "300 160" });
  expect(coming.attributes).toEqual({ src: "a.png" });
});

it("says of each popover whether it is open by then", () => {
  const popover = (id: number) => ({ type: 2, id, tagName: "div", attributes: { popover: "" } });
  const [open, shut] = [popover(2), popover(3)];
  const attributes = [
    { id: 2, attributes: { popover: "manual" } },
    { id: 2, attributes: { popover: null } },
    { id: 2, attributes: { class: "a" } },
  ];
  captureDocumentContext(
    {
      type: EventType.IncrementalSnapshot,
      data: {
        source: IncrementalSource.Mutation,
        attributes,
        adds: [{ node: open }, { node: shut }],
      },
    } as unknown as eventWithTime,
    (id) => ({ id }) as unknown as Node,
    none,
    ({ id }) => (id as unknown as number) === 2,
  );
  expect([open.attributes, shut.attributes, ...attributes.map((each) => each.attributes)]).toEqual([
    { popover: "", [POPOVER_OPEN]: "" },
    { popover: "" },
    { popover: "manual", [POPOVER_OPEN]: "" },
    { popover: null },
    { class: "a" },
  ]);
});
