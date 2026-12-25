/**
 * The workbench's HTTP API, once for both sides: every JSON route a page calls, with the `query` and
 * `body` it takes and the `reply` it gives (void: 204). The viewer can only call what is listed here
 * (viewer/src/api.ts) and the gateway's handlers are typed by it (gateway/src/api-route.ts), so a
 * change on one side alone fails the type check.
 *
 * Not here: file transfers and the notification feed, which are not JSON calls, and the routes
 * remote-cc itself calls (docs/remote-cc.md).
 */
import type { SavedPasskey } from "./passkey";
import type { Viewport } from "./viewport";
import type { Down, ServerStatusMsg } from "./wire";

export interface Api {
  "POST /logout": { reply: void };
  "GET /api/me": { reply: MyAccount };
  "POST /api/me/password": {
    body: { currentPassword: string; password: string };
    reply: void;
  };
  "GET /api/me/sessions": { reply: { sessions: BrowserSession[] } };
  "DELETE /api/me/sessions/:sid": { reply: void };
  /** Acts as another user, until DELETE /api/me/acting. */
  "POST /api/admin/acting": { body: { userId: string }; reply: void };
  "DELETE /api/me/acting": { reply: void };

  "GET /api/admin/overview": { reply: AdminOverview };
  "DELETE /api/admin/sessions/:sid": { reply: void };
  "POST /api/users": { body: NewUser; reply: FrontendUser };
  "PATCH /api/users/:id": { body: UserChanges; reply: FrontendUser };
  "DELETE /api/users/:id": { reply: void };
  "GET /api/users/:id/mailboxes": { reply: Mailboxes };
  "POST /api/users/:id/mailboxes": {
    body: { address: string; label?: string };
    reply: { address: MailboxAddress };
  };

  /** `sid`: the session whose account is the `current` one. */
  "GET /api/accounts": { query?: { sid?: string }; reply: AccountList };
  "POST /api/accounts": {
    body: { name: string; proxyId?: string; platform?: BrowserPlatform };
    reply: Pick<AccountInfo, "id" | "name" | "platform" | "browserEngine"> & {
      proxyId?: string | null;
    };
  };
  "PATCH /api/accounts/:id": { body: { name: string }; reply: { name: string } };
  "DELETE /api/accounts/:id": { reply: void };
  "PATCH /api/accounts/:id/proxy": {
    body: { proxyId: string | null };
    reply: { proxyId: string | null };
  };
  "PATCH /api/accounts/:id/platform": {
    body: { platform: BrowserPlatform };
    reply: { platform: BrowserPlatform };
  };
  "PATCH /api/accounts/:id/claude-extension": {
    body: { enabled: boolean };
    reply: { enabled: boolean };
  };
  /** Through its running browser, or else through its node. */
  "POST /api/accounts/:id/exit/check": {
    reply: { scope: "browser" | "node"; health: ExitHealth };
  };
  "GET /api/accounts/:id/passkeys": { reply: { passkeys: SavedPasskey[] } };
  "DELETE /api/accounts/:id/passkeys/:passkey": { reply: void };

  "GET /api/status": { query?: { sid?: string }; reply: ServerStatusMsg };
  "POST /api/client/session": { body: ClientSessionRequest; reply: ClientSession };
  "DELETE /api/client/session/:sid": { reply: void };
  "POST /api/client/session/:sid/account": {
    body: { account: string };
    reply: { account: string };
  };
  "POST /api/client/session/:sid/cpa/oauth": {
    body: { instanceId: string; state: string };
    reply: Done;
  };
  "POST /api/client/session/:sid/remote-cc/logins/:id/open": { reply: Done };
  /** null: this gateway has not been told it, as after a restart. */
  "GET /s/:sid/theme": { reply: { theme: ThemePreference | null } };
  "POST /s/:sid/theme": {
    body: { theme: ThemePreference; systemDark: boolean };
    reply: { applied: boolean };
  };
  "GET /s/:sid/downloads": { reply: Extract<Down, { t: "download" }>[] };
  "DELETE /s/:sid/downloads/:id": { reply: void };
  /** Opens the page's attachment input, for files dropped or pasted here. */
  "POST /s/:sid/uploads/prepare": {
    body: { tab: string };
    reply: Extract<Down, { t: "filepick" }>;
  };

