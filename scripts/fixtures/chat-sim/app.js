/**
 * The site: which page an address is, and what a message that is sent does. See index.html for the
 * pages, for what the address may say, and for what all this is like and is not.
 */
import { mountComposer } from "./composer.js";
import { mountConversation } from "./conversation.js";

const params = new URLSearchParams(location.search);
const number = (name, otherwise) => Number(params.get(name) ?? otherwise);
/** The page decides by the device: a finger has a keyboard without Shift. */
const isPhone = matchMedia("(pointer: coarse)").matches;
const options = {
  messages: number("messages", 40),
  speed: number("speed", 25),
  clear: number("clear", 0),
  trip: number("trip", 70),
  think: number("think", 600),
  work: number("work", 90),
  focus: params.has("focus") ? params.get("focus") === "1" : !isPhone,
  layout: params.get("layout") ?? "class",
  refuse: params.get("refuse") === "1",
  mount: number("mount", 0),
  lang: params.get("lang") ?? "en",
  near: number("near", 0),
  wrapped: params.get("wrapped") === "1",
};

/** The colours of code are the page's own, not the style sheet's. */
const colours = new CSSStyleSheet();
colours.replaceSync(`
  .keyword { color: #8b3fb5 }
  .string { color: #1d7a46 }
  .comment { color: #7a8580; font-style: italic }`);
document.adoptedStyleSheets = [...document.adoptedStyleSheets, colours];

const main = document.querySelector("main");
/** What the page has been sent, for who watches it. */
window.sentMessages = [];
/** The page in view: its conversation and its composer. */
let page;

/** What was said in a conversation, kept for a reload. */
const saidIn = (path) => JSON.parse(sessionStorage.getItem(path)) ?? [];
const keep = (path, entry) =>
  sessionStorage.setItem(path, JSON.stringify([...saidIn(path), entry]));

function show() {
  const path = location.pathname;
  const isCode = path.startsWith("/code");
  const isNew = path === "/code" || path === "/chat";
  const name = isCode ? (isNew ? "coding-start" : "coding") : isNew ? "chat-start" : "chat";
  page?.composer.unmount();
  page?.conversation?.unmount();
  main.className = name;
  main.innerHTML = `
    <header>${isNew ? "New" : "Watering the garden"}</header>
    <div class="middle">${isNew ? "<h1>What shall we grow today?</h1>" : ""}</div>
    <div class="dock"></div>
    <aside><p>Plan</p><p>1. Read the sensors</p><p>2. Write the pump's rule</p></aside>`;
  const dock = main.querySelector(".dock");
  // One that began here has nothing but what was said in it.
  const began = path.includes("/new-");
  const conversation = isNew
    ? null
    : mountConversation(main.querySelector(".middle"), {
        kind: isCode ? "coding" : "chat",
        messages: began ? 0 : options.messages,
        said: saidIn(path),
        lang: options.lang,
        near: options.near,
        wrapped: options.wrapped,
      });
  const composer = mountComposer(dock, {
    kind: !isCode ? "chat" : isNew ? "start" : "coding",
    layout: options.layout,
    // Two devices of a test have one storage.
    draft: `draft ${path}${isPhone ? " on a phone" : ""}`,
    hint: isNew ? "Write something to begin" : "Write a reply",
    enterBreaks: isPhone,
    onSend: send,
    onStop: () => page.stop?.abort(),
    onLines: work,
  });
  // The conversation ends above the composer, however high that is.
  new ResizeObserver(() => main.style.setProperty("--dock", `${dock.offsetHeight}px`)).observe(
    dock,
  );
  page = { path, conversation, composer, stop: null };
  document.documentElement.dataset.page = name;
  if (!isPhone) composer.view.focus();
}

/** What the page does once its composer has another height: nothing else goes on in it meanwhile. */
function work() {
  setTimeout(() => {
    for (const end = performance.now() + options.work; performance.now() < end;);
  });
}

const delay = (ms) => new Promise((done) => setTimeout(done, ms));

/** Takes the message; how long its text stays in the field, null when that field is gone. */
function send(text) {
  if (options.refuse) return Infinity;
  window.sentMessages.push(text);
  if (page.conversation === null) {
    // The first message makes the conversation: another address and another composer, in this document.
    const path = `${page.path}/new-${Date.now().toString(36)}${location.search}`;
    const begin = () => {
      history.pushState(null, "", path);
      show();
      goOn(text);
    };
    if (options.mount === 0) begin();
    else {
      page.composer.unmount();
      page = null;
      setTimeout(begin, options.mount);
    }
    return null;
  }
  goOn(text);
  return options.clear;
}
function goOn(text) {
  if (options.focus) page.composer.view.focus();
  void converse(page, text);
}

async function converse(page, text) {
  await delay(options.trip);
  page.conversation.ask(text);
  keep(page.path, { by: "person", text });
  // A message sent while an answer is written goes along with it.
  if (page.stop) return;
  page.stop = new AbortController();
  page.composer.answering(true);
  const answer = `You wrote ${text.length} letters, which is a good beginning.`;
  await delay(options.think);
  await page.conversation.answer(answer, options.speed, page.stop.signal);
  keep(page.path, { by: "model", text: answer });
  page.stop = null;
  page.composer.answering(false);
}

addEventListener("popstate", show);
show();
/** For who drives the page: its view of the editor, and the text in it. */
window.sim = {
  options,
  get composer() {
    return page.composer;
  },
  get conversation() {
    return page.conversation;
  },
};
