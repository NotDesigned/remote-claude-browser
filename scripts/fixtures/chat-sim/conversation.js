/**
 * The conversation: a box that scrolls, with the turns in it, all made up here from a few words. The
 * header and the composer lie over its ends. In a coding one a question sticks to the top while its
 * answer goes by under it, blurred.
 *
 * An answer comes word by word, as markdown does: a paragraph's text grows, a list gets items, a line
 * of code gets its colours when it is whole, a table its cells. The view follows the end while the
 * reader is there, and stays where it is as soon as they are not.
 */
const WORDS =
  "the garden keeps a list of seeds and each bed asks for water when its soil is dry so a pump runs until the sensor says enough".split(
    " ",
  );
/** As people write who put no spaces between their words. */
const CHINESE =
  "花园里的每一块地都有自己的传感器土壤干了水泵就会打开直到湿度够了才停下来昨天夜里下过雨所以今天早上只浇了两次如果风太大喷头会先等一会儿再继续番茄和豆角要的水不一样多记录都写在同一个文件里方便以后对照";
const CODE = `// Water every bed that is dry.
const LIMIT = 0.35;
export async function water(beds) {
  for (const bed of beds) {
    if (bed.moisture > LIMIT) continue;
    await pump.run(bed.id, { litres: 2 });
    console.log("watered", bed.name);
  }
}`.split("\n");

let chinese = false;
let seed = 7;
const random = (below) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return Math.floor((seed / 2147483648) * below);
};
const phrase = (count) =>
  Array.from({ length: count }, () => WORDS[random(WORDS.length)]).join(" ");
const sentence = (count) =>
  `${phrase(count)} **${phrase(2)}** ${phrase(3)} \`${phrase(1)}\` ${phrase(4)}.`;

const signs = (count) => {
  const from = random(CHINESE.length - count);
  return CHINESE.slice(from, from + count);
};
/** Clauses with a comma between them, some of them with a word or a number of another script. */
const clauses = (count) =>
  Array.from({ length: count }, () =>
    random(4) === 0 ? `${signs(4)} ${phrase(1)} ${signs(5)}` : signs(8 + random(12)),
  ).join("，") + "。";

/** The blocks of an answer that begins with this line. */
const answer = (first) => (chinese ? inChinese(first) : inEnglish(first));
/** A heading, and under it a list or a few lines of code with a word about them, as people ask for. */
const section = () =>
  random(2) === 0
    ? [
        { tag: "h3", text: signs(5 + random(4)) },
        {
          tag: "ul",
          items: Array.from(
            { length: 2 + random(3) },
            () => `**${signs(6 + random(4))}：**${clauses(2 + random(3))}`,
          ),
        },
        { tag: "p", text: clauses(3 + random(4)) },
      ]
    : [
        { tag: "h3", text: signs(5 + random(4)) },
        { tag: "p", text: clauses(1 + random(3)) },
        { tag: "pre", lines: CODE.slice(0, 7 + random(3)) },
      ];
const inChinese = (first) => [
  { tag: "p", text: first },
  ...Array.from({ length: 4 + random(4) }, section).flat(),
  { tag: "p", text: clauses(3) },
];
const inEnglish = (first) => [
  { tag: "p", text: first },
  { tag: "p", text: sentence(18 + random(20)) },
  { tag: "ul", items: Array.from({ length: 2 + random(3) }, () => sentence(5)) },
  { tag: "pre", lines: CODE.slice(0, 5 + random(5)) },
  { tag: "p", text: sentence(10 + random(12)) },
  {
    tag: "table",
    rows: [["Bed", "Soil", "Litres"]].concat(
      Array.from({ length: 3 }, () => [phrase(2), phrase(1), `${random(9)}`]),
    ),
  },
  { tag: "p", text: sentence(14) },
];

const add = (parent, tag, className = "") => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  return parent.appendChild(element);
};

