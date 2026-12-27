/**
 * One Chrome per browser profile ("account"), opened on demand and shared by the profile's
 * workspaces: it owns the login tracker, the shared download manager, and which frame and CDP
 * session belong to which workspace. Accounts close when their Chrome dies or nobody used them for
 * a while; the session registry decides what happens to their workspaces.
 */
import type { Down, ExitMetadata, FrontendUser, TabGroup, ThemePreference } from "@mirror/protocol";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { createClaudeLoginTracker } from "../claude/signed-in";
import { createThemeCopies } from "../claude/theme";
import { createDownloadManager } from "../downloads";
import { ProxyCatalogError, type ProxyCatalog } from "../egress/catalog";
import { openPasskeyChannel } from "../passkey/channel";
import type { PasskeyRelay } from "../passkey/relay";
import { ClientSessionError } from "../session/clients";
import { FIRST_PROFILE, type createProfileStore } from "../session/profiles";
import type { TabLifecycle } from "../session/tabs";
import type { TargetRef } from "../types";
import { timed } from "../timing";
import { createAgentLink, type VoiceAgentMsg } from "./agentlink";
import { callAgentBridge, callInBridgeWorld } from "./bridge";
import { launchBrokerBrowser, prepareBrokerBrowser, stopBrokerBrowser } from "./broker";
import { createBrowserZoom, type BrowserZoom } from "./browser-zoom";
import { createClaudeExtension } from "./claude-extension";
import { afterSignInUrl, createClientBrowserPool } from "./client-scope";
import { createAccountDisplay, type AccountDisplay } from "./display";
import { profileBrowserOptions } from "./engine";
import { installExtension, type Extension } from "./extension";
import { identityEnvironment, type BrowserIdentity } from "./identity";
import { launchBrowser, type BrowserHandle, type BrowserTargetInfo } from "./launch";
import { createPhoneTargetPreparer, waitForOwner } from "./phone-identity";
import { connectRemoteBrowser } from "./remote";
import type { TabGroups } from "./tab-groups";

/** One account: its Chrome, and what the gateway keeps for that Chrome. */
export interface Account extends ExitMetadata {
  id: string;
  dir: string;
  browser: BrowserHandle;
  proxyUrl?: string;
  display?: AccountDisplay;
  identity: BrowserIdentity;
  pool: ReturnType<typeof createClientBrowserPool>;
  login: ReturnType<typeof createClaudeLoginTracker>;
  agent: ReturnType<typeof createAgentLink>;
  themeCopies: ReturnType<typeof createThemeCopies>;
  downloads: Awaited<ReturnType<typeof createDownloadManager>>;
  /** The gateway's own; absent when its browser takes none. */
  extension?: Extension;
  /** The window each tab is in (pixel-window.ts). */
  windowIds: Map<string, number>;
  /** Zooms single tabs for the picture; absent without the extension. */
  browserZoom?: BrowserZoom;
  /** Its Chrome has Anthropic's extension "Claude" (claude-extension.ts). */
  claudeExtension: boolean;
  /** Its sites' passkey requests; absent when its browser takes no extension. */
  passkeys?: ReturnType<PasskeyRelay["open"]>;
  /** Its browser's tab groups now; none are heard of without the Claude extension. */
  tabGroups: TabGroups;
  frameOwners: Map<string, string>;
  sessionTargets: Map<string, string>;
  /** Since when no session has used it. */
  unusedSince: number | null;
  /** The checks since it was asked whether it is there (killHung); 0 once it has answered. */
  unanswered: number;
  openedAt: number;
}

/** A workspace's pages, as the account sees them. */
export interface WorkspacePages {
  browser: { send(sessionId: string, method: string, params?: object): Promise<unknown> };
  targets: ReadonlyMap<string, TargetRef>;
  metadata: ReadonlyMap<string, BrowserTargetInfo>;
}

/** Headroom for another Chrome plus its private Xvfb display before the first page. */
const ACCOUNT_MEMORY_BYTES = 600 * 1048576;

