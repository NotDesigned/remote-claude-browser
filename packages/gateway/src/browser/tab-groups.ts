/**
 * The browser's tab groups. The Claude extension puts the tabs it works in into one, says by its
 * title how it is getting on, and no longer reaches a tab that leaves it. Only an extension hears of
 * them: the gateway's own tells them where that one is installed (claude-extension.ts).
 */
import type { TabGroup } from "@mirror/protocol";

/** The group of each tab that is in one, by the tab's target, in the browser's order. */
export type TabGroups = ReadonlyMap<string, TabGroup>;

/** After the worker's part of passkey/channel.ts, which brings it to the gateway. */
export const TAB_GROUPS_WORKER = `
// The first look is told in any case: the gateway may still have what the worker before it said.
let toldGroups;
let looking = Promise.resolve();
const lookAtGroups = () => {
  looking = looking.then(async () => {
    const groups = new Map();
    for (const { id, title = "", color } of await chrome.tabGroups.query({}))
      groups.set(id, { id, title, color });
    const tabs = await chrome.tabs.query({});
    const pages = new Map((await chrome.debugger.getTargets()).map((t) => [t.tabId, t.id]));
    const grouped = tabs.flatMap(({ id, groupId }) =>
      groups.has(groupId) && pages.has(id) ? [[pages.get(id), groups.get(groupId)]] : [],
    );
    const now = JSON.stringify(grouped);
    if (now !== toldGroups) tell({ groups: grouped });
    toldGroups = now;
  }).catch(() => {});
};
chrome.tabGroups.onUpdated.addListener(lookAtGroups);
chrome.tabGroups.onRemoved.addListener(lookAtGroups);
// A page that a page of a group opens is in it from the start.
chrome.tabs.onCreated.addListener(lookAtGroups);
chrome.tabs.onMoved.addListener(lookAtGroups);
chrome.tabs.onUpdated.addListener((_id, change) => {
  if ("groupId" in change) lookAtGroups();
});
lookAtGroups();
`;
