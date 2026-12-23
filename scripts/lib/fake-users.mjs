// The people of a workbench: 「我的账号」, 「管理后台」 and 「收件箱」. `serve` is a service of
// startWorkbench.
import { readJson, sendJson } from "../viewer-dist.mjs";
import { serverStatus } from "./fake-session.mjs";
import { ADMIN, READER, signedInAs } from "./workbench.mjs";

/** A user as the administrator sees it. */
export function managedUser(user, fields = {}) {
  return {
    role: "user",
    enabled: true,
    maxSessions: null,
    keepOffline: null,
    createdAt: 1,
    ...user,
    ...fields,
  };
}

export function fakeUsers({
  users: known = [managedUser(ADMIN), managedUser(READER)],
  /** Of the page's user; `userId` says whose they are for the administrator, by default his. */
  sessions = [],
  /** Everybody else's. */
  otherSessions = [],
  mailboxes = new Map(),
  /** By address id. */
  messages = new Map(),
  domains = ["fixture.test", "inbox.example.test"],
  account = { hasPassword: true, sso: null },
} = {}) {
  const users = new Map(known.map((user) => [user.id, { ...user }]));
  const fake = {
    users,
    sessions,
    otherSessions,
    mailboxes,
    /** The fields of the last change to a user. */
    lastChange: [],
    /** The last password somebody set for himself. */
    password: "fixture-current-password",
    serve,
    /** Whom the administrator acts as. */
    actsAs: null,
  };
  let pendingMailbox;
  let serial = 0;

  /** Adds an address to `owner`'s, and answers with it. */
  const addMailbox = (response, owner, address, label = "") => {
    const addresses = mailboxes.get(owner) ?? [];
    const added = { id: `address-${addresses.length}`, address, label, createdAt: 1 };
    mailboxes.set(owner, [...addresses, added]);
    return sendJson(response, { address: added }, 201);
  };
  const endSession = (response, sid) => {
    for (const list of [sessions, otherSessions]) {
      const index = list.findIndex((session) => session.sid === sid);
      if (index < 0) continue;
      list.splice(index, 1);
      return response.writeHead(204).end();
    }
    return sendJson(response, { error: "会话已结束" }, 404);
  };

  async function serve(url, request, response) {
    const { pathname } = url;
    const signedIn = signedInAs(request);
    const user =
      signedIn === ADMIN && fake.actsAs
        ? { ...users.get(fake.actsAs), actedBy: ADMIN.username }
        : signedIn;
    if (pathname === "/api/admin/acting" && signedIn === ADMIN) {
      fake.actsAs = (await readJson(request)).userId;
      return response.writeHead(204).end();
    }
    if (pathname === "/api/me/acting") {
      fake.actsAs = null;
      return response.writeHead(204).end();
    }
    if (pathname === "/api/me") return sendJson(response, { user, ...account });
    if (pathname === "/api/me/sessions") return sendJson(response, { sessions });
    if (pathname.startsWith("/api/me/sessions/") && request.method === "DELETE")
      return endSession(response, pathname.split("/").at(-1));
    if (pathname === "/api/me/password") {
      const { currentPassword, password } = await readJson(request);
      if (currentPassword !== fake.password)
        return sendJson(response, { error: "当前密码不正确" }, 400);
      fake.password = password;
      return response.writeHead(204).end();
    }

    if (pathname === "/api/me/mailboxes/claims") {
      pendingMailbox = (await readJson(request)).address;
      return sendJson(response, { address: pendingMailbox });
    }
    if (pathname === "/api/me/mailboxes/claims/confirm") {
      const { address, code } = await readJson(request);
      if (address !== pendingMailbox || code !== "12345678")
        return sendJson(response, { error: "验证码不正确" }, 400);
      pendingMailbox = undefined;
      return addMailbox(response, user.id, address);
    }
    const [, inbox, messageId] =
      /^\/api\/me\/mailboxes\/([^/]+)\/messages(?:\/([^/]+))?$/.exec(pathname) ?? [];
    if (inbox) {
      const received = messages.get(inbox) ?? [];
      return sendJson(
        response,
        messageId
          ? { message: received.find((item) => item.id === messageId) }
          : { messages: received },
      );
    }

    if (/^\/api\/(admin|users)(\/|$)/.test(pathname) && user.role !== "admin")
      return sendJson(response, { error: "需要管理员权限" }, 403);
    const mailboxesOf = /^\/api\/(?:me|users\/([^/]+))\/mailboxes$/.exec(pathname);
    if (mailboxesOf) {
      const [, userId] = mailboxesOf;
      const owner = userId ?? user.id;
      if (request.method === "GET")
        return sendJson(response, {
          enabled: domains.length > 0,
          addresses: mailboxes.get(owner) ?? [],
          domain: domains[0],
          domains,
          canClaim: domains.length > 0,
          pendingClaim: pendingMailbox,
        });
      const {
        address,
        label,
        localPart = "amber-dawn",
        domain = domains[0],
      } = await readJson(request);
      return addMailbox(
        response,
        owner,
        userId ? address : `${localPart.toLowerCase()}@${domain}`,
        label,
      );
    }
    if (pathname === "/api/admin/overview") {
      const all = [...sessions, ...otherSessions].map((session) => {
        const owner = users.get(session.userId ?? ADMIN.id);
        return { userId: owner.id, username: owner.username, running: session.online, ...session };
      });
      const online = all.filter((session) => session.online);
      return sendJson(response, {
        keepOfflineDefault: 3,
        users: [...users.values()].map((user) => ({
          profileCount: 1,
          ...user,
          sessionCount: all.filter((session) => session.userId === user.id).length,
          onlineSessions: online.filter((session) => session.userId === user.id).length,
        })),
        sessions: all,
        runningProfiles: new Set(online.map((session) => session.profileId)).size,
        resources: serverStatus({ clientsOnline: online.length, clientsAllocated: all.length }),
      });
    }
    if (pathname.startsWith("/api/admin/sessions/") && request.method === "DELETE")
      return endSession(response, pathname.split("/").at(-1));
    if (pathname === "/api/users" || pathname.startsWith("/api/users/")) {
      if (request.method === "GET") return sendJson(response, { users: [...users.values()] });
      const id = decodeURIComponent(pathname.slice("/api/users/".length));
      if (request.method === "DELETE") {
        users.delete(id);
        return response.writeHead(204).end();
      }
      const change = await readJson(request);
      if (
        [...users.values()].some((other) => other.username === change.username && other.id !== id)
      )
        return sendJson(response, { error: "用户名已存在" }, 409);
      fake.lastChange = Object.keys(change).sort();
      const { password: _password, ...fields } = change;
      const saved =
        request.method === "POST"
          ? managedUser({ id: `created-${++serial}`, createdAt: Date.now() }, fields)
          : { ...users.get(id), ...fields };
      users.set(saved.id, saved);
      return sendJson(response, saved);
    }
  }
  return fake;
}