  "GET /api/proxies": { reply: { proxies: ProxyNodeInfo[] } };
  "POST /api/proxies/:id/check": { reply: { health: ExitHealth } };
  "GET /api/proxy-sources": { reply: { sources: ProxySourceInfo[] } };
  "POST /api/proxy-sources": { body: ProxySourceInput; reply: { source: ProxySourceChange } };
  "PATCH /api/proxy-sources/:id": {
    body: Partial<ProxySourceInput>;
    reply: { source: ProxySourceChange };
  };
  "DELETE /api/proxy-sources/:id": { reply: void };
  "POST /api/proxy-sources/:id/refresh": { reply: { source: ProxySourceChange } };
  "GET /api/proxy-sources/:id/usage": { reply: { usage: ProxySourceUsage } };

  "GET /api/cpa/instances": { reply: { instances: CpaInstanceInfo[] } };
  "POST /api/cpa/instances": {
    body: { scope: CpaInstanceInfo["scope"] };
    reply: { instance: CpaInstanceInfo };
  };
  "POST /api/cpa/instances/:id/start": { reply: { instance: CpaInstanceInfo } };
  "POST /api/cpa/instances/:id/stop": { reply: { instance: CpaInstanceInfo } };
  "POST /api/cpa/instances/:id/check": { reply: { instance: CpaInstanceInfo } };
  "GET /api/cpa/instances/:id/credentials": { reply: { credentials: CpaCredential[] } };
  "DELETE /api/cpa/instances/:id/credentials": { query: { name: string }; reply: Done };
  "PATCH /api/cpa/instances/:id/credentials/status": {
    body: { name: string; disabled: boolean };
    reply: Done;
  };
  "PATCH /api/cpa/instances/:id/credentials/proxy": {
    body: { name: string; proxyId: string };
    reply: Done;
  };
  "GET /api/cpa/instances/:id/oauth": { reply: { sessions: CpaPendingOAuth[] } };
  "POST /api/cpa/instances/:id/oauth": {
    body: { provider: "claude"; proxyId: string };
    reply: { status: "ok"; url: string; state: string };
  };
  "GET /api/cpa/instances/:id/oauth/status": {
    query: { state: string };
    reply: { status: "wait" | "ok" | "error"; error?: string };
  };
  "POST /api/cpa/instances/:id/oauth/callback": {
    body: { state: string; code?: string; redirectUrl?: string; error?: string };
    reply: Done;
  };
  "POST /api/cpa/instances/:id/oauth/cancel": { reply: { instance: CpaInstanceInfo } };
  "GET /api/cpa/instances/:id/keys": { reply: { keys: CpaKeyInfo[] } };
  "POST /api/cpa/instances/:id/keys": {
    body: { name: string };
    reply: { key: CpaKeyInfo & { token: string } };
  };
  "DELETE /api/cpa/instances/:id/keys/:keyId": { reply: Done };

  "GET /api/remote-cc/tokens": { reply: { tokens: RemoteCcToken[] } };
  "DELETE /api/remote-cc/tokens/:id": { reply: void };
  "GET /api/remote-cc/devices/:code": { reply: { request: RemoteCcDeviceRequest } };
  "POST /api/remote-cc/devices/:code/approve": { reply: Done };
  "POST /api/remote-cc/devices/:code/deny": { reply: Done };
  "GET /api/remote-cc/logins": { reply: { logins: RemoteCcLogin[] } };
  "DELETE /api/remote-cc/logins/:id": { reply: void };

  "GET /api/me/mailboxes": { reply: Mailboxes };
  "POST /api/me/mailboxes": {
    body: { label: string; localPart?: string; domain?: string };
    reply: { address: MailboxAddress };
  };
  "DELETE /api/me/mailboxes/:addressId": { reply: void };
  "POST /api/me/mailboxes/claims": { body: { address: string }; reply: { address: string } };
  "POST /api/me/mailboxes/claims/confirm": {
    body: { address: string; code: string };
    reply: { address: MailboxAddress };
  };
  "GET /api/me/mailboxes/:addressId/messages": { reply: { messages: MailboxMessageSummary[] } };
  "GET /api/me/mailboxes/:addressId/messages/:messageId": { reply: { message: MailboxMessage } };
}

export type ApiRoute = keyof Api;
type ParamNames<Path extends string> = Path extends `${infer Segment}/${infer Rest}`
  ? ParamNames<Segment> | ParamNames<Rest>
  : Path extends `:${infer Name}`
    ? Name
    : never;
/** A value for each `:name` in the route's path. */
export type ApiParams<R extends ApiRoute> = Record<ParamNames<R>, string>;

interface Done {
  ok: true;
}

