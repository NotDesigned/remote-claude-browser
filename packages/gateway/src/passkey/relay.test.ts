import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Down, PasskeyAnswer, PasskeyAsk } from "@mirror/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FlatSessionEventMap } from "../browser/launch";
import type { TargetRef } from "../types";
import { REFUSALS, type PasskeyListener, type PasskeyResult } from "./channel";
import { createPasskeyRelay } from "./relay";
import { createPasskeyStore, type PasskeyStore } from "./store";
import { checkAssertion, checkRegistration, testSite } from "./webauthn.test-util";

const { NotAllowedError: NOT_ALLOWED, InvalidStateError: ALREADY_THERE } = REFUSALS;
const claude = testSite("https://claude.ai");
const settle = () => vi.advanceTimersByTimeAsync(0);

type Ask = Extract<Down, { t: "passkey-ask" }>;
interface Frame {
  origin: string;
  frames?: Frame[];
}

let store: PasskeyStore;
beforeEach(async () => {
  vi.useFakeTimers();
  store = await createPasskeyStore({ file: ":memory:", key: randomBytes(32) });
});
afterEach(() => {
  vi.useRealTimers();
  store.close();
});

/** The gateway's side, with sessions whose viewers write down what they are shown. */
function gateway(keep = store) {
  /** The cards each session's driver has open, and how many it was shown in all. */
  const cards = new Map<string, Map<string, Ask>>();
  const shown = new Map<string, number>();
  const viewers = new Set<string>();
  const browsers = new Map<string, ReturnType<typeof chrome>>();
  const relay = createPasskeyRelay({
    store: keep,
    workspacesOn: (profile) => browsers.get(profile)?.workspaces.values() ?? [],
    sendDriver(sid, message) {
      if (!viewers.has(sid)) return false;
      const ask = message as Ask;
      expect(ask.t).toBe("passkey-ask");
      cards.get(sid)!.set(ask.id, ask);
      shown.set(sid, (shown.get(sid) ?? 0) + 1);
      return true;
    },
    publish(sid, message) {
      if (message.t !== "passkey-ask-end") throw new Error(`unexpected ${message.t}`);
      cards.get(sid)?.delete(message.id);
    },
    report: () => {},
  });

  /** One profile's browser: its sessions' tabs, and Chrome's side of the proxied requests. */
  function chrome(profile: string) {
    let listener!: PasskeyListener;
    let number = 0;
    const open = new Map<number, (outcome: PasskeyResult | "withdrawn") => void>();
    const navigated = new Set<(session: string, event: unknown) => void>();
    const detached = new Set<(target: TargetRef) => void>();
    const trees = new Map<string, () => Promise<unknown>>();
    const workspaces = new Map<
      string,
      {
        sid: string;
        tabs: { activeTabId: string | undefined };
        targets: Map<string, TargetRef>;
        browser: { send(session: string): Promise<unknown>; isTemporary(tab: string): boolean };
      }
    >();
    const treeOf = (id: string, frame: Frame): unknown => ({
      frame: { id, securityOrigin: frame.origin },
      ...(frame.frames
        ? { childFrames: frame.frames.map((child, n) => treeOf(`${id}/${n}`, child)) }
        : {}),
    });
    const answers: unknown[] = [];
    const connection = relay.open(
      profile,
      {
        onSessionEvent: (method, callback) => {
          expect(method).toBe("Page.frameNavigated");
          navigated.add(callback as (session: string, event: unknown) => void);
          return () => navigated.delete(callback as (session: string, event: unknown) => void);
        },
        onDetached: (callback) => void detached.add(callback),
      },
      (events) => {
        listener = events;
        return {
          ready: Promise.resolve(),
          async answer(_kind, request, result) {
            answers.push(result);
            const finish = open.get(request);
            if (!finish) return "Error: Invalid requestId";
            // Chrome refuses what it cannot read.
            if ("responseJson" in result && !result.responseJson.includes('"response":'))
              return "Error: Invalid responseJson";
            open.delete(request);
            finish(result);
            return null;
          },
          close: () => {},
        };
      },
    );
    const target = (sid: string, ref: TargetRef, frame: Frame) => {
      workspaces.get(sid)!.targets.set(ref.targetId, ref);
      trees.set(ref.sessionId, async () => ({ frameTree: treeOf(ref.targetId, frame) }));
    };
    const browser = {
      workspaces,
      answers,
      connection,
      /** Opens a tab in front, for a session with a viewer unless said otherwise. */
      tab(sid: string, id: string, frame: Frame) {
        if (!workspaces.has(sid)) {
          workspaces.set(sid, {
            sid,
            tabs: { activeTabId: undefined },
            targets: new Map(),
            browser: {
              send: (session) => trees.get(session)!(),
              isTemporary: (tab) => tab.startsWith("temporary"),
            },
          });
          cards.set(sid, new Map());
          viewers.add(sid);
        }
        workspaces.get(sid)!.tabs.activeTabId = id;
        target(sid, { targetId: id, sessionId: `cdp-${id}`, type: "page" }, frame);
      },
      /** A frame in a process of its own. */
      frame(sid: string, id: string, parentTargetId: string, frame: Frame) {
        target(
          sid,
          { targetId: id, sessionId: `cdp-${id}`, type: "iframe", parentTargetId },
          frame,
        );
      },
      hang: (id: string) => trees.set(`cdp-${id}`, () => new Promise(() => {})),
      fail: (id: string) =>
        trees.set(`cdp-${id}`, () => Promise.reject(new Error("Target closed"))),
      /** A page calls navigator.credentials: what it gets, once it gets it. */
      ask(kind: "create" | "get", options: string) {
        const request = ++number;
        const page = { outcome: undefined as unknown };
        void new Promise((done) => open.set(request, done)).then((outcome) => {
          page.outcome = outcome;
        });
        listener.event({ request, kind, options });
        return Object.assign(page, {
          /** Chrome does not know the request any more, and has not said so. */
          vanish: () => open.delete(request),
          abort() {
            open.delete(request);
            listener.event({ canceled: request });
          },
        });
      },
      /** The page's document, or a frame's, is replaced by another. */
      navigate(id: string, frameId = id, event: Partial<{ parentId: string }> = {}) {
        for (const callback of navigated)
          callback(`cdp-${id}`, {
            frame: { id: frameId, ...event },
          } as unknown as FlatSessionEventMap["Page.frameNavigated"]);
      },
      closeTarget(sid: string, id: string) {
        const gone = workspaces.get(sid)!.targets.get(id)!;
        workspaces.get(sid)!.targets.delete(id);
        for (const callback of detached) callback(gone);
      },
      crash() {
        open.clear();
        listener.lost();
      },
    };
    browsers.set(profile, browser);
    return browser;
  }
  const openCards = (sid: string) => [...(cards.get(sid)?.values() ?? [])];
  /** The one card the session has open. */
  const card = (sid: string): Ask => {
    const open = openCards(sid);
    expect(open).toHaveLength(1);
    return open[0]!;
  };
  return {
    relay,
    chrome,
    viewers,
    shown: (sid: string) => shown.get(sid) ?? 0,
    cards: openCards,
    card,
    /** The person's answer to that card. */
    async press(sid: string, answer: unknown, id = card(sid).id): Promise<void> {
      relay.answer(sid, id, answer);
      await settle();
    },
  };
}

