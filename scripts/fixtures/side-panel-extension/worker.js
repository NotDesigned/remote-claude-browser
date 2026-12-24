// As the Claude extension does: a press on its button opens the side panel of that tab.
chrome.action.onClicked.addListener((tab) => {
  chrome.sidePanel.setOptions({
    tabId: tab.id,
    path: `sidepanel.html?tabId=${tab.id}`,
    enabled: true,
  });
  void chrome.sidePanel.open({ tabId: tab.id });
  void chrome.tabs
    .group({ tabIds: [tab.id] })
    .then((group) => chrome.tabGroups.update(group, { title: "Claude", color: "orange" }));
});
