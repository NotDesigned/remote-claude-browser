// The panel works on the tab its address names, never on "the active one".
const tabId = Number(new URL(location.href).searchParams.get("tabId"));
const say = (text) => (document.querySelector("#said").textContent = text);
const on = (id, act) =>
  document
    .querySelector(id)
    .addEventListener("click", () => act().catch((error) => say(String(error))));
// The real one shows nothing as a tab of its own.
chrome.tabs.getCurrent((own) => own && document.body.replaceChildren("Not a side panel"));
void chrome.tabs.get(tabId).then((tab) => {
  document.querySelector("#works-on").textContent = `Works on ${tab.title}`;
  // Where people talk to Claude is a page of its site.
  document.querySelector("iframe").src = new URL("/chat", tab.url).href;
});

on("#press", async () => {
  const target = { tabId };
  await chrome.debugger.attach(target, "1.3");
  const send = (method, params) => chrome.debugger.sendCommand(target, method, params);
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  const [{ result }] = await chrome.scripting.executeScript({
    target,
    func: () => {
      const { x, y, width, height } = document.querySelector("button").getBoundingClientRect();
      return { x: x + width / 2, y: y + height / 2 };
    },
  });
  for (const type of ["mousePressed", "mouseReleased"])
    await send("Input.dispatchMouseEvent", { ...result, type, button: "left", clickCount: 1 });
  say("Pressed");
});
const page = async (name) => new URL(name, (await chrome.tabs.get(tabId)).url).href;
on("#work-tab", async () => {
  const { windowId, groupId } = await chrome.tabs.get(tabId);
  const tab = await chrome.tabs.create({ windowId, url: await page("/work"), active: false });
  await chrome.tabs.group({ tabIds: tab.id, groupId });
  say("Opened");
});
on("#shown-tab", async () => void (await chrome.tabs.create({ url: await page("/shown") })));
on("#window", async () => void (await chrome.windows.create({ url: await page("/window") })));

// It says by the group's title how it is getting on.
const titles = ["⌛Claude", "🔔Claude", "✅Raincoats compared"];
on("#next", async () => {
  const { groupId } = await chrome.tabs.get(tabId);
  await chrome.tabGroups.update(groupId, { title: titles[0] });
  titles.push(titles.shift());
});
// As for a program that is connected to it: in a tab of its own, in the window last used.
on("#program", async () => {
  const { id: windowId } = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
  const { id } = await chrome.tabs.create({ windowId, url: await page("/program"), active: false });
  const group = await chrome.tabs.group({ tabIds: [id], createProperties: { windowId } });
  await chrome.tabGroups.update(group, { title: "Claude (MCP)", color: "yellow" });
  say("Opened");
});
on("#let-go", () => chrome.tabs.ungroup(tabId));
