// As the Claude extension does: a press on its button opens the side panel of that tab, whose group
// is where it works.
chrome.action.onClicked.addListener((tab) => {
  chrome.sidePanel.setOptions({
    tabId: tab.id,
    path: `sidepanel.html?tabId=${tab.id}`,
    enabled: true,
  });
  void chrome.sidePanel.open({ tabId: tab.id });
  if (tab.groupId !== -1) return;
  void chrome.tabs
    .group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } })
    .then((group) => chrome.tabGroups.update(group, { title: "Claude", color: "orange" }));
});