/** What goes with each file of `POST /s/:sid/u/:key`: numbers in digits, text URI-encoded. */
export type UploadHeaders = Record<
  | "x-mirror-file-index"
  | "x-mirror-file-count"
  | "x-mirror-file-size"
  | "x-mirror-total-size"
  | "x-mirror-file-name"
  | "x-mirror-file-type",
  string
>;
/** In characters, the name as sent and the type as it is. */
export const MAX_UPLOAD_NAME_LENGTH = 2_048;
export const MAX_UPLOAD_TYPE_LENGTH = 256;

// ------------------------------------------------------------------ users
export type UserRole = "admin" | "user";

/** A user of the workbench. Browser-site credentials stay inside each user's Chrome profile. */
export interface FrontendUser {
  id: string;
  username: string;
  role: UserRole;
  enabled: boolean;
  createdAt: number;
  maxSessions: number | null;
  /** Offline sessions kept running at once; null follows MIRROR_IDLE_KEEP_PER_USER. */
  keepOffline: number | null;
  /** The administrator whose login this is, while it acts as this user. */
  actedBy?: string;
}

export interface NewUser {
  username: string;
  password: string;
  role: UserRole;
  maxSessions?: number | null;
  keepOffline?: number | null;
}

export type UserChanges = Partial<NewUser> & { enabled?: boolean };

export interface MyAccount {
  user: FrontendUser;
  hasPassword: boolean;
  /** Single sign-on when configured: its button label and the linked external accounts. */
  sso: { label: string; linked: { email: string | null; lastLoginAt: number }[] } | null;
}

export interface AdminSession extends BrowserSession {
  /** Not known for a session older than user accounts. */
  userId?: string;
  username: string;
  running: boolean;
}

export interface AdminOverview {
  users: (FrontendUser & {
    profileCount: number;
    sessionCount: number;
    onlineSessions: number;
    /** The linked single sign-on account's email ("" if unknown); null if none. */
    sso: string | null;
  })[];
  sessions: AdminSession[];
  /** Offline sessions kept per user when a user has no number of their own. */
  keepOfflineDefault: number;
  resources: ServerStatusMsg;
  runningProfiles: number;
  /** For whoever looks into a problem; no page shows them. */
  assetLanes: object;
  pageSync: object;
}

// ------------------------------------------------------------------ sessions
/** Session identifiers remain stable across reconnects and gateway restarts. */
export type ClientSlot = `client-${number}`;

export function isClientSlot(value: unknown): value is ClientSlot {
  return (
    typeof value === "string" &&
    /^client-[1-9]\d*$/.test(value) &&
    Number.isSafeInteger(Number(value.slice("client-".length)))
  );
}

export interface ClientSessionRequest {
  /** This tab's own key: the same one comes back to the same session. */
  clientKey: string;
  sid?: string;
  /**
   * The browser configuration a new session starts with. Without it, and with no session to come
   * back to, the only one; where there are several the answer is 409 PROFILE_REQUIRED.
   */
  account?: string;
  /** The room there is for its pages, so that the first opens at that size. */
  view?: Viewport;
}

export interface ClientSessionLabel {
  sid: ClientSlot;
  label: string;
}

export interface ClientSession extends ClientSessionLabel {
  account: string;
  sharedAccount: true;
}

/** One of a user's sessions, on any device. */
export interface BrowserSession extends ClientSessionLabel {
  profileId: string;
  profileName: string;
  currentDevice: boolean;
  online: boolean;
  createdAt: number;
}

export type ThemePreference = "auto" | "light" | "dark";

// ------------------------------------------------------------------ browser configurations
export type BrowserPlatform = "windows" | "macos" | "linux";

/** Where an exit comes out, when it was last asked. */
export interface ExitMetadata {
  timeZone: string;
  exitCity?: string;
  exitCountry?: string;
  exitIp?: string;
  checkedAt?: number;
}

export interface ExitHealth extends Partial<ExitMetadata> {
  status: "unchecked" | "checking" | "healthy" | "error";
  error?: string;
  browserTimeZone?: string;
}

export interface AccountInfo extends Partial<ExitMetadata> {
  id: string;
  name: string;
  platform: BrowserPlatform;
  browserEngine: "aliasmode" | "chromium";
  /** Whether its Chrome is running now. */
  running: boolean;
  /** How many sessions, on any device, use it. */
  sessions: number;
  onlineSessions: number;
  /** Whether it is signed in to Claude. */
  signedIn: boolean;
  /** The Claude account it is signed in as, once seen. */
  email: string | null;
  /** Claude explicitly rejected the account, for example because it was disabled. */
  unavailable: boolean;
  proxyId: string | null;
  /** null when the node is gone. */
  proxyName: string | null;
  proxyVisibility?: ProxyVisibility;
  /** Whether its Chrome has Anthropic's extension "Claude". */
  claudeExtension: boolean;
}

