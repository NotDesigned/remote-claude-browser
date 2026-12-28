/**
 * The composer's editor: the real ProseMirror (../prosemirror-composer.js has its parts), with what a
 * chat's editor puts on top of it. Which key breaks a line and which sends, the caller says.
 */
const {
  Decoration,
  DecorationSet,
  EditorState,
  EditorView,
  InputRule,
  Plugin,
  Schema,
  TextSelection,
  addListNodes,
  baseKeymap,
  basicSchema,
  chainCommands,
  createParagraphNear,
  history,
  inputRules,
  keymap,
  liftEmptyBlock,
  newlineInCode,
  redo,
  splitBlock,
  splitListItem,
  undo,
  wrappingInputRule,
} = PMComposer.parts;

const nodes = basicSchema.spec.nodes.update("code_block", {
  ...basicSchema.spec.nodes.get("code_block"),
  toDOM: () => ["div", ["pre", ["code", ["div", 0]]]],
});
const schema = new Schema({
  nodes: addListNodes(nodes, "paragraph block*", "block"),
  marks: basicSchema.spec.marks,
});
const { bullet_list, ordered_list, list_item, code_block, hard_break, paragraph } = schema.nodes;

/** What is typed becomes something else as its last character comes. */
const rules = inputRules({
  rules: [
    wrappingInputRule(/^\s*[-+*]\s$/, bullet_list),
    wrappingInputRule(/^(\d+)\.\s$/, ordered_list, ([, order]) => ({ order: Number(order) })),
    marked(/\*\*([^*]+)\*\*$/, schema.marks.strong),
    marked(/`([^`]+)`$/, schema.marks.code),
  ],
});
function marked(pattern, mark) {
  return new InputRule(pattern, (state, [, text], start, end) =>
    state.tr.replaceWith(start, end, schema.text(text, [mark.create()])).removeStoredMark(mark),
  );
}

/** Enter after "```" makes a code block of the line, and "```js" one of that language. */
const openCode = (state, dispatch) => {
  const { $from, empty } = state.selection;
  const line = $from.parent;
  const isAtEnd = empty && $from.parentOffset === line.content.size;
  if (line.type !== paragraph || !isAtEnd || !/^```\w*$/.test(line.textContent)) return false;
  const [start, end] = [$from.start(), $from.end()];
  dispatch?.(state.tr.delete(start, end).setBlockType(start, start, code_block).scrollIntoView());
  return true;
};
/** Under a code block there is a paragraph at all times: nobody could go on after it otherwise. */
const paragraphUnderCode = new Plugin({
  appendTransaction(_changes, _before, { doc, tr }) {
    if (doc.lastChild.type !== code_block) return null;
    return tr.insert(doc.content.size, paragraph.create());
  },
});
/** Enter in the second empty line at the end of a code block goes on under it. */
const leaveCode = (state, dispatch) => {
  const { $from, empty } = state.selection;
  const code = $from.parent;
  const isAtEnd = empty && $from.parentOffset === code.content.size;
  if (code.type !== code_block || !isAtEnd || !code.textContent.endsWith("\n\n")) return false;
  const change = state.tr.delete($from.pos - 2, $from.pos);
  const under = change.selection.$from.after();
  dispatch?.(change.setSelection(TextSelection.create(change.doc, under + 1)).scrollIntoView());
  return true;
};
/** A new paragraph; in a list the next item, or out of it from an empty one; in code a new line. */
const breakLine = chainCommands(
  openCode,
  leaveCode,
  newlineInCode,
  splitListItem(list_item),
  createParagraphNear,
  liftEmptyBlock,
  splitBlock,
);
const breakInside = (state, dispatch) => {
  dispatch?.(state.tr.replaceSelectionWith(hard_break.create()).scrollIntoView());
  return true;
};

/** The first paragraph of an empty editor says so, and carries the text that its style shows. */
const placeholder = (text) =>
  new Plugin({
    props: {
      decorations({ doc }) {
        const first = doc.firstChild;
        if (doc.childCount > 1 || first.type !== paragraph || first.content.size > 0) return null;
        const says = { class: "is-empty", "data-placeholder": text };
        return DecorationSet.create(doc, [Decoration.node(0, first.nodeSize, says)]);
      },
    },
  });

/**
 * Mounts an editor in `place`. `onKey` gets each key first and says whether it took it (a menu);
 * `onChange` hears of each change of the text, before the browser draws it.
 */
export function mountEditor(place, options) {
  const { doc, label, hint, enterBreaks, onKey, onChange, onSend } = options;
  const send = () => {
    onSend();
    return true;
  };
  const kept = doc && schema.nodeFromJSON(doc);
  const view = new EditorView(place, {
    state: EditorState.create({
      schema,
      doc: kept,
      selection: kept && TextSelection.atEnd(kept),
      plugins: [
        new Plugin({ props: { handleKeyDown: (_, event) => onKey(event) } }),
        rules,
        paragraphUnderCode,
        keymap({
          Enter: enterBreaks ? breakLine : send,
          "Shift-Enter": enterBreaks ? breakInside : breakLine,
          "Mod-Enter": send,
          "Mod-z": undo,
          "Mod-y": redo,
          "Shift-Mod-z": redo,
        }),
        keymap(baseKeymap),
        history(),
        ...(hint ? [placeholder(hint)] : []),
      ],
    }),
    attributes: { id: "composer", role: "textbox", "aria-label": label, "aria-multiline": "true" },
    dispatchTransaction(change) {
      view.updateState(view.state.apply(change));
      if (change.docChanged) onChange();
    },
  });
  return view;
}

/** The text of the editor, each block and each break a line. */
export const textOf = ({ state: { doc } }) =>
  doc.textBetween(0, doc.content.size, "\n", ({ type }) => (type === hard_break ? "\n" : ""));

/** Empties the editor in one step: a list or code goes with the text. */
export const clear = (view) =>
  view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, paragraph.create()));

/** What stands before the caret in its line. */
export function beforeCaret({ state: { selection } }) {
  const { $from } = selection;
  return $from.parent.textBetween(0, $from.parentOffset, "\n", "\n");
}
/** Puts `text` in place of the line before the caret. */
export function replaceBeforeCaret(view, text) {
  const { $from } = view.state.selection;
  view.dispatch(view.state.tr.insertText(text, $from.start(), $from.pos));
}
