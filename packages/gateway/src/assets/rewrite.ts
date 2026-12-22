/**
 * Rewrites the asset URLs of recorded events to the gateway's proxy.
 *
 * This module rewrites URLs; it is not a sanitizer. Any future DOM/content sanitizer or
 * attribute allowlist must be a separate audited layer. Do not alter payload content here except
 * for resource URLs.
 *
 * Rewrites, in FullSnapshot AND mutation events (attributes, added subtrees, style text):
 * - attributes: src, srcset, poster, xlink:href, inline style and the like
 * - stylesheet text: url(), image-set(), @import (css-urls.ts)
 * - data: URLs pass through untouched
 * Rewritten form: /s/<sid>/a/<token>, token = AES-256-GCM of {url, sessionId, tabId, documentUrl}.
 *
 * Implements the RewriteStage hook from ../hub/tabhub.ts; session/tabs.ts installs it for every
 * tab it creates.
 */
import { EventType, IncrementalSource, type eventWithTime } from "@mirror/protocol";
import type { RewriteStage } from "../hub/tabhub";
import { absoluteUrl, rewriteCssText, rewriteSrcset, rewriteUrl } from "./css-urls";
import { ANY_SESSION_TAB, assetPath } from "./token";

type UnknownRecord = Record<string, unknown>;

const NODE_DOCUMENT = 0;
const NODE_ELEMENT = 2;
const NODE_TEXT = 3;
const BACKGROUND_URL_TAGS = new Set(["body", "table", "thead", "tbody", "tfoot", "tr", "td", "th"]);
const SVG_HREF_TAGS = new Set([
  "image",
  "use",
  "feimage",
  "pattern",
  "filter",
  "lineargradient",
  "radialgradient",
  "textpath",
  "mpath",
  "script",
  "style",
]);
const NETWORK_LINK_REL =
  /\b(dns-prefetch|preconnect|prefetch|preload|modulepreload|prerender|icon|apple-touch-icon|apple-touch-icon-precomposed|mask-icon|manifest|pingback)\b/i;
/** Tags whose attributes or children are rewritten in their own way. */
const REMEMBERED_TAGS = new Set([
  ...BACKGROUND_URL_TAGS,
  ...SVG_HREF_TAGS,
  ...["a", "audio", "link", "meta", "object", "source", "video"],
]);

const MEMOIZED_SHEET_LENGTH = 16 * 1024;
const MAX_MEMOIZED_SHEETS = 16;
const MAX_MEMOIZED_URLS = 4096;

/** The document a node belongs to, which its relative URLs resolve against. */
interface DocumentContext {
  readonly baseUrl?: string | undefined;
  readonly documentUrl?: string | undefined;
}

export function createRewriteStage(serverKey: Buffer): RewriteStage {
  if (!Buffer.isBuffer(serverKey) || serverKey.length !== 32) {
    throw new TypeError("Asset token key must be a 32-byte Buffer");
  }
  // Do not let later mutation of the caller's key silently rotate an already-wired stage.
  const rewriter = new Rewriter(Buffer.from(serverKey));
  return (event, tab) => rewriter.rewrite(event, tab);
}

/**
 * One tab's rewriter. What it remembers of nodes is what a later mutation needs and does not say
 * itself. A page snapshot starts it over, but a page can live for days between two, so only the
 * nodes that need it are in here: most are in the top document, under a tag that changes nothing.
 */
class Rewriter {
  private tab: Parameters<RewriteStage>[1] = { sessionId: "", tabId: "" };
  private page: DocumentContext = {};
  /** Nodes of frame documents. */
  private readonly framed = new Map<number, DocumentContext>();
  private readonly tags = new Map<number, string>();
  private readonly linkRels = new Map<number, string>();
  private readonly styleTextIds = new Set<number>();
  /**
   * Makes repeated references to one address (preload + visible image, mutations, resnapshots)
   * share the browser's HTTP cache key without sealing it again.
   */
  private readonly assetUrls = new Map<string, string>();
  /** A snapshot re-reads megabytes of unchanged stylesheet; rewriting it blocks the event loop. */
  private readonly sheets = new Map<string, string>();
  private sheetDocument: DocumentContext = {};