/** How long Chrome may take over a command to close something; a healthy one needs milliseconds. */
const UNANSWERED_MS = 10_000;

const CHROME_ARGS = [
  "--disable-dev-shm-usage",
  // Nobody is at this browser to click: Claude's sound starts without a gesture here, and the
  // viewer's own browser applies its own rule.
  "--autoplay-policy=no-user-gesture-required",
  // New windows are rare enough not to need a renderer waiting for them. Nothing else trades speed
  // for memory: V8's --optimize-for-size saved 9 MB of a page at rest, and spent as much processor
  // time again on collecting garbage 1 MB at a time.
  "--disable-features=SpareRendererForSitePerProcess",
  // Sessions share the profile now, so a restart would otherwise offer to restore them.
  "--hide-crash-restore-bubble",
  // Only over this private pipe: it lets the gateway's extension be loaded below.
  "--enable-unsafe-extension-debugging",
  // The window Chrome opens for itself, which nobody sees. Its new-tab page loaded beside the page
  // the person was waiting for, with Google's bar through the exit, and kept two renderers.
  "about:blank",
];

export interface AccountPoolDeps {
  e2e: boolean;
  /** Where FIRST_PROFILE's Chrome keeps its data, and the other profiles theirs. */
  defaultBrowserDirectory: string;
  accountsDir: string;
  /** Chrome shows its windows on a display of the account's own. */
  headful: boolean;
  /** A browser started elsewhere, used as FIRST_PROFILE's instead of starting one. */
  externalBrowserUrl?: string;
  /** Whether a profile broker gives profiles their own exits. */
  runtimeEnabled: boolean;
  /** The folder of an extension that stands in for Claude's where no broker installs it (tests). */
  claudeStandIn?: string;
  profiles: Awaited<ReturnType<typeof createProfileStore>>;
  /** The user a profile belongs to. */
  profileUser(profileId: string): FrontendUser | undefined;
  proxyCatalog: Pick<ProxyCatalog, "getNodeConfig">;
  /** The zone the user's latest check of the node found, if any (see likelyExitZone). */
  checkedExitZone?(
    userId: string,
    proxyId: string,
  ): { timeZone: string; checkedAt: number } | undefined;
  /** Whether memory is too short to start the profile's Chrome, which needs this much of it. */
  memoryShort(profileId: string, extraBytes: number): Promise<boolean>;
  isPhoneSession(sid: string): boolean;
  isClosing(sid: string): boolean;
  /** The running workspaces on the account. */
  workspacesOn(
    accountId: string,
  ): Iterable<WorkspacePages & { tabs: Pick<TabLifecycle, "regroup"> }>;
  themeOf(sid: string): ThemePreference;
  publish(sid: string, message: Down): void;
  /** A page started or stopped using the microphone, or sent sound. */
  onVoice(sid: string, tab: string, message: VoiceAgentMsg, account: VoiceTarget): void;
  /** A page's website-notification message (see notify/relay.ts). */
  onNotify?(sid: string, tab: string, message: object): void;
  /** Who answers the passkey requests of a profile's sites. */
  passkeys?: Pick<PasskeyRelay, "open">;
  report(message: string, error: unknown): void;
}

export type VoiceTarget = Pick<Account, "browser" | "sessionTargets">;

/** Chrome is checked this often (killHung), and may leave this many checks in a row unanswered. */
export const HUNG_CHECK_MS = 10_000;
const HUNG_CHECKS = 6;
/** A Chrome that dies this early may have been taken down by a page it opened again. */
const SOON_MS = 120_000;

export type AccountPool = ReturnType<typeof createAccountPool>;

/**
 * The zone a profile's exit most likely has: the one it had last time, else the newest one found
 * for the same node by the user's other profiles or by the user's last check of the node (the
 * picker checks a node before it creates a profile on it). It only saves waiting for the lookup:
 * the runtime closes a browser started on a zone the lookup does not confirm.
 */
