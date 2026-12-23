// @vitest-environment node
import type { ComponentChildren, VNode } from "preact";
import { describe, expect, it, vi } from "vitest";
import { extractMailLinks, MailLinkList } from "./mailbox-panel";
import { extractSanitizedHtmlLinks } from "./mail-view";

type TestVNode = VNode<Record<string, unknown>>;
function buttons(node: VNode): TestVNode[] {
  const found: TestVNode[] = [];
  const visit = (value: ComponentChildren): void => {
    if (Array.isArray(value)) for (const child of value) visit(child);
    else if (value !== null && typeof value === "object" && "props" in value) {
      const vnode = value as TestVNode;
      if (vnode.type === "button") found.push(vnode);
      visit(vnode.props.children as ComponentChildren);
    }
  };
  visit(node.props.children as ComponentChildren);
  return found;
}

describe("a mail's links", () => {
  const link = "https://claude.ai/magic-link#token";

  it("open in the profile, or in a temporary window, each from its own button", () => {
    const onOpen = vi.fn();
    const tree = MailLinkList({ links: [link], onOpen });
    const [own, temporary] = buttons(tree);
    expect(own?.props.children).toBe("在远程浏览器打开");
    expect(temporary?.props.children).toBe("在临时窗口打开");
    expect(temporary?.props.title).toContain("不带任何登录数据");
    (own?.props.onClick as () => void)();
    (temporary?.props.onClick as () => void)();
    expect(onOpen.mock.calls).toEqual([[link], [link, true]]);
  });

  it("are not opened while no remote browser is connected", () => {
    const onChooseBrowser = vi.fn();
    const tree = MailLinkList({ links: [link], onChooseBrowser });
    const [choose, ...others] = buttons(tree);
    expect(choose?.props.children).toBe("先选择远程浏览器");
    expect(choose?.props.onClick).toBe(onChooseBrowser);
    expect(others).toEqual([]);
  });
});

describe("extractMailLinks", () => {
  it("extracts unique HTTP(S) links from html-to-text bracketed output and strips trailing punctuation", () => {
    const body = [
      "Sign in to Claude [https://claude.ai/magic-link?state=abc#token=xyz].",
      "Or paste https://claude.ai/magic-link?state=abc#token=xyz, or visit (https://anthropic.com/security)!",
      "Wiki link: https://en.wikipedia.org/wiki/Proxy_(networking)).",
      "Ignore mailto:user@example.com and javascript:alert(1).",
    ].join("\n");

    expect(extractMailLinks(body)).toEqual([
      "https://claude.ai/magic-link?state=abc#token=xyz",
      "https://anthropic.com/security",
      "https://en.wikipedia.org/wiki/Proxy_(networking)",
    ]);
  });

  it("extracts decoded HTTP(S) URLs from sanitized HTML button attributes", () => {
    const html =
      '<div class="mail-canvas"><button type="button" class="mail-remote-link" data-mail-url="https://claude.ai/magic-link?a=1&amp;b=2#tok">Sign in</button></div>';
    expect(extractSanitizedHtmlLinks(html)).toEqual(["https://claude.ai/magic-link?a=1&b=2#tok"]);
  });
});