  constructor(private readonly key: Buffer) {}

  rewrite(event: eventWithTime, tab: Parameters<RewriteStage>[1]): eventWithTime {
    this.tab = tab;
    if (event.type === EventType.Meta) {
      const { href } = record(event.data);
      if (typeof href === "string" && absoluteUrl(href) !== null) this.page = { baseUrl: href };
      return event;
    }
    if (event.type === EventType.FullSnapshot) {
      this.framed.clear();
      this.tags.clear();
      this.linkRels.clear();
      this.styleTextIds.clear();
      const data = record(event.data);
      this.page = documentOf(record(data.node), this.page);
      return changed(event, { node: this.node(data.node, this.page, false) });
    }
    if (event.type !== EventType.IncrementalSnapshot) return event;
    const data = record(event.data);
    switch (data.source) {
      case IncrementalSource.Mutation:
        return changed(event, {
          attributes: mapChanged(data.attributes, (item) => ({
            attributes: this.attributes(
              item.attributes,
              this.documentFor(item.id),
              this.tags.get(item.id as number),
              item.id as number,
            ),
          })),
          adds: mapChanged(data.adds, (item) => ({
            node: this.node(
              item.node,
              this.documentFor(item.parentId),
              this.tags.get(item.parentId as number) === "style",
            ),
          })),
          texts: mapChanged(data.texts, (item) => ({
            value: this.styleTextIds.has(item.id as number)
              ? this.css(item.value, this.documentFor(item.id))
              : item.value,
          })),
        });
      case IncrementalSource.StyleSheetRule: {
        const document = this.documentFor(data.id);
        return changed(event, {
          adds: this.rules(data.adds, document),
          replace: this.css(data.replace, document),
          replaceSync: this.css(data.replaceSync, document),
        });
      }
      case IncrementalSource.AdoptedStyleSheet: {
        const document = this.documentFor(data.id);
        return changed(event, {
          styles: mapChanged(data.styles, ({ rules }) => ({ rules: this.rules(rules, document) })),
        });
      }
      case IncrementalSource.StyleDeclaration: {
        const set = record(data.set);
        const value = this.css(set.value, this.documentFor(data.id));
        return value === set.value ? event : changed(event, { set: { ...set, value } });
      }
      // CSS @font-face reaches the stylesheet paths above, but rrweb collectFonts records a
      // string-backed JS FontFace constructor through this separate event. Binary FontFace sources
      // contain the bytes themselves and deliberately have no URL to rewrite.
      case IncrementalSource.Font:
        return changed(event, { fontSource: this.css(data.fontSource, this.page) });
      default:
        return event;
    }
  }

  private documentFor(nodeId: unknown): DocumentContext {
    return this.framed.get(nodeId as number) ?? this.page;
  }

  private node(value: unknown, parentDocument: DocumentContext, insideStyle: boolean): unknown {
    const node = record(value);
    const document = documentOf(node, parentDocument);
    const id = typeof node.id === "number" ? node.id : undefined;
    const tag = typeof node.tagName === "string" ? node.tagName.toLowerCase() : undefined;
    if (id !== undefined) {
      // A node that moved may have been in another document, or under a style element.
      if (document === this.page) this.framed.delete(id);
      else this.framed.set(id, document);
      if (tag !== undefined && REMEMBERED_TAGS.has(tag)) this.tags.set(id, tag);
      if (node.type === NODE_TEXT) {
        if (insideStyle) this.styleTextIds.add(id);
        else this.styleTextIds.delete(id);
      }
    }
    if (node.type === NODE_TEXT && insideStyle)
      return withChanges(node, { textContent: this.sheet(node.textContent, document) });
    const childIsStyle = insideStyle || (node.type === NODE_ELEMENT && tag === "style");
    return withChanges(node, {
      attributes: this.attributes(node.attributes, document, tag, id),
      childNodes: mapItems(node.childNodes, (child) => this.node(child, document, childIsStyle)),
    });
  }