/** Writes text with its **bold** and `code`, and stops after each word. */
function* writeText(parent, text) {
  for (const piece of text.split(/(\*\*[^*]+\*\*|`[^`]+`)/)) {
    const mark = { "*": "strong", "`": "code" }[piece[0]];
    const into = mark ? add(parent, mark) : parent;
    const node = into.appendChild(document.createTextNode(""));
    for (const word of piece.replace(/^(\*\*|`)|(\*\*|`)$/g, "").split(/(?<= )/)) {
      node.appendData(word);
      yield;
    }
  }
}
/** The colours of one line of code. */
const colour = (line) =>
  line
    .split(/(\/\/.*|"[^"]*"|\b(?:const|export|async|function|for|of|if|continue|await)\b)/)
    .map((piece, index) => {
      if (index % 2 === 0) return document.createTextNode(piece);
      const token = document.createElement("span");
      token.className = { "/": "comment", '"': "string" }[piece[0]] ?? "keyword";
      token.textContent = piece;
      return token;
    });
/** Writes one block of an answer, and stops after each word. */
function* writeBlock(turn, { tag, text, items, lines, rows }) {
  const block = add(turn, tag);
  if (text) yield* writeText(block, text);
  for (const item of items ?? []) yield* writeText(add(block, "li"), item);
  if (lines) {
    const code = add(block, "code");
    for (const line of lines) {
      const row = add(code, "div", "line");
      yield* writeText(row, line);
      row.replaceChildren(...colour(line));
    }
  }
  for (const cells of rows ?? []) {
    const row = add(block, "tr");
    for (const cell of cells) yield* writeText(add(row, "td"), cell);
  }
}

/**
 * Mounts a conversation in `place`; `messages`: how many turns are there already; `said`: these after
 * them; `lang`: "zh" for answers in Chinese; `near`: only what is no further than so many pixels from the
 * view is in the page, with an empty box as high as the rest, or as that is supposed to be;
 * `wrapped`: the turns are in something without a box of its own.
 */
export function mountConversation(place, { messages, said, kind, lang, near, wrapped }) {
  chinese = lang === "zh";
  const scroller = add(place, "div", "scroller");
  scroller.setAttribute("tabindex", "-1");
  const thread = add(wrapped ? add(scroller, "div", "wrapped") : scroller, "div", "thread");
  const toEnd = add(place, "button", "to-end");
  toEnd.setAttribute("aria-label", "To the end");
  toEnd.hidden = true;

  /** What was asked, and the answers to it: the question sticks to the top no longer than those go on. */
  let exchange = thread;
  const question = (text) => {
    if (kind === "coding") exchange = add(thread, "div", "exchange");
    const turn = add(exchange, "div", "turn asked");
    if (kind === "coding") add(turn, "div", "veil");
    const said = add(turn, "div", "said");
    // As typed: each line of it one of its own.
    for (const line of text.split("\n")) add(said, "p").textContent = line;
    return turn;
  };
  function* reply(text) {
    const turn = add(exchange, "div", "turn answered");
    if (kind === "coding") add(turn, "div", "tool").textContent = `Read ${1 + random(9)} files`;
    for (const block of answer(text)) yield* writeBlock(turn, block);
    add(turn, "div", "tools").innerHTML = "<button>Copy</button><button>Again</button>";
  }
  const whole = (steps) => Array.from(steps);
  for (let turn = 0; turn < messages; turn++)
    if (turn % 2 === 0) question(chinese ? clauses(1) : phrase(4 + random(20)));
    else whole(reply(chinese ? clauses(3) : sentence(12)));
  for (const { by, text } of said)
    if (by === "person") question(text);
    else whole(reply(text));

  // ------------------------------------------------------------------ what is far leaves the page
  if (near > 0) {
    const SUPPOSED = 900;
    const far = new Map();
    const look = () => {
      const { top, bottom } = scroller.getBoundingClientRect();
      for (const one of thread.children) {
        const box = one.getBoundingClientRect();
        const isNear = box.bottom > top - near && box.top < bottom + near;
        if (isNear && far.has(one)) {
          one.replaceChildren(...far.get(one));
          one.style.height = "";
          far.delete(one);
        } else if (!isNear && !far.has(one) && one !== exchange) {
          far.set(one, [...one.childNodes]);
          one.style.height = `${one.dataset.seen ? box.height : SUPPOSED}px`;
          one.replaceChildren();
        }
        if (isNear) one.dataset.seen = "";
      }
    };
    scroller.addEventListener("scroll", look);
    requestAnimationFrame(look);
  }

  // ------------------------------------------------------------------ the end is followed
  let isAtEnd = true;
  let last = 0;
  /** How far the end is under the view. */
  const below = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
  const goToEnd = () => (scroller.scrollTop = scroller.scrollHeight);
  scroller.addEventListener("scroll", () => {
    const top = scroller.scrollTop;
    // An answer that grows leaves the end further down, a reader goes up.
    if (below() < 24) isAtEnd = true;
    else if (top < last) isAtEnd = false;
    last = top;
    toEnd.hidden = isAtEnd;
  });
  toEnd.addEventListener("click", goToEnd);
  const following = new ResizeObserver(() => isAtEnd && goToEnd());
  following.observe(thread, { box: "border-box" });
  goToEnd();

  return {
    below,
    ask(text) {
      question(text);
      goToEnd();
    },
    /** Writes an answer at so many words a second, until `signal` says stop. */
    async answer(text, wordsPerSecond, signal) {
      const steps = reply(text);
      const start = performance.now();
      for (let written = 0; !signal.aborted;) {
        const due = ((performance.now() - start) / 1000) * wordsPerSecond;
        for (; written <= due; written++) if (steps.next().done) return;
        await new Promise((frame) => setTimeout(frame, 1000 / wordsPerSecond));
      }
    },
    unmount: () => following.disconnect(),
  };
}
