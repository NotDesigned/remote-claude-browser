// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { Up } from "@mirror/protocol";
import { FakeDocument, fakeEvent } from "./fake-dom";
import { attachKeyCapture, pastedFiles } from "./keys";

function clipboard(parts: { text?: string; html?: string; files?: File[] }) {
  const files = parts.files ?? [];
  return {
    getData: (type: string) =>
      type === "text/plain" ? (parts.text ?? "") : type === "text/html" ? (parts.html ?? "") : "",
    items: files.map((file) => ({ kind: "file", getAsFile: () => file })),
    files,
  } as unknown as DataTransfer;
}

const png = () => new File([new Uint8Array([137, 80, 78, 71])], "image.png", { type: "image/png" });

/** A paste with a button focused; into a text field, it is hybrid input's (hybrid-input.test.ts). */
function pasteOutsideFields(clipboardData: DataTransfer) {
  const doc = new FakeDocument();
  const target = doc.createElement("button");
  const sent: Up[] = [];
  const pasted: File[][] = [];
  attachKeyCapture({
    doc: doc as unknown as Document,
    tab: "T1",
    getNodeId: () => 7,
    send: (message) => sent.push(message),
    onPasteFiles: (files) => pasted.push(files),
  });
  const event = doc.emit(
    fakeEvent("paste", { target, clipboardData, stopImmediatePropagation: vi.fn() }),
  );
  expect(event.defaultPrevented).toBe(true);
  return { sent, pasted };
}

describe("pasting files into the DOM mirror", () => {
  it("uploads a pasted image, and sends the text that came with it", () => {
    const image = png();
    expect(pasteOutsideFields(clipboard({ files: [image] }))).toEqual({
      sent: [],
      pasted: [[image]],
    });
    expect(pasteOutsideFields(clipboard({ text: "看这张图", files: [image] }))).toEqual({
      sent: [{ t: "text", tab: "T1", insert: "看这张图" }],
      pasted: [[image]],
    });
  });

  it("treats an Office picture rendition of copied text as text only", () => {
    const html = "<table><tr><td>表格内容</td></tr></table>";
    expect(pastedFiles(clipboard({ text: "表格内容", html, files: [png()] }))).toEqual([]);
    const image = png();
    const shown = '<p>看这张图</p><img src="x.png">';
    expect(pastedFiles(clipboard({ text: "看这张图", html: shown, files: [image] }))).toEqual([
      image,
    ]);
  });

  it("reads files from items and falls back to the files list", () => {
    const image = png();
    expect(pastedFiles(null)).toEqual([]);
    expect(pastedFiles(clipboard({ files: [image] }))).toEqual([image]);
    const filesOnly = { getData: () => "", items: [], files: [image] } as unknown as DataTransfer;
    expect(pastedFiles(filesOnly)).toEqual([image]);
  });
});
