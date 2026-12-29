/**
 * The client gateway's composition root: independent workspaces over one Chrome per account.
 * Sessions on one account share its login profile. Profiles separate site storage; shared
 * infrastructure is not an unlinkability guarantee.
 *
 * This file only builds the parts and wires them together:
 * - gateway-settings.ts: the environment variables used here, checked before anything is opened
 * - auth/session-access.ts: who is asking, and which workspaces and profiles are theirs
 * - session/runtime-registry.ts: starting and ending workspace browsers, and their locking rules
 * - session/client-runtime.ts: one workspace's browser
 * - browser/account-pool.ts: one Chrome per profile
 * - ws/viewer-hub.ts: viewers and their WebSocket messages
 * - page-asks.ts: the cards on which a person answers a page: a passkey request (passkey/relay.ts)
 *   or a dialog (page-dialogs.ts)
 * - routes/*: the workbench HTTP routes; http-errors.ts answers their errors
 */
import Fastify from "fastify";
import { createHmac, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isClientSlot, type FrontendUser } from "@mirror/protocol";
import { registerAccountRoutes } from "./auth/account-routes";
import { createSessionGuard } from "./auth/middleware";
import { createOidc } from "./auth/oidc";
import { createSessionAccess } from "./auth/session-access";
import { createUserGate } from "./auth/user-gate";
import { createUserStore } from "./auth/users";
import { createAssetCache } from "./assets/cache";
import { assetSessions, createAssetFetcher } from "./assets/fetch";
import { registerAssetRoutes } from "./assets/route";
import { ANY_SESSION_TAB, assetPath } from "./assets/token";
import { createAccountPool, HUNG_CHECK_MS, sendNotify } from "./browser/account-pool";
import { BROWSER_PLATFORMS, type BrowserPlatform } from "./browser/identity";
import { createGrabSlots } from "./browser/pixel-window";
import { separateDefaultProfile } from "./browser/profile-directory";
import { createCpaBrokerDriver } from "./cpa/broker-client";
import { createCpaBrowserOAuth } from "./cpa/browser-oauth";
import { createCpaExits } from "./cpa/exits";
import { registerCpaManagementRoutes } from "./cpa/management";
import { registerCpaInferenceRoutes, registerCpaRoutes } from "./cpa/routes";
import { createCpaRuntime } from "./cpa/runtime";
import { createCpaStore } from "./cpa/store";
import { registerDownloadRoutes } from "./downloads";
import { createProxyCatalog, ProxyCatalogError } from "./egress/catalog";
import { createNodeBindings } from "./egress/node-bindings";
import { registerProxyRoutes } from "./egress/routes";
import { createRuntimeClient } from "./egress/runtime-client";
import { createExitChecker, createExitCheckLimiter } from "./egress/probe-limit";
import { createScopedExits } from "./egress/scoped-exits";
import { gatewaySettings } from "./gateway-settings";
import { registerErrorHandler } from "./http-errors";
import { createMailboxService, registerMailboxRoutes, RESEND_WEBHOOK_PATH } from "./mail/mailboxes";
import { createResourceMonitor } from "./monitor/headroom";
import { createResourceSampler } from "./monitor/resources";
import { createServerStatus } from "./monitor/server-status";
import { every } from "./periodic";
import { createPixelCapacity } from "./px-capacity";
import {
  registerRemoteCcRoutes,
  REMOTE_CC_TOKEN_PATH,
  revokeRemoteCcWithAccess,
} from "./remote-cc/routes";
import { createRemoteCcStore, RemoteCcError } from "./remote-cc/store";
import { createRemoteCcBrowser } from "./remote-cc/workspace-browser";
import { registerAdminRoutes } from "./routes/admin-routes";
import type { GatewayContext } from "./routes/context";
import { registerE2eRoutes } from "./routes/e2e-routes";
import { createProfileActions, registerProfileRoutes } from "./routes/profile-routes";
import { registerSessionRoutes, sessionRouteGuard } from "./routes/session-routes";
import { createWorkspaceErrors } from "./routes/workspace-errors";
import { createNotifyRelay } from "./notify/relay";
import { registerNotifyRoutes } from "./notify/routes";
import { createPageAsks } from "./page-asks";
import { createPasskeyRelay } from "./passkey/relay";
import { registerPasskeyRoutes } from "./passkey/routes";
import { createPasskeyStore } from "./passkey/store";
import { registerUploadRoutes } from "./uploads";
import { registerSecurityHeaders } from "./security-headers";
import { registerViewerStatic, viewerBuildId } from "./serving";
import { createClientRuntime, type ClientRuntime } from "./session/client-runtime";
import { sharedTreeBudget } from "./hub/live-tree/budget";
import type { LiveTreeOptions } from "./hub/tabhub";
import { createBusyPages } from "./session/busy-pages";
import { createClientSessions } from "./session/clients";
import { createIdleReaper } from "./session/idle-reaper";
import { createLifecycleLock } from "./session/lifecycle-lock";
import { createProfileStore } from "./session/profiles";
import { ACCOUNT_IDLE_CLOSE_MS } from "./session/resource-policy";
import { createSessionRuntimeRegistry } from "./session/runtime-registry";
import { createTabRester } from "./session/tab-rester";
import { createViewerHub } from "./ws/viewer-hub";

