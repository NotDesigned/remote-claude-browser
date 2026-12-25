import { oidcSettingsFromEnv } from "./auth/oidc";
import { assetLimitsFromEnv } from "./assets/limits";
import { configuredBrowserEngine } from "./browser/engine";
import { processLiveTreeConfig } from "./hub/live-tree/config";
import { assertProductionSafe } from "./production-guard";
import { gatewayHost, trustedProxies, viewerRoot } from "./serving";
import { idleKeepPerUser, sessionIdleGraceMs, tabRestMs } from "./session/resource-policy";

/** An address, or undefined when the variable is unset (Compose passes an unset one as ""). */
function address(env: NodeJS.ProcessEnv, name: string, example: string): string | undefined {
  const value = env[name]?.trim();
  if (value && !URL.canParse(value))
    throw new Error(`${name} must be a complete URL with its scheme, such as ${example}`);
  return value || undefined;
}

/** Variables of earlier releases, which chose what is no longer a choice (docs/configuration.md). */
const REMOVED = ["MIRROR_INPUT_ACKS", "MIRROR_PROXY_INPUT", "MIRROR_SUBMIT_GUARD"];

/**
 * The environment variables of the gateway's application layer, read and checked in one place. It
 * opens nothing, so a malformed or unsafe value stops the gateway before it has touched a database,
 * a browser or a CPA instance. The page sync, input, picture and asset parts read their own.
 */
export function gatewaySettings(env: NodeJS.ProcessEnv = process.env) {
  assertProductionSafe(env);
  for (const name of REMOVED)
    if (env[name]) console.warn(`${name} no longer has an effect and can be removed`);
  const e2e = env.MIRROR_E2E === "1";
  const port = Number(env.GATEWAY_PORT ?? 3000);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535)
    throw new Error("Invalid GATEWAY_PORT");
  const publicOrigin = env.MIRROR_PUBLIC_ORIGIN?.replace(/\/+$/, "") || undefined;
  const headful = env.CHROME_HEADFUL === "1";
  const externalBrowserUrl = address(env, "BROWSER_CDP_URL", "http://127.0.0.1:9222");
  return {
    e2e,
    host: gatewayHost(env),
    port,
    trustedProxies: trustedProxies(env),
    /** Without a trailing slash; unset, a request's own host counts as the gateway's origin. */
    publicOrigin,
    authSecret: env.MIRROR_AUTH_SECRET,
    oidc: oidcSettingsFromEnv(env, publicOrigin),
    bootstrapAdmin: {
      username: env.MIRROR_ADMIN_USERNAME ?? "admin",
      password: env.MIRROR_ACCESS_PASSWORD ?? (e2e ? "e2e-test-only" : undefined),
    },
    /** Where data lives; unset, a temporary directory that goes away with the gateway. */
    dataDir: env.CHROME_USER_DATA_DIR,
    accountsDir: env.MIRROR_ACCOUNTS_DIR,
    usersDb: env.MIRROR_USERS_DB,
    browserEngine: configuredBrowserEngine(env.MIRROR_BROWSER_ENGINE),
    /** The profile broker's socket; unset, profiles have no exits or system identities. */
    runtimeSocket: env.MIRROR_RUNTIME_SOCKET,
    cpaBrokerSocket: env.CPA_BROKER_SOCKET,
    allowPrivateSubscriptions: env.MIRROR_PROXY_SUBSCRIPTION_ALLOW_PRIVATE === "1",
    mail: {
      apiKey: env.RESEND_API_KEY,
      webhookSecret: env.RESEND_WEBHOOK_SECRET,
      domain: env.RESEND_RECEIVING_DOMAIN,
      verificationFrom: env.RESEND_VERIFICATION_FROM,
    },
    viewerRoot: viewerRoot(env),
    /** The first page of a new workspace. */
    startUrl: address(env, "MIRROR_START_URL", "https://claude.ai/") ?? "https://claude.ai/",
    headful,
    /** A browser started elsewhere, used as FIRST_PROFILE's (session/profiles.ts). */
    externalBrowserUrl,
    /** The gateway's own X display; profiles of a headful gateway get one each. */
    display: env.DISPLAY ?? "",
    displayGrabbable:
      headful && !!env.DISPLAY && !externalBrowserUrl && env.MIRROR_SCREEN_GRAB !== "0",
    /** Whether videos in page mode play over WebRTC. */
    rtc: env.MIRROR_DISABLE_RTC !== "1",
    liveTree: processLiveTreeConfig(),
    assetLimits: assetLimitsFromEnv(env),
    idleKeepPerUser: idleKeepPerUser(env.MIRROR_IDLE_KEEP_PER_USER),
    idleGraceMs: sessionIdleGraceMs(env.MIRROR_IDLE_GRACE_MS, e2e),
    tabRestMs: tabRestMs(env.MIRROR_TAB_REST_MS, e2e),
    /** Tests: the folder of an extension that stands in for Claude's. */
    claudeStandIn: (e2e && env.MIRROR_E2E_CLAUDE_EXTENSION) || undefined,
  };
}