export function likelyExitZone(
  deps: Pick<AccountPoolDeps, "profiles" | "profileUser" | "checkedExitZone">,
  id: string,
  userId: string,
  proxyId: string,
): string | undefined {
  const own = deps.profiles.get(id)?.timeZone;
  if (own) return own;
  let best = deps.checkedExitZone?.(userId, proxyId);
  for (const other of deps.profiles.all())
    if (
      other.proxyId === proxyId &&
      other.timeZone &&
      deps.profileUser(other.id)?.id === userId &&
      (other.checkedAt ?? 0) > (best?.checkedAt ?? -1)
    )
      best = { timeZone: other.timeZone, checkedAt: other.checkedAt ?? 0 };
  return best?.timeZone;
}

export function createAccountPool(deps: AccountPoolDeps) {
  const { profiles, report } = deps;
  const accounts = new Map<string, Account>();
  const opening = new Map<string, { opened: Promise<Account>; cancel: AbortController }>();
  // The runtime sets it up; without one there is no policy of the profile's own to ask for it.
  const claudeExtensionAvailable = deps.runtimeEnabled || deps.claudeStandIn !== undefined;
  const accountDir = (id: string) =>
    id === FIRST_PROFILE ? deps.defaultBrowserDirectory : join(deps.accountsDir, id);

  async function buildAccount(
    id: string,
    dir: string,
    browser: BrowserHandle,
    identity: BrowserIdentity,
    exit: ExitMetadata,
    hasClaude: boolean,
    display?: AccountDisplay,
  ): Promise<Account> {
    const downloadDir = join(dir, "downloads");
    await mkdir(downloadDir, { recursive: true });
    // What pages were given goes with their session, but for that of a gateway that was killed.
    await rm(join(dir, "uploads"), { recursive: true, force: true }).catch((error: unknown) =>
      report("old uploads stay", error),
    );
    const extension = await installExtension(
      browser,
      join(dir, "zoom-extension"),
      identity.fingerprint?.platform === "windows" ? "/C:/zoom-extension" : undefined,
      hasClaude,
    ).catch((error: unknown) => {
      console.warn(
        "The picture will stop at CSS pixels, and sites get no passkey:",
        (error as Error).message,
      );
      return undefined;
    });
    const standIn =
      hasClaude && deps.claudeStandIn
        ? ((await browser.sendBrowser!("Extensions.loadUnpacked", {
            path: deps.claudeStandIn,
          })) as { id: string })
        : undefined;
    const frameOwners = new Map<string, string>();
    const windowIds = new Map<string, number>();
    const sessionTargets = new Map<string, string>();
    const login = createClaudeLoginTracker(browser, sessionTargets, {
      // A temporary tab's login (an email link opened there) is not the profile's. The pool is
      // made below; the tracker only asks once a check runs, which is later.
      ignoreContext: (contextId) => pool.isTemporaryContext(contextId),
      email: profiles.get(id)?.email,
      signedIn: profiles.get(id)?.signedIn,
      unavailable: profiles.get(id)?.unavailable,
      save: (login) => profiles.setLogin(id, login),
    });
    const pool = createClientBrowserPool(browser, {
      windowSize: identity.screen,
      onSignedIn: () => leaveSignInPages(deps.workspacesOn(id), pool, report),
      onLoginState: login.observe,
      placeOf: extension?.placeOf,
      ungroup: extension?.ungroup,
      claude:
        hasClaude && extension ? createClaudeExtension(browser, extension, standIn?.id) : undefined,
    });
    const sessionFrames = createSessionFrames(frameOwners);
    browser.onAttached((target) => sessionTargets.set(target.sessionId, target.targetId));
    browser.onDetached((target) => {
      windowIds.delete(target.targetId);
      if (sessionTargets.get(target.sessionId) === target.targetId)
        sessionTargets.delete(target.sessionId);
      sessionFrames.detached(target.sessionId);
    });
    const ownerOn = (session: string) => {
      const target = sessionTargets.get(session);
      return target ? pool.ownerOf(target) : undefined;
    };
    browser.onSessionEvent("Page.frameStartedNavigating", (session, { frameId }) => {
      const owner = ownerOn(session);
      if (owner) sessionFrames.started(session, frameId, owner);
    });
    browser.onSessionEvent("Page.frameNavigated", (session, { frame }) => {
      const owner = ownerOn(session);
      if (owner) sessionFrames.navigated(session, frame, owner);
    });
    const preparePhoneTarget = createPhoneTargetPreparer({
      send: browser.send,
      ownerOf: (targetId) => pool.ownerOf(targetId),
      isPhoneSession: deps.isPhoneSession,
      screen: identity.screen,
      nativeScreen: Boolean(identity.fingerprint),
      onError: (error) => report("phone identity failed", error),
    });
    const themeCopies = createThemeCopies(browser.send);
    browser.onDetached((target) => themeCopies.forget(target.sessionId));
    const prepareThemeCopy = async (target: TargetRef): Promise<void> => {
      if (target.type !== "page") return;
      const owner = await waitForOwner(target, { ownerOf: (targetId) => pool.ownerOf(targetId) });
      if (owner === undefined) return;
      void themeCopies
        .install(target.sessionId, deps.themeOf(owner), true)
        .catch((error) => report("client theme failed", error));
    };
    const agent = createAgentLink(browser, {
      prepareTarget: async (target) => {
        await Promise.all([preparePhoneTarget(target), prepareThemeCopy(target)]);
      },
      publishClipboard(message, target) {
        const sid = pool.ownerOf(target);
        if (sid) deps.publish(sid, message);
      },
      publishVoice(message, target) {
        const sid = pool.ownerOf(target);
        if (sid) deps.onVoice(sid, target, message, { browser, sessionTargets });
      },
      publishNotify(message, target) {
        // Only the session whose window holds the page hears about its notifications.
        const sid = pool.ownerOf(target);
        if (sid && !deps.isClosing(sid)) deps.onNotify?.(sid, target, message);
      },
    });
    const downloads = await createDownloadManager({
      sessionId: "shared-account",
      browser,
      downloadDir,
      sessionForFrame: (frame) => {
        const sid = frameOwners.get(frame) ?? pool.ownerOf(frame);
        return sid && !deps.isClosing(sid) ? sid : undefined;
      },
      publish: (message, sid) => deps.publish(sid, message),
      onError: (error) => report("client download failed", error),
    }).catch((error: unknown) => {
      login.dispose();
      pool.dispose();
      throw error;
    });
    const tabGroups = new Map<string, TabGroup>();
    const passkeys =
      extension &&
      deps.passkeys?.open(id, browser, (listener) =>
        openPasskeyChannel(browser, extension, listener, (groups) => {
          tabGroups.clear();
          for (const [tab, group] of groups) tabGroups.set(tab, group);
          for (const { tabs } of deps.workspacesOn(id)) tabs.regroup();
        }),
      );
    await passkeys?.ready;
    return {
      id,
      dir,
      ...exit,
      browser,
      identity,
      display,
      pool,
      login,
      agent,
      themeCopies,
      downloads,
      extension,
      windowIds,
      browserZoom:
        extension &&
        createBrowserZoom({
          v8: ((await browser.sendBrowser!("Browser.getVersion")) as { jsVersion: string })
            .jsVersion,
          attach: extension.attach,
          send: browser.send,
          inPage: (session, source, options) =>
            callInBridgeWorld(browser, session, source, options),
        }),
      claudeExtension: hasClaude,
      passkeys,
      tabGroups,
      frameOwners,
      sessionTargets,
      unusedSince: null,
      unanswered: 0,
      openedAt: Date.now(),
    };
  }

  /**
   * Refuses a profile without an exit node, or whose node was taken away since: either way the
   * person has to choose another. Local fixtures (MIRROR_E2E) run without one.
   */
  function requireBrowserExit(id: string): void {
    if (deps.e2e) return;
    const proxyId = profiles.get(id)?.proxyId;
    const owner = deps.profileUser(id);
    try {
      if (proxyId && owner) deps.proxyCatalog.getNodeConfig(owner, proxyId);
      if (proxyId) return;
    } catch (error) {
      if (!(error instanceof ProxyCatalogError && error.code === "PROXY_UNKNOWN")) throw error;
    }
    throw new ClientSessionError(409, "EXIT_REQUIRED", "请先为浏览器配置选择出口节点");
  }

  /** The account's Chrome, started if it is not running. */
  async function open(id: string): Promise<Account> {
    requireBrowserExit(id);
    const running = accounts.get(id);
    if (running) return running;
    let pending = opening.get(id);
    if (!pending) {
      const cancel = new AbortController();
      const { signal } = cancel;
      const opened = (async () => {
        if (!profiles.has(id)) throw new ClientSessionError(404, "PROFILE_UNKNOWN", "没有这个账号");
        if (id !== FIRST_PROFILE && deps.externalBrowserUrl)
          throw new ClientSessionError(
            503,
            "PROFILE_UNSUPPORTED",
            "连接外部浏览器时只能用一个账号",
          );
        // Those starting beside it do not show in what is used yet.
        if (!deps.e2e && (await deps.memoryShort(id, ACCOUNT_MEMORY_BYTES * (opening.size + 1))))
          throw new ClientSessionError(
            503,
            "PROFILE_RESOURCES",
            "内存不足以启动另一个浏览器，请等待空闲会话自动回收",
          );
        const dir = accountDir(id);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const external = deps.externalBrowserUrl;
        const identity = profiles.identity(id);
        const { proxyId, claudeExtension } = profiles.get(id)!;
        const hasClaude = claudeExtensionAvailable && claudeExtension === true;
        let node: unknown;
        let zoneHint: string | undefined;
        if (proxyId) {
          if (!deps.runtimeEnabled || external)
            throw new ClientSessionError(
              503,
              "PROXY_RUNTIME_DISABLED",
              "当前部署未启用独立浏览器出口",
            );
          const owner = deps.profileUser(id);
          if (!owner?.enabled)
            throw new ClientSessionError(403, "PROFILE_FORBIDDEN", "这个浏览器所属用户已停用");
          node = deps.proxyCatalog.getNodeConfig(owner, proxyId);
          zoneHint = likelyExitZone(deps, id, owner.id, proxyId);
        }
        signal.throwIfAborted();
        // The runtime gives up a start that is told to stop, however long its exit would take.
        if (node !== undefined)
          signal.addEventListener("abort", () => void stopBrokerBrowser(id).catch(() => {}));
        // The exit's network and lookup start while the display does: neither needs the other.
        const preparing =
          node === undefined ? undefined : timed("prepare", () => prepareBrokerBrowser(id, node));
        let display: AccountDisplay | undefined;
        let browser: BrowserHandle | undefined;
        let account: Account | undefined;
        let proxyUrl: string | undefined;
        let exit: ExitMetadata;
        try {
          const [, created] = await Promise.allSettled([
            preparing,
            !external && deps.headful
              ? timed("display", () => createAccountDisplay(`profile ${id}`))
              : undefined,
          ]);
          if (created.status === "rejected") throw created.reason;
          display = created.value;
          await preparing;
          const engine = profileBrowserOptions(identity);
          const launchOptions = {
            userDataDir: dir,
            engine: engine.engine,
            executablePath: engine.executablePath,
            headful: deps.headful,
            enableExtensions: true,
            claudeExtension: hasClaude,
            args: [
              ...CHROME_ARGS,
              ...engine.args,
              `--window-size=${identity.screen.width},${identity.screen.height}`,
              // While a side panel slides, a window's page takes other sizes than it is given.
              ...(hasClaude ? ["--animation-duration-scale=0"] : []),
            ],
            env: { ...display?.env, ...(await identityEnvironment(dir, identity)) },
          };
          signal.throwIfAborted();
          if (node !== undefined) {
            // A likely zone lets the browser start before the lookup confirms it (see
            // startBrowser in deploy/profile-broker.mjs).
            const {
              browser: opened,
              proxyUrl: endpoint,
              ...metadata
            } = await timed("broker", () => launchBrokerBrowser(id, node, launchOptions, zoneHint));
            browser = opened;
            proxyUrl = endpoint;
            exit = metadata;
          } else {
            // Local replay fixtures explicitly opt into MIRROR_E2E; production requires a node.
            exit = { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
            browser = external
              ? await connectRemoteBrowser(external)
              : await launchBrowser({
                  ...launchOptions,
                  env: { ...launchOptions.env, TZ: exit.timeZone },
                });
          }
          account = await timed("account", () =>
            buildAccount(id, dir, browser!, identity, exit, hasClaude, display),
          );
          account.proxyUrl = proxyUrl;
          signal.throwIfAborted();
          await profiles.setExitMetadata(id, exit);
          accounts.set(id, account);
          return account;
        } catch (error) {
          if (account) await close(account);
          else {
            if (browser) await browser.close().catch(() => {});
            // A prepared exit with no browser yet: the runtime removes it with the browser.
            else if (preparing) await stopBrokerBrowser(id).catch(() => {});
            await display?.close();
          }
          throw error;
        }
      })();
      const current = (pending = { opened, cancel });
      opening.set(id, current);
      void opened
        .finally(() => {
          if (opening.get(id) === current) opening.delete(id);
        })
        .catch(() => {});
    }
    return pending.opened;
  }

  /**
   * Waits until Chrome has closed something. It answers at once, whatever its pages are at: one that
   * takes so long is stuck, for every session on it, and is killed, which closes it as well. Those
   * sessions then find it dead (closeDeadLocked) and start another. One launched here, without the
   * runtime, is for development and left to puppeteer's own patience.
   */
  async function closedOrKilled({ id, browser }: Account, closing: Promise<void>): Promise<void> {
    let killed: Promise<void> | undefined;
    const timer = setTimeout(() => {
      if (!deps.runtimeEnabled) return;
      console.error(`Chrome for account ${id} does not answer; killing it`);
      killed = browser.kill?.();
      void killed?.catch(() => {});
    }, UNANSWERED_MS);
    try {
      await closing;
    } catch (error) {
      if (!killed) throw error;
    } finally {
      clearTimeout(timer);
    }
    await killed;
  }

  async function close(account: Account): Promise<void> {
    if (accounts.get(account.id) === account) accounts.delete(account.id);
    account.passkeys?.close();
    account.login.dispose();
    account.downloads.close();
    account.pool.dispose();
    await closedOrKilled(account, account.browser.close()).catch(() => {});
    await account.display?.close().catch((error) => report("account display close failed", error));
  }

  /** Closes the profile's Chrome, and gives up one that is still starting. */
  async function closeProfile(id: string): Promise<void> {
    const starting = opening.get(id);
    starting?.cancel.abort(
      new ClientSessionError(503, "PROFILE_CLOSING", "浏览器正在关闭，请稍后重试"),
    );
    const account = accounts.get(id) ?? (await starting?.opened.catch(() => undefined));
    if (account) await close(account);
  }

  return {
    get: (id: string) => accounts.get(id),
    has: (id: string) => accounts.has(id),
    get size() {
      return accounts.size;
    },
    claudeExtensionAvailable,
    values: () => [...accounts.values()],
    /** Where a profile's Chrome keeps its data. */
    accountDir,
    requireBrowserExit,
    open,
    closeProfile,
    /** Whether every running Chrome still answers. */
    allAlive: () =>
      [...accounts.values()].every((account) => account.browser.isAlive?.() !== false),
    /** The CDP session's Chrome: a CDP session belongs to one Chrome, and so to one account. */
    send(sessionId: string, method: string, params?: Record<string, unknown>): Promise<unknown> {
      const owner = [...accounts.values()].find((account) => account.sessionTargets.has(sessionId));
      return owner
        ? owner.browser.send(sessionId, method, params)
        : Promise.reject(new Error("Unknown browser session"));
    },
    /**
     * Closes the windows of a workspace being torn down and waits until they are gone. Its
     * runtime closes them when it got that far; otherwise its scope on the account does. A scope
     * closes only once, so windows a stopped runtime left open are closed by a new scope.
     */
    async closeWorkspaceWindows(
      sid: string,
      profileId: string,
      runtime: { account: Account; stop(): Promise<void> } | undefined,
    ): Promise<void> {
      const account = runtime?.account ?? accounts.get(profileId);
      account?.downloads.revokeSession(sid);
      if (!account) return;
      const closeWindows = async () => {
        let open = runtime === undefined;
        await runtime?.stop().catch((error: unknown) => {
          report("workspace windows left open, closing them again", error);
          open = true;
        });
        if (open) await account.pool.scope(sid).close();
        const pages = () =>
          account.pool
            .scope(sid)
            .targets()
            .some((target) => target.type === "page");
        const deadline = Date.now() + 2000;
        while (pages() && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 25));
        if (pages()) throw new Error("Client window did not close");
      };
      await closedOrKilled(account, closeWindows());
      for (const [frame, session] of account.frameOwners)
        if (session === sid) account.frameOwners.delete(frame);
    },
    /**
     * Kills a Chrome that has stopped answering: its connection stays open, so it does not count as
     * dead, and every command to it waits for minutes. Not in the lifecycle lock, which may be held by
     * just such a wait. closeDeadLocked does the rest. Checks are counted and not the time, which
     * also passes while the gateway itself stands still.
     */
    killHung(): void {
      for (const account of accounts.values()) {
        if (account.unanswered === 0)
          account.browser.sendBrowser!("Browser.getVersion").then(
            () => (account.unanswered = 0),
            () => {},
          );
        if (++account.unanswered <= HUNG_CHECKS) continue;
        account.unanswered = 0;
        console.error(`Chrome for account ${account.id} does not answer any more; killing it`);
        account.browser.kill?.().catch((error) => report("hung browser", error));
      }
    },
    /**
     * Closes every Chrome that died. Its workspaces are closed first (onDead); in the lifecycle
     * lock, so that no other step reuses a session or profile before the cleanup.
     */
    async closeDeadLocked(
      onDead: (account: Account, soon: boolean) => Promise<void>,
    ): Promise<void> {
      for (const account of [...accounts.values()]) {
        if (account.browser.isAlive?.() !== false) continue;
        console.error(`Chrome for account ${account.id} died; closing its sessions`);
        await onDead(account, Date.now() - account.openedAt < SOON_MS);
        await close(account);
      }
    },
    /**
     * Closes the browsers of profiles unused this long, and one with the Claude extension at once: it
     * would go on in there, and what it opens would be in nobody's sight. How many it closed.
     */
    async closeUnusedLocked(inUse: (id: string) => boolean, idleMs: number): Promise<number> {
      const now = Date.now();
      let closed = 0;
      for (const account of [...accounts.values()]) {
        if (inUse(account.id)) {
          account.unusedSince = null;
          continue;
        }
        account.unusedSince ??= now;
        const unusedMs = now - account.unusedSince;
        if (unusedMs < idleMs && !account.claudeExtension) continue;
        await close(account);
        closed++;
        console.log(
          `idle: profile ${account.id} browser closed (unused ${Math.round(unusedMs / 60_000)} min)`,
        );
      }
      return closed;
    },
    /** Shutdown: all at once, as Docker kills whatever is still open when the grace period ends. */
    async closeAll(): Promise<void> {
      await Promise.all([...new Set([...accounts.keys(), ...opening.keys()])].map(closeProfile));
    },
  };
}