/**
 * How long a request may still run once the gateway stops. A streamed reply can take minutes, and
 * the browsers close after it, within the 25 s the service gets before it is killed.
 */
const REQUEST_DRAIN_MS = 5000;

export async function startClientGateway(
  options: {
    listen?: boolean;
    signals?: boolean;
    resourceSampler?: ReturnType<typeof createResourceSampler>;
  } = {},
) {
  // First, so that a malformed variable stops the gateway before anything is opened.
  const settings = gatewaySettings();
  const { e2e, publicOrigin, runtimeSocket } = settings;
  const { enabled: liveTreeEnabled, totalMaxBytes, ...treeLimits } = settings.liveTree;
  const liveTreeOptions: LiveTreeOptions | false = liveTreeEnabled && {
    ...treeLimits,
    budget: sharedTreeBudget(totalMaxBytes),
  };
  const managedProfile = !settings.dataDir;
  const profile = settings.dataDir ?? (await mkdtemp(join(tmpdir(), "mirror-clients-")));
  // Other accounts keep their profiles beside the default one.
  const accountsDir = settings.accountsDir ?? `${profile}-accounts`;
  const defaultBrowserDirectory = await separateDefaultProfile(profile);
  const { browserEngine } = settings;
  const platforms: readonly BrowserPlatform[] =
    browserEngine === "aliasmode" && runtimeSocket ? BROWSER_PLATFORMS : ["windows"];
  const accountStore = await createProfileStore({
    file: join(profile, "accounts.json"),
    maxProfiles: Infinity,
    legacyIdentitySecret: settings.authSecret ?? "",
    browserEngine,
    fingerprintPlatform: platforms[0]!,
  });
  const usersDb = settings.usersDb ?? join(profile, "users.sqlite");
  const userStore = await createUserStore({
    file: usersDb,
    bootstrapUsername: settings.bootstrapAdmin.username,
    bootstrapPassword: settings.bootstrapAdmin.password,
  });
  const profileUser = (id: string) => userStore.getUser(userStore.profileOwner(id)!);
  const mailbox = await createMailboxService({
    file: usersDb === ":memory:" ? usersDb : join(dirname(usersDb), "mailboxes.sqlite"),
    ...settings.mail,
  });
  userStore.claimLegacyProfiles(
    accountStore.all().map((record) => record.id),
    userStore.bootstrapAdmin.id,
  );
  const lock = createLifecycleLock();
  const networkRuntime = createRuntimeClient({ socketPath: runtimeSocket });
  const exits = createScopedExits(networkRuntime);
  const ownerOfInstance = (instance: { ownerId?: string | null }) =>
    instance.ownerId ? userStore.getUser(instance.ownerId) : userStore.bootstrapAdmin;
  const cpaStore = settings.cpaBrokerSocket
    ? await createCpaStore({
        file: join(profile, "cpa.sqlite"),
        legacySharedKeyOwnerId: userStore.bootstrapAdmin.id,
      })
    : undefined;
  const proxyCatalog = await createProxyCatalog({
    file: join(profile, "proxy-sources.json"),
    allowPrivateSubscriptionTargets: settings.allowPrivateSubscriptions,
    usernameFor: (id) => userStore.getUser(id)?.username,
    endpointForNode: async (id, node, user) => {
      if (!runtimeSocket)
        throw new ProxyCatalogError(503, "PROXY_RUNTIME_DISABLED", "请在部署中启用独立出口运行时");
      return exits.start(user.id, id, node);
    },
    ...createNodeBindings({
      profiles: () => accountStore.all(),
      countCredentials: (ids) => cpaStore?.countCredentialBindings(ids) ?? 0,
      leaveNodes: (ids) => profiles.leaveNodes(ids),
      restoreCredentials: async (ids) =>
        (await cpaRuntime?.restoreBindings(ids, ownerOfInstance))?.failures ?? [],
    }),
  });
  /** Each check of a node starts its own probe egress; these are bounded per user and in all. */
  const exitChecks = createExitCheckLimiter();
  const exitChecker = createExitChecker({ runtime: networkRuntime, limiter: exitChecks });
  // The node lookup refuses one the user may not use, unchanged, before any probe starts.
  const checkProxy = async (user: FrontendUser, id: string) =>
    exitChecker.check(user.id, id, proxyCatalog.getNodeConfig(user, id));
  const cpaRuntime = cpaStore
    ? createCpaRuntime({
        store: cpaStore,
        driver: createCpaBrokerDriver(settings.cpaBrokerSocket!),
        ...createCpaExits({
          catalog: proxyCatalog,
          network: networkRuntime,
          bootstrapAdmin: () => userStore.bootstrapAdmin,
        }),
        userEnabled: (id) => userStore.getUser(id)?.enabled === true,
        userName: (id) => userStore.getUser(id)?.username,
      })
    : undefined;
  const cpaOAuth =
    cpaRuntime &&
    createCpaBrowserOAuth({
      runtime: cpaRuntime,
      profileUser,
      profileNode: (id) => accountStore.get(id)?.proxyId,
      publish: (sid, tab, status) => hub.publish(sid, { t: "cpa-oauth", tab, status }),
    });
  // Beside the rest of the start: the workbench needs neither these instances nor their exits, each
  // of which takes seconds. Whatever else is done to an instance waits for this (its lifecycle lock).
  void cpaRuntime?.restore(ownerOfInstance).then(
    ({ failures }) => {
      if (failures.length) console.error("Some CPA exits could not be restored:", failures);
    },
    (error: unknown) => console.error("CPA exits could not be restored:", error),
  );
  const remoteCcStore = await createRemoteCcStore({ file: join(profile, "remote-cc.sqlite") });
  revokeRemoteCcWithAccess(userStore, remoteCcStore);
  const app = Fastify({ logger: false, trustProxy: settings.trustedProxies });
  registerErrorHandler(app);
  registerSecurityHeaders(app);
  const key = settings.authSecret ? Buffer.from(settings.authSecret) : randomBytes(32);
  const sessionGuard = createSessionGuard({ key });
  const passkeyStore = await createPasskeyStore({
    file: join(profile, "passkeys.sqlite"),
    key: createHmac("sha256", key).update("passkeys").digest(),
  });
  let e2eIdleOffset = 0;
  const sessionNow = () => Date.now() + e2eIdleOffset;
  const clientSessions = await createClientSessions({
    file: join(profile, "client-sessions.json"),
    now: sessionNow,
  });
  if (!e2e)
    await clientSessions.migrateOwners((owner) =>
      owner.startsWith("device-") ? `${userStore.bootstrapAdmin.id}/${owner}` : owner,
    );
  const resourceSampler = options.resourceSampler ?? createResourceSampler();
  const resources = createResourceMonitor(resourceSampler, await resourceSampler.sample());
  /** Memory admission for a workspace on the profile, or for its browser. */
  const memoryShort = async (profileId: string, extraBytes?: number) => {
    const short = await resources.memoryShort(extraBytes);
    if (short) void makeRoom(profileId).catch(reported("making room"));
    return short;
  };
  /**
   * For the next try, after a refusal: the browsers nobody uses close or, where there is none, the
   * longest idle offline workspace goes to sleep. That of the profile asked for stays, as opening it
   * again would take more than closing it frees.
   */
  const makeRoom = (wanted: string) =>
    lock.run(async () => {
      if (stopping) return;
      const inUse = (id: string) => id === wanted || registry.profileInUse(id);
      if ((await accounts.closeUnusedLocked(inUse, 0)) === 0) idleReaper.pressure();
    });
  let stopping = false;
  const isStopping = () => stopping;
  const report = (message: string, error: unknown) => {
    // A window that only starts a download closes itself while its setup is still being answered.
    if (error instanceof Error && error.name === "TargetCloseError") return;
    if (!stopping) console.error(message, error);
  };
  const reported = (message: string) => (error: unknown) => report(message, error);

  // ---------------------------------------------------------------- who is asking
  const access = createSessionAccess<ClientRuntime>({
    e2e,
    key,
    bootstrapAdmin: () => userStore.bootstrapAdmin,
    signedInUser: (request) => gate.currentUser(request),
    deviceSession: (request) => sessionGuard.session(request),
    sessions: clientSessions,
    profileOwner: (id) => userStore.profileOwner(id),
    isStopping,
    isClosing: (sid): boolean => registry.isClosing(sid),
    runtimeOf: (sid): ClientRuntime | undefined => registry.get(sid),
  });
  const { currentOwner, currentUser } = access;
  const oidc =
    settings.oidc &&
    createOidc(settings.oidc, {
      store: userStore,
      key: createHmac("sha256", key).update("single sign-on").digest(),
    });
  const gate = createUserGate({
    store: userStore,
    publicOrigin,
    oidc,
    cookiesOnSuccess: (request) => [access.deviceCookie(request)],
    knownDevice: (request) => access.knownDevice(request),
    async onLogout(request, user) {
      // The device is forgotten with this, so nobody could come back to a session on it: neither
      // the user, nor whom he acted as, nor who was signed in here before.
      const device = user && access.knownDevice(request);
      if (device)
        await registry.releaseDevice(device, (error) =>
          report("workspace of a signed-out device", error),
        );
    },
  });
  app.addHook("preHandler", async (request, reply) => {
    if (stopping) return reply.code(503).send({ error: "服务正在重启，请稍后重试" });
    if (e2e) return;
    if (cpaRuntime && request.url.startsWith("/v1/")) return;
    // Bearer-token API for remote-cc; the routes authenticate every request themselves.
    if (request.url.startsWith(REMOTE_CC_TOKEN_PATH)) return;
    if (
      mailbox.enabled &&
      request.method === "POST" &&
      request.routeOptions.url === RESEND_WEBHOOK_PATH
    )
      return;
    await gate.preHandler.call(app, request, reply);
    if (reply.sent) return;
    // Upgrade old single-workspace cookies to a stable authenticated device identity.
    if (gate.isSignedIn(request.raw) && !currentOwner(request.raw))
      reply.header("set-cookie", access.deviceCookie(request.raw));
  });

  // ---------------------------------------------------------------- workspaces and browsers
  const registry = createSessionRuntimeRegistry<ClientRuntime>({
    lock,
    sessions: clientSessions,
    isStopping,
    isOnline: (sid) => hub.onlineSessions().has(sid),
    mayRun(record): boolean {
      const userId = access.userIdForOwner(record.owner);
      return (
        !!userId &&
        userStore.getUser(userId)?.enabled === true &&
        access.ownsProfile(userId, clientSessions.profileOf(record.sid))
      );
    },
    now: sessionNow,
    start: (record, start) =>
      createClientRuntime(
        {
          e2e,
          sessions: clientSessions,
          memoryShort: () => memoryShort(clientSessions.profileOf(record.sid)),
          openAccount: (id) => accounts.open(id),
          publish: (sid, message) => hub.publish(sid, message),
          isDriver: (viewerId, sid) => hub.isDriver(viewerId, sid),
          backlogged: (sid) => hub.backlogged(sid),
          behind: (sid) => hub.behind(sid),
          isSeen: (sid) => hub.isSeen(sid),
          serverBusy: () => resources.current().cpuPercent,
          yieldPictures: () => hub.yieldPictures(),
          sendViewer: (viewerId, sid, message) => hub.sendViewer(viewerId, sid, message),
          liveTree: liveTreeOptions,
          catchUpViewers: (sid, tab, tabHub) => hub.catchUpViewers(sid, tab, tabHub),
          asks,
          pixelCapacity,
          grabSlots,
          displayGrabbable: settings.displayGrabbable,
          display: settings.display,
          rtc: settings.rtc,
          startUrl: settings.startUrl,
          onNavigated: (account, sid, { tab, url }) =>
            void cpaOAuth?.capture(account.id, sid, tab, url),
          onPageGone: (sid, tab) => hub.pageGone(sid, tab),
          onTabClosed: (sid, tab) => {
            hub.forgetTab(sid, tab);
            notifications.forgetTab(sid, tab);
          },
          report,
        },
        record,
        start,
      ),
    async disconnect(sid, ended) {
      hub.disconnectSession(sid, ended);
      await assetFetcher.closeSession(sid);
    },
    closeWindows: (sid, runtime) =>
      accounts.closeWorkspaceWindows(sid, clientSessions.profileOf(sid), runtime),
    forget: (sid) => {
      hub.forgetSession(sid);
      notifications.forgetSession(sid);
    },
    onChange: () => hub.broadcastStatus(),
  });
  const workspacesOn = (profileId: string) =>
    [...registry.values()].filter((runtime) => runtime.account.id === profileId);
  /** Tells each profile's display whether anybody looks at a session of the profile. */
  function tellDisplays() {
    const online = hub.onlineSessions();
    for (const { id, display } of accounts.values())
      display?.setSeen(workspacesOn(id).some(({ sid }) => online.has(sid)));
  }
  const asks = createPageAsks({
    sendDriver: (sid, message) => hub.sendDriver(sid, message),
    publish: (sid, message) => hub.publish(sid, message),
  });
  const passkeys = createPasskeyRelay({ store: passkeyStore, workspacesOn, asks, report });
  const accounts = createAccountPool({
    e2e,
    defaultBrowserDirectory,
    accountsDir,
    headful: settings.headful,
    externalBrowserUrl: settings.externalBrowserUrl,
    runtimeEnabled: !!runtimeSocket,
    claudeStandIn: settings.claudeStandIn,
    profiles: accountStore,
    profileUser,
    proxyCatalog,
    checkedExitZone: exitChecker.checkedZone,
    memoryShort,
    isPhoneSession: (sid) => clientSessions.get(sid)?.phone === true,
    isClosing: (sid) => registry.isClosing(sid),
    workspacesOn,
    themeOf: (sid) => registry.get(sid)?.theme.current() ?? "auto",
    publish: (sid, message) => hub.publish(sid, message),
    onVoice: (sid, tab, message, account) => hub.onVoice(sid, tab, message, account),
    onNotify: (sid, tab, message) => notifications.onAgent(sid, tab, message),
    passkeys,
    report,
  });
  /** Website notifications from the session's pages to its viewers' devices (notify/relay.ts). */
  const notifications = createNotifyRelay({
    sendAgent(sid, tab, value) {
      const runtime = registry.get(sid);
      if (runtime && runtime.account.pool.ownerOf(tab) === sid)
        sendNotify(runtime.account, tab, value);
    },
    looking: (sid) => hub.onlineSessions().has(sid),
    iconUrl(sid, url, documentOrigin) {
      const key = registry.isClosing(sid) ? undefined : registry.get(sid)?.assetKey;
      if (key === undefined) return undefined;
      return assetPath(
        { url, sessionId: sid, tabId: ANY_SESSION_TAB, documentUrl: `${documentOrigin}/` },
        key,
      );
    },
    activate: (sid, tab) =>
      void hub.activateTab(sid, tab).catch((error) => report("notification tab activation", error)),
  });
  const grabSlots = createGrabSlots();
  const pixelCapacity = createPixelCapacity({
    maxActive: Infinity,
    onChange() {
      for (const sid of registry.sids())
        hub.publish(sid, { t: "px-capacity", available: pixelCapacity.available() });
      hub.broadcastStatus();
    },
  });
  const status = createServerStatus({
    resources: resources.current,
    onlineOwners: () => hub.onlineOwnerCount(),
    allocated: () => clientSessions.all().length,
    pixelsActive: () => pixelCapacity.count(),
    exitFor: (sid) => registry.get(sid)?.account ?? accountStore.get(clientSessions.profileOf(sid)),
  });
  const hub = createViewerHub({
    server: app.server,
    e2e,
    publicOrigin,
    access,
    upgradeSignedIn: (request) =>
      gate.authorizeUpgrade(request) && sessionGuard.authorizeUpgrade(request),
    registry,
    sessions: clientSessions,
    pixelCapacity,
    status,
    touch: (sid) => idleReaper.touch(sid),
    // Read for each connection, so a viewer build replaced on disk is picked up without
    // restarting the gateway.
    build: () => viewerBuildId(settings.viewerRoot),
    isStopping,
    onPresence(sid) {
      notifications.presenceChanged(sid);
      tellDisplays();
    },
    asks,
    liveTree: liveTreeEnabled,
    report,
  });
  const busyPages = createBusyPages({
    authorizing: (profileId, address) => cpaOAuth?.authorizing(profileId, address) === true,
  });
  const idleReaper = createIdleReaper({
    sessions: () =>
      clientSessions
        .all()
        .filter((record) => registry.isStarted(record.sid))
        .map((record) => ({
          sid: record.sid,
          token: record,
          user: access.userIdForOwner(record.owner),
        })),
    isOnline: (sid) => hub.onlineSessions().has(sid),
    keepOffline: (userId) => userStore.getUser(userId)?.keepOffline ?? settings.idleKeepPerUser,
    isBusy: async (sid) => {
      const runtime = registry.get(sid);
      return runtime ? busyPages.session(runtime) : false;
    },
    release: (sid, token) => registry.sleep(sid, token),
    graceMs: settings.idleGraceMs,
    now: sessionNow,
    onError: (error) => report("idle client cleanup", error),
    onReleased: (sid, reason, offlineMs) =>
      console.log(`idle: ${sid} asleep (${reason}, offline ${Math.round(offlineMs / 60_000)} min)`),
  });
  const assetFetcher = createAssetFetcher({
    proxyFor: (ref) => registry.get(ref.sessionId)?.account.proxyUrl,
    send: (sessionId, method, params) => accounts.send(sessionId, method, params),
    sessionsFor: ({ sessionId, tabId, documentUrl }) => {
      const runtime = registry.get(sessionId);
      if (!runtime) return;
      const { targets, frames, account } = runtime;
      if (tabId !== ANY_SESSION_TAB && account.pool.ownerOf(tabId) !== sessionId) return;
      const sessions = assetSessions([...targets.values()], {
        ...(tabId === ANY_SESSION_TAB ? {} : { tabId }),
        shows: (session) => documentUrl !== undefined && frames.shows(session, documentUrl),
      });
      return (
        sessions && {
          ...sessions,
          known: frames.forAsset(sessions.page, sessions.others, documentUrl),
        }
      );
    },
  });

  // ---------------------------------------------------------------- routes
  gate.registerRoutes(app);
  registerMailboxRoutes(app, mailbox, (request: IncomingMessage) => currentUser(request)?.id);
  registerProxyRoutes(app, {
    catalog: proxyCatalog,
    currentUser: (request) => currentUser(request) ?? null,
    checkProxy,
  });
  if (cpaRuntime) {
    registerCpaRoutes(app, { runtime: cpaRuntime, currentUser });
    registerCpaManagementRoutes(app, { runtime: cpaRuntime, currentUser });
    registerCpaInferenceRoutes(app, cpaRuntime);
  }
  const remoteCc = registerRemoteCcRoutes(app, {
    store: remoteCcStore,
    secret: createHmac("sha256", key).update("remote-cc").digest(),
    // Users who only sign in through OIDC keep remote-cc only while they keep signing in there.
    userActive: (user) => !oidc || oidc.recentlySignedIn(user.id),
    publicOrigin: (request) =>
      publicOrigin ??
      `${request.headers["x-forwarded-proto"] === "http" ? "http" : "https"}://${request.headers.host}`,
    checkExit: (user, nodeId) =>
      checkProxy(user, nodeId).catch((error: unknown) => {
        if (error instanceof ProxyCatalogError && error.statusCode === 429)
          throw new RemoteCcError(429, "REMOTE_CC_EXIT_BUSY", error.message);
        throw error;
      }),
    saveExit: (profileId, metadata) => accountStore.setExitMetadata(profileId, metadata),
    browser: createRemoteCcBrowser({ registry, onlineSessions: () => hub.onlineSessions() }),
    currentUser,
    getUser: (id) => userStore.getUser(id),
    profilesFor: (user) =>
      userStore
        .listOwnedProfiles(user.id)
        .map((id) => accountStore.get(id))
        .filter((record) => record !== undefined),
    nodesFor: (user) =>
      proxyCatalog.listNodes(user).map((node) => ({
        id: node.id,
        name: node.name,
        proxy: proxyCatalog.getNodeConfig(user, node.id),
      })),
  });
  await registerViewerStatic(app, settings.viewerRoot);
  const requireSession = () => sessionRouteGuard(access);
  const { assetLimits } = settings;
  registerAssetRoutes(app, {
    keyForSession: (sid) => (registry.isClosing(sid) ? undefined : registry.get(sid)?.assetKey),
    cache: createAssetCache(join(profile, "asset-cache"), undefined, {
      maxEntryBytes: assetLimits.maxBytes,
    }),
    fetcher: assetFetcher,
    limits: assetLimits,
    lookup: runtimeSocket
      ? (hostname, ref) =>
          networkRuntime.resolveBrowser(clientSessions.profileOf(ref.sessionId), hostname)
      : undefined,
    preHandler: requireSession(),
  });
  registerDownloadRoutes(app, {
    preHandler: requireSession(),
    managerFor: (sid) =>
      isClientSlot(sid) ? accounts.get(clientSessions.profileOf(sid))?.downloads : undefined,
  });
  registerUploadRoutes(app, {
    preHandler: requireSession(),
    managerFor: (sid) => registry.get(sid)?.uploads,
  });
  registerNotifyRoutes(app, {
    relay: notifications,
    preHandler: requireSession(),
    authorized: (request, sid) => access.ownsSession(request, sid),
  });
  const ctx: GatewayContext = {
    assetLanes: () => assetFetcher.lanes(),
    lock,
    userStore,
    accountStore,
    clientSessions,
    mailbox,
    remoteCcStore,
    passkeyStore,
    cpaStore,
    cpaRuntime,
    proxyCatalog,
    networkRuntime,
    exits,
    access,
    registry,
    accounts,
    hub,
    workspace: createWorkspaceErrors({
      currentOwner,
      owned: (owner) => clientSessions.owned(owner),
      report,
    }),
    idleReaper,
    idleKeepDefault: settings.idleKeepPerUser,
    platforms,
    runtimeEnabled: !!runtimeSocket,
    checkProxy,
    exitChecks,
    requireSession,
    status,
    isStopping,
    report,
  };
  const profiles = createProfileActions(ctx);
  registerSessionRoutes(app, ctx, remoteCc);
  registerProfileRoutes(app, ctx, profiles);
  registerPasskeyRoutes(app, ctx);
  registerAdminRoutes(app, ctx, profiles);
  registerAccountRoutes(app, {
    attempts: gate.attempts,
    store: userStore,
    sessions: clientSessions,
    lifecycle: lock,
    currentUser,
    currentOwner,
    userIdForOwner: access.userIdForOwner,
    profileName: (id) => accountStore.get(id)?.name ?? id,
    onlineSessions: () => hub.onlineSessions(),
    stopSession: registry.releaseLocked,
    oidc: oidc ? { label: oidc.settings.label, issuer: oidc.settings.issuer } : undefined,
    onPasswordChanged: (userId) => hub.closeUserSessions(userId),
  });

  // ---------------------------------------------------------------- maintenance
  /** Sleeping sessions start their 24 h clock; profiles nobody uses close their Chrome. */
  const reapIdleResources = () =>
    lock.run(async () => {
      if (stopping) return;
      await registry.settleSleepingLocked((error) => report("sleeping client cleanup", error));
      await accounts.closeUnusedLocked((id) => registry.profileInUse(id), ACCOUNT_IDLE_CLOSE_MS);
    });
  if (e2e)
    registerE2eRoutes(app, ctx, {
      advance: (milliseconds) => (e2eIdleOffset += milliseconds),
      reap: reapIdleResources,
    });
  const closeDeadBrowsers = () =>
    lock.run(async () => {
      if (stopping) return;
      await accounts.closeDeadLocked(async (account, soon) => {
        for (const runtime of [...registry.values()])
          if (runtime.account === account)
            await registry
              .teardown(runtime.sid, {
                unopened: soon,
                onStopError: (error) => report("crashed workspace cleanup", error),
              })
              // One whose tabs could not be saved must not keep the others and Chrome from closing.
              .catch((error) => report("crashed workspace cleanup", error));
      });
    });
  // Revoked logins (logout, password/role/enabled change, deletion) and logins that change whom
  // they act as close their connections now; the periodic check below still catches logins that
  // simply expire. All are checked: a login that acts has connections under another user's id.
  const stopRevocationWatch = userStore.onLoginsRevoked(() => {
    hub.closeUnauthorized();
    notifications.closeUnauthorized();
  });
  const tabRester = createTabRester({
    afterMs: settings.tabRestMs,
    sids: () => registry.sids(),
    session: (sid) => {
      const runtime = registry.isLive(sid) ? registry.get(sid) : undefined;
      return (
        runtime && {
          tabs: runtime.tabs,
          isBusy: async (tab) =>
            !runtime.targets.has(tab) ||
            hub.usesMic(tab) ||
            pixelCapacity.holder(sid)?.tab === tab ||
            busyPages.page(runtime, tab),
        }
      );
    },
    isStopping,
    onRested: (sid) =>
      console.log(
        `idle: ${sid} background tab asleep (unseen ${Math.round(settings.tabRestMs / 60_000)} min)`,
      ),
    onError: (error) => report("background tab sleep", error),
  });
  const idleSweepMs = e2e ? 200 : 3000;
  const cpaWatch = cpaRuntime?.watch(ownerOfInstance);
  const periodic = [
    every(
      3000,
      () => {
        hub.closeUnauthorized();
        notifications.closeUnauthorized();
      },
      reported("expired sign-in check"),
    ),
    every(
      3000,
      async () => {
        await resources.sample();
        hub.broadcastStatus();
      },
      reported("resource sampling"),
    ),
    every(3000, tellDisplays, reported("display rates")),
    every(HUNG_CHECK_MS, accounts.killHung, reported("browser health check")),
    every(2000, closeDeadBrowsers, reported("browser health recovery")),
    every(idleSweepMs, idleReaper.sweep, reported("idle client cleanup")),
    every(idleSweepMs, tabRester.sweep, reported("background tab sleep")),
    every(idleSweepMs, reapIdleResources, reported("idle resource cleanup failed")),
  ];

  // ---------------------------------------------------------------- start and stop
  const signalHandlers = new Map<NodeJS.Signals, () => void>();
  const shutDown = async () => {
    stopping = true;
    for (const task of periodic) void task.stop();
    stopRevocationWatch();
    idleReaper.dispose();
    for (const [signal, handler] of signalHandlers) process.removeListener(signal, handler);
    /** Whatever one part does, the browsers and databases after it are still closed. */
    const step = async (part: string, close: () => unknown) => {
      try {
        await close();
      } catch (error) {
        console.error(`shutdown of ${part} failed`, error);
      }
    };
    await step("viewer connections", hub.close);
    await step("notifications", () => notifications.close());
    await step("asset fetches", assetFetcher.close);
    const cutOff = setTimeout(() => app.server.closeAllConnections(), REQUEST_DRAIN_MS);
    await step("HTTP server", () => app.close());
    clearTimeout(cutOff);
    await cpaWatch?.stop();
    await cpaRuntime?.drain();
    await lock.run(async () => {
      await registry.stopAll(
        () => step("browsers", accounts.closeAll),
        (error) => console.error("the tabs of a workspace were not saved", error),
      );
      await remoteCc.close();
      for (const [part, store] of Object.entries({
        userStore,
        cpaStore,
        remoteCcStore,
        passkeyStore,
        mailbox,
      }))
        await step(part, () => store?.close());
      if (managedProfile)
        for (const directory of settings.accountsDir ? [profile] : [profile, accountsDir])
          await step(directory, () => rm(directory, { recursive: true, force: true }));
    });
  };
  let stopPromise: Promise<void> | undefined;
  const stop = (): Promise<void> => (stopPromise ??= shutDown());
  if (options.signals !== false)
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      const handler = () => void stop().finally(() => process.exit(0));
      signalHandlers.set(signal, handler);
      process.once(signal, handler);
    }
  const { host, port } = settings;
  try {
    if (options.listen !== false) {
      await app.listen({ host, port });
      console.log(`multi-client gateway listening at http://${host}:${port}`);
    } else await app.ready();
    return { app, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
