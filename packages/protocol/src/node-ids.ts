/**
 * Node ids on the wire, as steps. A node added to a page names itself, what it stands in and what it
 * stands before, each by a number of its own: they were half of what a long conversation took,
 * compressed. New nodes are numbered in the order they come, so the step from the node before is
 * nearly always the same small number.
 *
 * In an event with `steps`, the id of each node is its difference to that of the node before it, in
 * the order the nodes are written, and an added node is `[id - parentId, nextId - id or null, node]`.
 * encodeMsg writes and decodeDown reads them; nothing else sees them.
 */
import { EventType, IncrementalSource, type eventWithTime } from "./rrweb";

/** A smaller change gains nothing worth the work. */
const MIN_ADDS = 32;

interface Node {
  id: number;
  childNodes?: Node[];
}
interface Add {
  parentId: number;
  nextId: number | null;
  node: Node;
}
type SteppedAdd = [number, number | null, Node];

/** The event with its ids as steps, or the event itself where that is not worth it. */
export function withSteps(event: eventWithTime): eventWithTime {
  let last = 0;
  const step = (node: Node): Node => {
    const { id, childNodes } = node;
    const stepped: Node = { ...node, id: id - last };
    last = id;
    if (childNodes !== undefined) stepped.childNodes = childNodes.map(step);
    return stepped;
  };
  if (event.type === EventType.FullSnapshot) {
    const node = event.data.node as Node;
    return changed(event, { steps: 1, node: step(node) });
  }
  if (event.type !== EventType.IncrementalSnapshot) return event;
  if (event.data.source !== IncrementalSource.Mutation) return event;
  const adds = event.data.adds as Add[] | undefined;
  if (adds === undefined || adds.length < MIN_ADDS) return event;
  return changed(event, {
    steps: 1,
    adds: adds.map(({ parentId, nextId, node }): SteppedAdd => {
      const { id } = node;
      return [id - parentId, nextId === null ? null : nextId - id, step(node)];
    }),
  });
}

/** What `withSteps` was given. The nodes of `event`, just parsed, are changed in place. */
export function withoutSteps(event: eventWithTime): eventWithTime {
  const data = event.data as { steps?: 1; node?: Node; adds?: SteppedAdd[] } | undefined;
  if (data?.steps !== 1) return event;
  let last = 0;
  const unstep = (node: Node): Node => {
    node.id = last += node.id;
    if (node.childNodes !== undefined) for (const child of node.childNodes) unstep(child);
    return node;
  };
  const { steps: _steps, node, adds, ...rest } = data;
  return {
    ...event,
    data: {
      ...rest,
      ...(node && { node: unstep(node) }),
      ...(adds && {
        adds: adds.map(([parent, next, added]): Add => {
          const node = unstep(added);
          return {
            parentId: node.id - parent,
            nextId: next === null ? null : node.id + next,
            node,
          };
        }),
      }),
    },
  } as eventWithTime;
}

const changed = (event: eventWithTime, data: object) =>
  ({ ...event, data: { ...(event.data as object), ...data } }) as eventWithTime;