const PROFILE = { by: "profile" } satisfies PasskeyAnswer;
const responseOf = (page: { outcome: unknown }): string => {
  expect(page.outcome).toHaveProperty("responseJson");
  return (page.outcome as { responseJson: string }).responseJson;
};
const savedOf = (ask: PasskeyAsk) => (ask.kind === "get" ? ask.saved : undefined);

/** A profile with one session on claude.ai, and a passkey made there. */
async function withPasskey(keep = store) {
  const options = claude.create();
  const gate = gateway(keep);
  const browser = gate.chrome("default");
  browser.tab("s1", "T1", { origin: claude.origin });
  const page = browser.ask("create", options);
  await settle();
  await gate.press("s1", PROFILE);
  return { gate, browser, registered: checkRegistration(options, responseOf(page)) };
}

describe("a site that asks for a passkey", () => {
  it("gets one kept for the profile, and later signs the person in with it", async () => {
    const gate = gateway();
    const browser = gate.chrome("default");
    browser.tab("s1", "T1", { origin: claude.origin });
    const create = claude.create({ name: "me@example.com" });
    const creating = browser.ask("create", create);
    await settle();
    expect(gate.card("s1")).toEqual({
      t: "passkey-ask",
      id: expect.any(String) as string,
      tab: "T1",
      origin: "https://claude.ai",
      kind: "create",
      name: "me@example.com",
      savable: true,
      options: create,
    });
    expect(creating.outcome).toBeUndefined();
    await gate.press("s1", PROFILE);
    const { id, publicKey } = checkRegistration(create, responseOf(creating));
    expect(gate.cards("s1")).toEqual([]);
    expect(store.list("default")).toEqual([
      { id, site: "claude.ai", name: "me@example.com", createdAt: expect.any(Number) as number },
    ]);

    const get = claude.get();
    const signingIn = browser.ask("get", get);
    await settle();
    const card = gate.card("s1");
    expect(savedOf(card)).toEqual([{ id, name: "me@example.com" }]);
    await gate.press("s1", { by: "profile", credential: id });
    expect(checkAssertion(get, responseOf(signingIn), publicKey)).toMatchObject({
      id,
      user: "dXNlci0x",
    });
    expect(gate.cards("s1")).toEqual([]);
  });

  it("gets the device's own answer unchanged, and nothing is kept", async () => {
    const gate = gateway();
    const browser = gate.chrome("default");
    browser.tab("s1", "T1", { origin: claude.origin });
    const page = browser.ask("get", claude.get());
    await settle();
    const response = '{"id":"AQI","response":{"signature":"AA"} }';
    await gate.press("s1", { by: "device", response });
    expect(page.outcome).toEqual({ responseJson: response });
    expect(store.list("default")).toEqual([]);
  });

  it.each([
    ["the person declines", { error: "NotAllowedError" }, NOT_ALLOWED],
    ["the device has one already", { error: "InvalidStateError" }, ALREADY_THERE],
    ["the device's response is none", { by: "device", response: "{}" }, NOT_ALLOWED],
    ["the device's response is no JSON", { by: "device", response: "{" }, NOT_ALLOWED],
    ["the answer has another form", { by: "cloud" }, NOT_ALLOWED],
    ["the answer is nothing", undefined, NOT_ALLOWED],
    ["the error is one no site may see", { error: "SecurityError" }, NOT_ALLOWED],
    [
      "the answer picks a passkey to create",
      { by: "profile", credential: "A".repeat(43) },
      NOT_ALLOWED,
    ],
  ])("hears in Chrome's own words that %s", async (_, answer, error) => {
    const gate = gateway();
    const browser = gate.chrome("default");
    browser.tab("s1", "T1", { origin: claude.origin });
    const page = browser.ask("create", claude.create());
    await settle();
    await gate.press("s1", answer);
    expect(page.outcome).toEqual({ error });
    expect(gate.cards("s1")).toEqual([]);
    expect(store.list("default")).toEqual([]);
  });

  it.each<[string, object]>([
    ["no ES256", { pubKeyCredParams: [{ alg: -257 }] }],
    [
      "security keys alone",
      { authenticatorSelection: { authenticatorAttachment: "cross-platform" } },
    ],
  ])("is offered nothing kept for the profile when it takes %s", async (_, fields) => {
    const gate = gateway();
    const browser = gate.chrome("default");
    browser.tab("s1", "T1", { origin: claude.origin });
    const page = browser.ask("create", claude.create({ ...fields }));
    await settle();
    expect(gate.card("s1")).toMatchObject({ savable: false });
    await gate.press("s1", PROFILE);
    expect(page.outcome).toEqual({ error: NOT_ALLOWED });
    expect(store.list("default")).toEqual([]);
  });
});

