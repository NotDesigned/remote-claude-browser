import { oidcSettingsFromEnv } from "./auth/oidc";
import { assetLimitsFromEnv } from "./assets/limits";
import { configuredBrowserEngine } from "./browser/engine";
import { processLiveTreeConfig } from "./hub/live-tree/config";
import { gatewayHost, trustedProxies } from "./serving";
import { idleKeepPerUser, sessionIdleGraceMs, tabRestMs } from "./session/resource-policy";

/**
 * Every environment variable the composition root (clients-main.ts) uses, read and checked in one
 * place. It opens nothing, so a malformed value stops the gateway before it has touched a database,
 * a browser or a CPA instance. Parts that own a variable of their own still read it themselves.
 */
export function gatewaySettings(env: NodeJS.ProcessEnv = process.env) {
  const e2e = env.MIRROR_E2E === "1";
  const port = Number(env.GATEWAY_PORT ?? 3000);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535)
    throw new Error("Invalid GATEWAY_PORT");
  return {
    e2e,
    host: gatewayHost(env),
    port,
    trustedProxies: trustedProxies(env),
    publicOrigin: env.MIRROR_PUBLIC_ORIGIN,
    authSecret: env.MIRROR_AUTH_SECRET,
    oidc: oidcSettingsFromEnv(env, env.MIRROR_PUBLIC_ORIGIN),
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
    displayGrabbable:
      env.CHROME_HEADFUL === "1" &&
      !!env.DISPLAY &&
      !env.BROWSER_CDP_URL &&
      env.MIRROR_SCREEN_GRAB !== "0",
    liveTree: processLiveTreeConfig(),
    assetLimits: assetLimitsFromEnv(env),
    idleKeepPerUser: idleKeepPerUser(env.MIRROR_IDLE_KEEP_PER_USER),
    idleGraceMs: sessionIdleGraceMs(env.MIRROR_IDLE_GRACE_MS, e2e),
    tabRestMs: tabRestMs(env.MIRROR_TAB_REST_MS, e2e),
  };
}