  private attributes(
    value: unknown,
    document: DocumentContext,
    tag: string | undefined,
    nodeId: number | undefined,
  ): unknown {
    if (!isRecord(value)) return value;
    let output: UnknownRecord | undefined;
    const edit = (): UnknownRecord => (output ??= { ...value });

    const rel = tag === "link" ? this.linkRel(value, nodeId) : undefined;
    const linkIsStylesheet = rel !== undefined && /\bstylesheet\b/i.test(rel);
    const linkIsNetworkHint = rel !== undefined && !linkIsStylesheet && NETWORK_LINK_REL.test(rel);
    const httpEquiv = tag === "meta" ? readAttribute(value, "http-equiv")?.value : undefined;
    const isMetaRefresh = typeof httpEquiv === "string" && /^\s*refresh\s*$/i.test(httpEquiv);

    for (const name in value) {
      const original = value[name];
      const lowerName = name.toLowerCase();
      // The replayer writes a frame's document itself. A sandbox without allow-same-origin keeps it
      // out, srcdoc would replace what it wrote, and the frame inherits the replay's own sandbox.
      // Hyperlink ping, meta refresh and non-stylesheet link hints would initiate network traffic
      // directly from the viewer's device browser outside the proxy.
      if (
        lowerName === "sandbox" ||
        lowerName === "srcdoc" ||
        lowerName === "ping" ||
        (isMetaRefresh && (lowerName === "http-equiv" || lowerName === "content")) ||
        (linkIsNetworkHint &&
          (lowerName === "href" || lowerName === "imagesrcset" || lowerName === "rel"))
      ) {
        delete edit()[name];
        continue;
      }
      // The viewer's browser would underline a mirrored editor's text with its own spell checker.
      if (lowerName === "contenteditable") edit().spellcheck = "false";
      let rewritten: unknown = original;
      if (lowerName === "style") rewritten = this.styleAttribute(original, document);
      else if (typeof original !== "string") continue;
      else if (lowerName === "srcset" || lowerName === "imagesrcset")
        rewritten = rewriteSrcset(original, this.toProxy(document), document.baseUrl);
      else if (lowerName === "_csstext") rewritten = this.sheet(original, document);
      else if (isAssetAttribute(lowerName, original, tag, linkIsStylesheet))
        rewritten = rewriteUrl(original, this.toProxy(document), document.baseUrl);
      if (rewritten !== original) edit()[name] = rewritten;
    }
    return output ?? value;
  }

  /** A link's rel, which a mutation of another attribute does not repeat. */
  private linkRel(attributes: UnknownRecord, nodeId: number | undefined): string | undefined {
    const rel = readAttribute(attributes, "rel");
    if (rel === undefined) return nodeId === undefined ? undefined : this.linkRels.get(nodeId);
    const value = typeof rel.value === "string" ? rel.value : undefined;
    if (nodeId !== undefined) {
      if (value === undefined) this.linkRels.delete(nodeId);
      else this.linkRels.set(nodeId, value);
    }
    return value;
  }

  /** An inline style: its text, or rrweb's diff of properties, each a value or [value, priority]. */
  private styleAttribute(value: unknown, document: DocumentContext): unknown {
    if (!isRecord(value)) return this.css(value, document);
    const changes: UnknownRecord = {};
    for (const property in value) {
      const style = value[property];
      if (typeof style === "string") changes[property] = this.css(style, document);
      else if (Array.isArray(style)) {
        const text = this.css(style[0], document);
        if (text !== style[0]) changes[property] = [text, ...style.slice(1)];
      }
    }
    return withChanges(value, changes);
  }

  private rules(value: unknown, document: DocumentContext): unknown {
    return mapChanged(value, ({ rule }) => ({ rule: this.css(rule, document) }));
  }

  private css(value: unknown, document: DocumentContext): unknown {
    if (typeof value !== "string") return value;
    return rewriteCssText(value, this.toProxy(document), document.baseUrl);
  }

  /** A whole stylesheet's text: a large one is only rewritten once while its document stays. */
  private sheet(value: unknown, document: DocumentContext): unknown {
    if (typeof value !== "string" || value.length < MEMOIZED_SHEET_LENGTH)
      return this.css(value, document);
    if (
      this.sheetDocument.baseUrl !== document.baseUrl ||
      this.sheetDocument.documentUrl !== document.documentUrl
    )
      this.sheets.clear();
    this.sheetDocument = document;
    const known = this.sheets.get(value);
    if (known !== undefined) return known;
    const rewritten = this.css(value, document) as string;
    if (this.sheets.size >= MAX_MEMOIZED_SHEETS)
      this.sheets.delete(this.sheets.keys().next().value!);
    this.sheets.set(value, rewritten);
    return rewritten;
  }

