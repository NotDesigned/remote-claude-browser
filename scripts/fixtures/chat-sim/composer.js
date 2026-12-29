/**
 * The composer: a card with the editor, the buttons beside or under it, and a line of facts below.
 *
 * With one line of text the coding conversation's is one row: plus, the text, dictate, send. With a
 * second one, by Enter or because the text wraps, three boxes round the editor change their classes
 * (`words`, `backdrop`, `controls`): the text gets the whole width and the buttons a row of their own.
 * They do in one step, unless `layout` is "eased", and no node moves, unless it is "move".
 *
 * Whether there is a second line, an invisible copy of the text says, as wide as the row's: so the
 * text that has the whole width does not go back into the row because it fits in one line now.
 */
import { beforeCaret, clear, mountEditor, replaceBeforeCaret, textOf } from "./editor.js";

/** The button that starts a spoken conversation comes on its own, so long after the page. */
const VOICE_COMES_MS = 1000;
const DRAFT_SAVED_MS = 300;

const COMMANDS = [
  ["compact", "Keep what matters of this conversation"],
  ["context", "Show what the model has in view"],
  ["review", "Read the changes and say what is wrong"],
  ["remember", "Write something down for the next time"],
];

const icon = (path) => `<svg viewBox="0 0 20 20" aria-hidden="true"><path d="${path}" /></svg>`;
const button = (name, label, path, type = "button") =>
  `<button type="${type}" class="round ${name}" aria-label="${label}">${icon(path)}</button>`;
const PLUS = button("plus", "Add", "M10 4v12M4 10h12");
const DICTATE = button("dictate", "Dictate", "M10 3v8M6 9a4 4 0 0 0 8 0M10 13v4");
const SEND = button("send", "Send message", "M10 16V4M5 9l5-5 5 5", "submit");
const STOP = button("stop", "Stop", "M6 6h8v8H6z");
const VOICE = button("voice", "Use voice", "M4 8v4M8 5v10M12 7v6M16 8v4");

const html = (hint) => `
  <div class="menu" role="listbox" aria-label="Commands" hidden></div>
  <form class="card">
    <input class="files" type="file" multiple hidden>
    <ul class="attached"></ul>
    <div class="inner">
      <div class="above"></div>
      <div class="beside">
        <div class="words tall">
          <div class="flow">
            <span class="hint">${hint}</span>
            <div class="window"><div class="holder"></div></div>
            <div class="backdrop tall"></div>
          </div>
        </div>
      </div>
      <div class="behind" aria-hidden="true"><div class="copy"></div></div>
      <div class="controls row">
        <div class="leading">${PLUS}</div>
        <div class="trailing">${DICTATE}<div class="seat">${SEND}${STOP}</div></div>
      </div>
    </div>
  </form>
  <div class="facts"><span>garden-app</span><span>main</span><span class="model">Finch 2</span></div>`;

/**
 * Puts a composer into `place`. `kind`: "chat", "start" (two lines high at least) or "coding" (one row
 * with one line). `draft`: where its text is kept over a reload. `onSend(text)` says how long the text
 * stays in the field, for ever if it is not taken, or null when the field is gone. `onLines()`: the text
 * has more lines, or fewer.
 */