describe("which saved passkeys fit", () => {
  it("one the site excludes is not made twice", async () => {
    const { gate, browser, registered } = await withPasskey();
    const page = browser.ask("create", claude.create({ exclude: ["AQI", registered.id] }));
    await settle();
    await gate.press("s1", PROFILE);
    expect(page.outcome).toEqual({ error: ALREADY_THERE });
    expect(store.list("default").map(({ id }) => id)).toEqual([registered.id]);
  });

  it("a site that names others is offered none, and takes none that was not offered", async () => {
    const { gate, browser, registered } = await withPasskey();
    const page = browser.ask("get", claude.get({ allow: ["AQI"] }));
    await settle();
    expect(savedOf(gate.card("s1"))).toEqual([]);
    await gate.press("s1", { by: "profile", credential: registered.id });
    expect(page.outcome).toEqual({ error: NOT_ALLOWED });

    const named = browser.ask("get", claude.get({ allow: ["AQI", registered.id] }));
    await settle();
    expect(savedOf(gate.card("s1"))).toEqual([{ id: registered.id, name: "me@example.com" }]);
    // Which of them the person means has to be said.
    await gate.press("s1", PROFILE);
    expect(named.outcome).toEqual({ error: NOT_ALLOWED });
  });

  it("never another site's or another profile's", async () => {
    const { gate, browser } = await withPasskey();
    const other = testSite("https://example.com");
    browser.tab("s1", "T2", { origin: other.origin });
    const page = browser.ask("get", other.get());
    await settle();
    expect(savedOf(gate.card("s1"))).toEqual([]);
    page.abort();

    const second = gate.chrome("p-0123456789");
    second.tab("s2", "T3", { origin: claude.origin });
    void second.ask("get", claude.get());
    await settle();
    expect(savedOf(gate.card("s2"))).toEqual([]);
  });

  it("not one that was deleted while the person was asked", async () => {
    const { gate, browser, registered } = await withPasskey();
    const page = browser.ask("get", claude.get());
    await settle();
    store.remove("default", registered.id);
    await gate.press("s1", { by: "profile", credential: registered.id });
    expect(page.outcome).toEqual({ error: NOT_ALLOWED });
  });

  it("not one sealed under another secret, which does not keep the account from a new one", async () => {
    const directory = await mkdtemp(join(tmpdir(), "passkey-relay-"));
    const file = join(directory, "passkeys.sqlite");
    try {
      const before = await createPasskeyStore({ file, key: randomBytes(32) });
      const { registered } = await withPasskey(before);
      before.close();
      const after = await createPasskeyStore({ file, key: randomBytes(32) });
      const gate = gateway(after);
      const browser = gate.chrome("default");
      browser.tab("s1", "T1", { origin: claude.origin });
      const signingIn = browser.ask("get", claude.get({ allow: [registered.id] }));
      await settle();
      expect(savedOf(gate.card("s1"))).toEqual([]);
      signingIn.abort();
      const options = claude.create({ exclude: [registered.id] });
      const creating = browser.ask("create", options);
      await settle();
      await gate.press("s1", PROFILE);
      const { id } = checkRegistration(options, responseOf(creating));
      expect(after.list("default").map((passkey) => passkey.id)).toEqual([id]);
      after.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("a new one takes the place of the same account's, once the site has it", async () => {
    const { gate, browser, registered } = await withPasskey();
    const other = claude.create({ user: "b3RoZXI", name: "other@example.com" });
    const creating = browser.ask("create", other);
    await settle();
    await gate.press("s1", PROFILE);
    const second = checkRegistration(other, responseOf(creating)).id;
    expect(
      store
        .list("default")
        .map(({ id }) => id)
        .sort(),
    ).toEqual([registered.id, second].sort());

    const again = claude.create();
    const renewing = browser.ask("create", again);
    await settle();
    await gate.press("s1", PROFILE);
    const third = checkRegistration(again, responseOf(renewing)).id;
    expect(
      store
        .list("default")
        .map(({ id }) => id)
        .sort(),
    ).toEqual([second, third].sort());
  });

  it("nothing is kept that the site did not get", async () => {
    const { gate, browser, registered } = await withPasskey();
    const page = browser.ask("create", claude.create());
    await settle();
    page.vanish();
    await gate.press("s1", PROFILE);
    expect(browser.answers).toHaveLength(3);
    expect(store.list("default").map((passkey) => passkey.id)).toEqual([registered.id]);
  });
});

describe("who is asked", () => {
  it.each<[string, (browser: ReturnType<ReturnType<typeof gateway>["chrome"]>) => void]>([
    ["no session is open", () => {}],
    ["the page is of another origin", (b) => b.tab("s1", "T1", { origin: "https://claude.com" })],
    // The extension does not hear of what a temporary tab asks: another page asked.
    ["only a temporary tab shows it", (b) => b.tab("s1", "temporary-1", { origin: claude.origin })],
    [
      "the page is in the background",
      (b) => {
        b.tab("s1", "T1", { origin: claude.origin, frames: [{ origin: claude.origin }] });
        b.frame("s1", "F1", "T1", { origin: claude.origin });
        b.tab("s1", "T2", { origin: "https://example.com" });
      },
    ],
  ])("nobody when %s: the site hears it at once", async (_, prepare) => {
    const gate = gateway();
    const browser = gate.chrome("default");
    prepare(browser);
    const page = browser.ask("get", claude.get());
    await settle();
    expect(page.outcome).toEqual({ error: NOT_ALLOWED });
    expect(gate.shown("s1")).toBe(0);
  });

  it("nobody when no viewer is connected", async () => {
    const gate = gateway();
    const browser = gate.chrome("default");
    browser.tab("s1", "T1", { origin: claude.origin });
    gate.viewers.delete("s1");
    const unseen = browser.ask("get", claude.get());
    await settle();
    expect(unseen.outcome).toEqual({ error: NOT_ALLOWED });
  });

  it.each<[string, (browser: ReturnType<ReturnType<typeof gateway>["chrome"]>) => void]>([
    [
      "in the page's own process",
      (b) =>
        b.tab("s1", "T1", {
          origin: "https://shop.example",
          frames: [{ origin: "https://ad.example" }, { origin: claude.origin }],
        }),
    ],
    [
      "in a process of its own, inside another one",
      (b) => {
        b.tab("s1", "T1", { origin: "https://shop.example" });
        b.frame("s1", "F1", "T1", { origin: "https://pay.example" });
        b.frame("s1", "F2", "F1", { origin: claude.origin });
      },
    ],
  ])(
    "the driver of the tab whose frame asks, %s; the site hears of the page",
    async (_, prepare) => {
      const { gate, browser, registered } = await withPasskey();
      prepare(browser);
      const options = claude.get({
        extensions: {
          remoteDesktopClientOverride: { origin: claude.origin, sameOriginWithAncestors: false },
        },
      });
      const page = browser.ask("get", options);
      await settle();
      expect(gate.card("s1")).toMatchObject({ tab: "T1", origin: claude.origin });
      await gate.press("s1", { by: "profile", credential: registered.id });
      checkAssertion(options, responseOf(page), registered.publicKey, "https://shop.example");
    },
  );

  it("of two sessions on one browser, the one that shows the site", async () => {
    const gate = gateway();
    const browser = gate.chrome("default");
    browser.tab("s1", "T1", { origin: "https://example.com" });
    browser.tab("s2", "T2", { origin: claude.origin });
    const page = browser.ask("get", claude.get());
    await settle();
    expect(gate.cards("s1")).toEqual([]);
    const { id } = gate.card("s2");
    // Another session knows the id and answers all the same.
    await gate.press("s1", { error: "NotAllowedError" }, id);
    expect(page.outcome).toBeUndefined();
    expect(gate.cards("s2")).toHaveLength(1);
    await gate.press("s2", { by: "device", response: '{"response":{}}' });
    expect(page.outcome).toEqual({ responseJson: '{"response":{}}' });
  });

  it("both when both show it: the first answer counts, and ends the other's card", async () => {
    const gate = gateway();
    const browser = gate.chrome("default");
    browser.tab("s1", "T1", { origin: claude.origin });
    browser.tab("s2", "T2", { origin: claude.origin });
    const page = browser.ask("get", claude.get());
    await settle();
    const { id } = gate.card("s1");
    expect(gate.card("s2")).toMatchObject({ id, tab: "T2" });
    await gate.press("s2", { by: "device", response: '{"response":{"by":2}}' });
    expect(gate.cards("s1")).toEqual([]);
    await gate.press("s1", { by: "device", response: '{"response":{"by":1}}' }, id);
    expect(page.outcome).toEqual({ responseJson: '{"response":{"by":2}}' });
    expect(browser.answers).toHaveLength(1);
  });

  it("nobody when the page went away meanwhile", async () => {
    const gate = gateway();
    const browser = gate.chrome("default");
    browser.tab("s1", "T1", { origin: claude.origin });
    browser.fail("T1");
    const page = browser.ask("get", claude.get());
    await settle();
    expect(page.outcome).toEqual({ error: NOT_ALLOWED });
  });

  it("at once, whatever another page of the browser is busy with", async () => {
    const gate = gateway();
    const browser = gate.chrome("default");
    browser.tab("s1", "T1", { origin: "https://example.com" });
    browser.hang("T1");
    browser.tab("s2", "T2", { origin: claude.origin });
    void browser.ask("get", claude.get());
    await settle();
    expect(gate.cards("s2")).toHaveLength(1);
  });
});

describe("a card", () => {
  async function asked() {
    const gate = gateway();
    const browser = gate.chrome("default");
    browser.tab("s1", "T1", { origin: claude.origin });
    const page = browser.ask("create", claude.create({ timeout: 180_000 }));
    await settle();
    return { gate, browser, page, card: gate.card("s1") };
  }

  it("waits for a viewer that left, which gets it again when it is back", async () => {
    const { gate, page, card } = await asked();
    gate.viewers.delete("s1");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.outcome).toBeUndefined();
    gate.viewers.add("s1");
    gate.relay.resend("s2");
    expect(gate.shown("s1")).toBe(1);
    gate.relay.resend("s1");
    expect(gate.shown("s1")).toBe(2);
    expect(gate.card("s1")).toEqual(card);
    await gate.press("s1", PROFILE);
    expect(store.list("default")).toHaveLength(1);
    expect(page.outcome).toHaveProperty("responseJson");
    gate.relay.resend("s1");
    expect(gate.cards("s1")).toEqual([]);
  });

  it("goes when the site's time is over, with or without a viewer", async () => {
    const { gate, browser, page, card } = await asked();
    await vi.advanceTimersByTimeAsync(179_999);
    expect(page.outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(page.outcome).toEqual({ error: NOT_ALLOWED });
    expect(gate.cards("s1")).toEqual([]);
    await gate.press("s1", PROFILE, card.id);
    expect(browser.answers).toHaveLength(1);
    expect(store.list("default")).toEqual([]);
  });

  it("is answered once, however often the person presses", async () => {
    const { gate, browser, card } = await asked();
    gate.relay.answer("s1", card.id, PROFILE);
    gate.relay.answer("s1", card.id, PROFILE);
    gate.relay.answer("s1", card.id, { error: "NotAllowedError" });
    await settle();
    // Nor is it answered again when the site's time is over.
    await vi.advanceTimersByTimeAsync(180_000);
    expect(browser.answers).toHaveLength(1);
    expect(store.list("default")).toHaveLength(1);
  });

  it("goes when the page withdraws its request", async () => {
    const { gate, browser, page } = await asked();
    page.abort();
    expect(gate.cards("s1")).toEqual([]);
    expect(browser.answers).toEqual([]);

    // Withdrawn before it was found out whom to ask, it is never shown.
    const early = browser.ask("get", claude.get());
    early.abort();
    await settle();
    expect(gate.shown("s1")).toBe(1);
  });

  it.each<[string, (browser: ReturnType<ReturnType<typeof gateway>["chrome"]>) => void]>([
    ["the page navigates", (b) => b.navigate("T1")],
    ["the tab closes", (b) => b.closeTarget("s1", "T1")],
  ])("goes when %s, and Chrome is told", async (_, leave) => {
    const { gate, browser, page } = await asked();
    leave(browser);
    await settle();
    expect(gate.cards("s1")).toEqual([]);
    expect(page.outcome).toEqual({ error: NOT_ALLOWED });
  });

  it("stays while another frame or tab navigates, and goes with the frame that asked", async () => {
    const gate = gateway();
    const browser = gate.chrome("default");
    browser.tab("s1", "T0", { origin: claude.origin });
    browser.tab("s1", "T1", {
      origin: "https://shop.example",
      frames: [{ origin: "https://ad.example" }, { origin: claude.origin }],
    });
    browser.ask("get", claude.get());
    await settle();
    browser.navigate("T0");
    browser.closeTarget("s1", "T0");
    browser.navigate("T1", "T1/0", { parentId: "T1" });
    expect(gate.cards("s1")).toHaveLength(1);
    browser.navigate("T1", "T1/1", { parentId: "T1" });
    expect(gate.cards("s1")).toEqual([]);

    browser.ask("get", claude.get());
    await settle();
    expect(gate.cards("s1")).toHaveLength(1);
    browser.navigate("T1");
    expect(gate.cards("s1")).toEqual([]);
  });

  it("goes only from the session whose page left, while another still shows the site", async () => {
    const gate = gateway();
    const browser = gate.chrome("default");
    browser.tab("s1", "T1", { origin: claude.origin });
    browser.tab("s2", "T2", { origin: claude.origin });
    const page = browser.ask("get", claude.get());
    await settle();
    browser.navigate("T1");
    expect(gate.cards("s1")).toEqual([]);
    expect(gate.cards("s2")).toHaveLength(1);
    expect(page.outcome).toBeUndefined();
    browser.navigate("T2");
    await settle();
    expect(page.outcome).toEqual({ error: NOT_ALLOWED });
  });

  it("goes with its browser, as when the profile is deleted: nothing is kept for it any more", async () => {
    const { gate, browser, card } = await asked();
    browser.connection.close();
    store.removeProfile("default");
    expect(gate.cards("s1")).toEqual([]);
    await gate.press("s1", PROFILE, card.id);
    expect(store.list("default")).toEqual([]);
    expect(browser.answers).toEqual([]);
    // The profile's next browser starts anew; Chrome numbers its requests from the beginning.
    const next = gate.chrome("default");
    next.tab("s1", "T1", { origin: claude.origin });
    const page = next.ask("create", claude.create());
    await settle();
    await gate.press("s1", PROFILE);
    expect(page.outcome).toHaveProperty("responseJson");
  });

  it("goes when the extension crashed, and the page can ask again", async () => {
    const { gate, browser } = await asked();
    browser.crash();
    expect(gate.cards("s1")).toEqual([]);
    expect(browser.answers).toEqual([]);
    void browser.ask("get", claude.get());
    await settle();
    expect(gate.cards("s1")).toHaveLength(1);
  });

  it("of one profile is not touched by what happens in another", async () => {
    const { gate } = await asked();
    const other = gate.chrome("p-0123456789");
    other.tab("s2", "T1", { origin: claude.origin });
    other.navigate("T1");
    other.crash();
    other.connection.close();
    expect(gate.cards("s1")).toHaveLength(1);
  });
});