  private toProxy(document: DocumentContext): (url: string) => string {
    return (url) => {
      // A blob belongs to its page. Everything else keeps its address, and so its cached copy,
      // when the session gets a new tab.
      const { sessionId } = this.tab;
      const tabId = url.startsWith("blob:") ? this.tab.tabId : ANY_SESSION_TAB;
      const { documentUrl } = document;
      const id = `${sessionId}\n${tabId}\n${documentUrl}\n${url}`;
      const known = this.assetUrls.get(id);
      if (known !== undefined) return known;
      const path = assetPath({ url, sessionId, tabId, documentUrl }, this.key);
      if (this.assetUrls.size >= MAX_MEMOIZED_URLS)
        this.assetUrls.delete(this.assetUrls.keys().next().value!);
      this.assetUrls.set(id, path);
      return path;
    };
  }
}

/** Whether an attribute names something the viewer's browser would fetch to show the page. */
function isAssetAttribute(
  name: string,
  value: string,
  tag: string | undefined,
  linkIsStylesheet: boolean,
): boolean {
  // MediaSource object URLs are not image Blobs. Preserve their source kind so
  // the viewer's existing media compositor selects RTC rather than HTTP playback.
  if (name === "src")
    return !((tag === "video" || tag === "audio" || tag === "source") && /^blob:/i.test(value));
  if (name === "poster") return true;
  if (name === "xlink:href") return tag !== "a";
  if (tag === undefined) return false;
  if (name === "background") return BACKGROUND_URL_TAGS.has(tag);
  if (name === "data") return tag === "object";
  // A stylesheet the page may not read has no text to mirror, and the viewer may not load it
  // from its own origin, so it comes through the proxy like the images and fonts it refers to.
  return name === "href" && (SVG_HREF_TAGS.has(tag) || (tag === "link" && linkIsStylesheet));
}

/** The document a node starts, or the one it is in. */
function documentOf(node: UnknownRecord, current: DocumentContext): DocumentContext {
  const { type, documentUrl } = node;
  if (type !== NODE_DOCUMENT || typeof documentUrl !== "string") return current;
  const baseUrl = typeof node.baseUrl === "string" ? node.baseUrl : documentUrl;
  // One object per document, so that a node can tell whether it is in the page's own.
  return documentUrl === current.documentUrl && baseUrl === current.baseUrl
    ? current
    : { documentUrl, baseUrl };
}

function readAttribute(attributes: UnknownRecord, target: string): { value: unknown } | undefined {
  for (const name in attributes)
    if (name.toLowerCase() === target) return { value: attributes[name] };
  return undefined;
}

/** `item` itself when each of `changes` is what it already has, else a copy with them. */
function withChanges(item: UnknownRecord, changes: UnknownRecord): UnknownRecord {
  let output: UnknownRecord | undefined;
  for (const name in changes)
    if (changes[name] !== item[name]) (output ??= { ...item })[name] = changes[name];
  return output ?? item;
}

/** As `map`, but the list itself when nothing in it changed; anything but a list stays as it is. */
function mapItems(list: unknown, map: (item: unknown) => unknown): unknown {
  if (!Array.isArray(list)) return list;
  let output: unknown[] | undefined;
  for (let index = 0; index < list.length; index++) {
    const item: unknown = list[index];
    const mapped = map(item);
    if (mapped !== item) (output ??= [...list])[index] = mapped;
  }
  return output ?? list;
}

function mapChanged(list: unknown, changes: (item: UnknownRecord) => UnknownRecord): unknown {
  return mapItems(list, (item) => (isRecord(item) ? withChanges(item, changes(item)) : item));
}

function changed(event: eventWithTime, changes: UnknownRecord): eventWithTime {
  const before = event.data as unknown as UnknownRecord;
  const data = withChanges(before, changes);
  return data === before ? event : ({ ...event, data } as eventWithTime);
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): UnknownRecord {
  return isRecord(value) ? value : {};
}