export function mountComposer(place, options) {
  const { kind, layout, draft, hint, enterBreaks, onSend, onStop, onLines } = options;
  const root = document.createElement("div");
  root.className = `composer ${kind} ${layout}`;
  root.innerHTML = html(hint);
  place.replaceChildren(root);
  const part = (name) => root.querySelector(`.${name}`);
  const [words, backdrop, controls, copy] = ["words", "backdrop", "controls", "copy"].map(part);
  part("send").id = "send";

  // ------------------------------------------------------------------ one row, or the whole width
  let isTall = true;
  let lines = 1;
  const layOut = (text) => {
    // A line that is empty yet is as high as another.
    copy.textContent = `${text}\u200b`;
    const had = lines;
    lines = Math.round(copy.offsetHeight / parseFloat(getComputedStyle(copy).lineHeight));
    if (lines !== had) onLines();
    const wantsTall = kind !== "coding" || lines > 1;
    if (wantsTall === isTall) return;
    isTall = wantsTall;
    if (layout === "eased") requestAnimationFrame(changeLayout);
    else changeLayout();
  };
  const changeLayout = () => {
    words.className = isTall ? "words tall" : "words slim";
    backdrop.className = isTall ? "backdrop tall" : "backdrop slim";
    controls.className = isTall ? "controls row" : "controls inline";
    if (layout !== "move") return;
    const hadFocus = view.hasFocus();
    part(isTall ? "above" : "beside").append(words);
    if (hadFocus) view.focus();
  };

  // ------------------------------------------------------------------ the buttons
  let isAnswering = false;
  /** Shows one button of the seat; the others fade out under it. */
  const seat = (text) => {
    const hasText = text.trim() !== "";
    // A chat's message waits for the answer. The coding conversation takes it along.
    const canSend = hasText && (kind === "coding" || !isAnswering);
    const shown = canSend ? "send" : isAnswering ? "stop" : part("voice") ? "voice" : "send";
    for (const each of part("seat").children) each.inert = !each.classList.contains(shown);
    part("send").disabled = !canSend;
  };
  if (kind === "chat")
    setTimeout(() => {
      part("seat").insertAdjacentHTML("beforeend", VOICE);
      seat(textOf(view));
    }, VOICE_COMES_MS);

  // ------------------------------------------------------------------ the pictures that go with it
  part("plus").addEventListener("click", () => part("files").click());
  part("files").addEventListener("change", ({ target }) => {
    for (const file of target.files) {
      const picture = part("attached").appendChild(document.createElement("li"));
      picture.append(
        Object.assign(new Image(), { src: URL.createObjectURL(file), alt: file.name }),
      );
    }
    target.value = "";
  });

  // ------------------------------------------------------------------ the menu of commands
  const menu = part("menu");
  let active = 0;
  /** The line for which Escape closed it. */
  let closedFor = null;
  const found = () => {
    const [, typed] = /^\/(\w*)$/.exec(beforeCaret(view)) ?? [];
    return typed === undefined ? [] : COMMANDS.filter(([name]) => name.startsWith(typed));
  };
  const showMenu = () => {
    const commands = beforeCaret(view) === closedFor ? [] : found();
    if (commands.length === 0 || menu.hidden) active = 0;
    if (found().length === 0) closedFor = null;
    menu.hidden = commands.length === 0;
    menu.innerHTML = commands
      .map(
        ([name, what], index) =>
          `<div role="option" aria-selected="${index === active}"><b>/${name}</b> ${what}</div>`,
      )
      .join("");
  };
  const pick = (index) => {
    replaceBeforeCaret(view, `/${found()[index][0]} `);
    view.focus();
  };
  menu.addEventListener("mousedown", (event) => event.preventDefault());
  menu.addEventListener("click", ({ target }) =>
    pick([...menu.children].indexOf(target.closest("[role=option]"))),
  );
  const menuKeys = {
    ArrowDown: () => (active = (active + 1) % menu.children.length),
    ArrowUp: () => (active = (active + menu.children.length - 1) % menu.children.length),
    Escape: () => (closedFor = beforeCaret(view)),
    Enter: () => pick(active),
    Tab: () => pick(active),
  };
  const onKey = ({ key }) => {
    if (menu.hidden || !Object.hasOwn(menuKeys, key)) return false;
    menuKeys[key]();
    showMenu();
    return true;
  };

  // ------------------------------------------------------------------ the text
  const show = (text) => {
    // A chat's hint is the editor's own (editor.js), the others' lies under the text.
    part("hint").classList.toggle("gone", kind === "chat" || text !== "");
    layOut(text);
    seat(text);
  };
  const saveDraft = () => {
    if (textOf(view) === "") localStorage.removeItem(draft);
    else localStorage.setItem(draft, JSON.stringify(view.state.doc));
  };
  let saving;
  const onChange = () => {
    const text = textOf(view);
    show(text);
    showMenu();
    clearTimeout(saving);
    saving = setTimeout(saveDraft, DRAFT_SAVED_MS);
  };
  const send = () => {
    // Without the empty line under a code block.
    const text = textOf(view).trimEnd();
    if (text.trim() === "" || part("send").disabled) return;
    const clearsIn = onSend(text);
    if (clearsIn === null) localStorage.removeItem(draft);
    else if (clearsIn === 0) clear(view);
    else if (clearsIn !== Infinity) setTimeout(() => clear(view), clearsIn);
  };
  part("card").addEventListener("submit", (event) => {
    event.preventDefault();
    send();
  });
  part("stop").addEventListener("click", () => onStop());

  const view = mountEditor(part("holder"), {
    doc: JSON.parse(localStorage.getItem(draft)),
    label: hint,
    hint: kind === "chat" ? hint : "",
    enterBreaks,
    onKey,
    onChange,
    onSend: send,
  });
  show(textOf(view));
  return {
    view,
    text: () => textOf(view),
    answering(on) {
      isAnswering = on;
      seat(textOf(view));
    },
    unmount() {
      clearTimeout(saving);
      view.destroy();
    },
  };
}