export interface AccountList {
  accounts: AccountInfo[];
  /** Whether this deployment can put the Claude extension into a configuration's Chrome. */
  claudeExtensionAvailable: boolean;
  platforms: readonly BrowserPlatform[];
  defaultPlatform: BrowserPlatform;
  /** The account this session uses. */
  current: string | null;
}

// ------------------------------------------------------------------ network exits
export type ProxyVisibility = "shared" | "private";

export interface ProxySourceInfo {
  id: string;
  name: string;
  visibility: ProxyVisibility;
  ownerId: string;
  ownerName: string | null;
  nodeCount: number;
  subscription: boolean;
  canManage: boolean;
  updatedAt: number;
}

export interface ProxySourceInput {
  name: string;
  visibility: ProxyVisibility;
  content?: string;
  url?: string;
}

/** What is bound to the nodes of a source. */
export interface ProxySourceUsage {
  profiles: number;
  credentials: number;
}

/** An entry of a list that is no node this workbench can use, and why. */
export interface SkippedProxyNode {
  name: string;
  reason: string;
}

/**
 * A new or changed source, with the names of the nodes in use it no longer has and the entries of
 * the list it was read from that were left out, if any.
 */
export type ProxySourceChange = ProxySourceInfo & {
  lost?: ProxySourceUsage & { nodes: string[] };
  skipped?: SkippedProxyNode[];
};

export interface ProxyNodeInfo {
  id: string;
  sourceId: string;
  name: string;
  type: string;
  visibility: ProxyVisibility;
  ownerId: string;
}

// ------------------------------------------------------------------ CPA
export interface CpaInstanceInfo {
  id: string;
  ownerId: string | null;
  scope: "user" | "shared";
  desiredState: "running" | "stopped";
  status: "running" | "stopped" | "missing";
  createdAt: number;
  canManage: boolean;
  authorization: "unknown" | "empty" | "needs-binding" | "unavailable" | "ready";
  egress: ExitHealth["status"];
  authorizing: boolean;
}

export interface CpaCredential {
  name: string;
  /** This and the next five: what CPA says of it, as it says it. */
  provider: string;
  email?: string;
  label?: string;
  status?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
  disabled: boolean;
  unavailable: boolean;
  proxyId: string | null;
  needsBinding: boolean;
  timeZone?: string;
  exitHealth: ExitHealth;
}

export interface CpaKeyInfo {
  id: string;
  instanceId: string;
  userId: string;
  username: string | null;
  name: string;
  prefix: string;
  createdAt: number;
}

export interface CpaPendingOAuth {
  url: string;
  state: string;
  proxyId: string;
}

// ------------------------------------------------------------------ remote-cc
export type RemoteCcTokenKind = "client" | "host";

export interface RemoteCcToken {
  id: string;
  userId: string;
  kind: RemoteCcTokenKind;
  name: string;
  prefix: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface RemoteCcDeviceRequest {
  userCode: string;
  kind: RemoteCcTokenKind;
  name: string;
  createdAt: number;
  expiresAt: number;
  /** Where the request came from, so the approver can tell it is their own machine. */
  ip: string | null;
  userAgent: string | null;
}

export interface RemoteCcLogin {
  id: string;
  profileId: string;
  profileName: string | null;
  status: "waiting" | "opened" | "done";
  createdAt: number;
  /** The connected computer (client token) that started this sign-in. */
  tokenName: string | null;
}

// ------------------------------------------------------------------ mailboxes
export interface MailboxAddress {
  id: string;
  address: string;
  label: string;
  createdAt: number;
}

export interface Mailboxes {
  enabled: boolean;
  /** The first of `domains`. */
  domain?: string;
  domains: string[];
  /** Whether the user may claim an address by a code sent to it, and the one waiting for its code. */
  canClaim?: boolean;
  pendingClaim?: string;
  addresses: MailboxAddress[];
}

export interface MailboxMessageSummary {
  id: string;
  from: string;
  subject: string;
  receivedAt: number;
}

export interface MailboxMessage extends MailboxMessageSummary {
  text: string;
  html?: string;
  authenticated: boolean;
}