/**
 * The profile's own login cookie (in its default context) signed in: its pages left on Claude's
 * sign-in screen move on. A temporary tab has none of the profile's cookies and is left alone.
 */
export function leaveSignInPages(
  workspaces: Iterable<WorkspacePages>,
  pool: Pick<ReturnType<typeof createClientBrowserPool>, "isTemporary">,
  report: (message: string, error: unknown) => void,
): void {
  for (const workspace of workspaces)
    for (const target of workspace.targets.values()) {
      if (target.type !== "page" || pool.isTemporary(target.targetId)) continue;
      const destination = afterSignInUrl(workspace.metadata.get(target.targetId)?.url);
      if (destination === null) continue;
      void workspace.browser
        .send(target.sessionId, "Page.navigate", { url: destination })
        .catch((error) => report("shared login navigation failed", error));
    }
}

/** Frames a CDP session reported, kept only as long as they can exist. */
export const MAX_FRAMES_PER_SESSION = 1024;

/**
 * Keeps `frameOwners` to the frames that can still exist: a page's main frame committing a new
 * document takes every frame of the old one with it, a detached session takes all of its frames,
 * and a page that keeps creating frames without navigating keeps only its most recent ones.
 */
export function createSessionFrames(frameOwners: Map<string, string>) {
  const bySession = new Map<string, Set<string>>();
  const framesOf = (session: string) => {
    let frames = bySession.get(session);
    if (!frames) bySession.set(session, (frames = new Set()));
    return frames;
  };
  /** A frame swapped into another process is reported by both sessions; the other keeps it. */
  const drop = (frame: string) => {
    for (const frames of bySession.values()) if (frames.has(frame)) return;
    frameOwners.delete(frame);
  };
  const forget = (frames: Set<string>, frame: string) => {
    frames.delete(frame);
    drop(frame);
  };
  /** The frame is the session's most recent one. */
  const started = (session: string, frame: string, owner: string): void => {
    const frames = framesOf(session);
    frames.delete(frame);
    frames.add(frame);
    frameOwners.set(frame, owner);
    for (const oldest of frames) {
      if (frames.size <= MAX_FRAMES_PER_SESSION) break;
      forget(frames, oldest);
    }
  };
  return {
    /** Also of a frame that never shows anything, as its address turns out to be a download. */
    started,
    navigated(session: string, frame: { id: string; parentId?: string }, owner: string): void {
      const frames = framesOf(session);
      if (frame.parentId === undefined)
        for (const other of frames) if (other !== frame.id) forget(frames, other);
      started(session, frame.id, owner);
    },
    detached(session: string): void {
      const frames = bySession.get(session);
      bySession.delete(session);
      for (const frame of frames ?? []) drop(frame);
    },
    /** Sessions with frames kept (tests). */
    get sessions(): number {
      return bySession.size;
    },
  };
}

/** The CDP session of the page that shows `tab` now, if a page still does. */
function sessionShowing(account: VoiceTarget, tab: string): string | undefined {
  return [...account.sessionTargets].find(([, target]) => target === tab)?.[0];
}

/** Sends a microphone state or sound to the page showing `tab`, if it still does. */
export function sendVoice(
  account: VoiceTarget,
  tab: string,
  value: { state: boolean } | { pcm: string },
): void {
  const session = sessionShowing(account, tab);
  if (session)
    void callAgentBridge(account.browser, session, "voice", [value]).catch(() => {
      // The page navigated away, which ends its use of the microphone as well.
    });
}

/** Delivers a website-notification message (NotifyAgentIn) to a page's agent. */
export function sendNotify(account: VoiceTarget, tab: string, value: object): void {
  const session = sessionShowing(account, tab);
  if (session)
    void callAgentBridge(account.browser, session, "notify", [value]).catch(() => {
      // The page navigated away; its next document says hello again.
    });
}
