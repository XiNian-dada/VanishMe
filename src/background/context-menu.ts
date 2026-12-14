import { getConfig, updateConfig, setSiteEnabled } from '../shared/storage';
import { applyWebRTCPolicy, resetWebRTCPolicy } from './webrtc';
import { updateAcceptLanguageRule } from './dnr';

export function createContextMenus(): void {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'enable-globally',
      title: 'Enable globally',
      contexts: ['action']
    });

    chrome.contextMenus.create({
      id: 'disable-globally',
      title: 'Disable globally',
      contexts: ['action']
    });

    chrome.contextMenus.create({
      id: 'separator-1',
      type: 'separator',
      contexts: ['action']
    });

    chrome.contextMenus.create({
      id: 'enable-on-site',
      title: 'Enable on this site',
      contexts: ['action']
    });

    chrome.contextMenus.create({
      id: 'disable-on-site',
      title: 'Disable on this site',
      contexts: ['action']
    });

    chrome.contextMenus.create({
      id: 'follow-site-rules',
      title: 'Follow domain list on this site',
      contexts: ['action']
    });

    chrome.contextMenus.create({
      id: 'separator-2',
      type: 'separator',
      contexts: ['action']
    });

    chrome.contextMenus.create({
      id: 'open-leak-test',
      title: 'Open leak test page',
      contexts: ['action']
    });

    chrome.contextMenus.create({
      id: 'reset-webrtc',
      title: 'Reset WebRTC policy',
      contexts: ['action']
    });

    chrome.contextMenus.create({
      id: 'detect-local-proxy',
      title: 'Auto-detect local proxy & sync IP',
      contexts: ['action']
    });
  });
}

export function handleContextMenuClick(
  info: chrome.contextMenus.OnClickData,
  tab?: chrome.tabs.Tab
): void {
  switch (info.menuItemId) {
    case 'enable-globally':
      handleEnableGlobally();
      break;
    case 'disable-globally':
      handleDisableGlobally();
      break;
    case 'enable-on-site':
      if (tab?.url) void handleSiteOverride(tab.url, true, tab.id);
      break;
    case 'disable-on-site':
      if (tab?.url) void handleSiteOverride(tab.url, false, tab.id);
      break;
    case 'follow-site-rules':
      if (tab?.url) void handleSiteOverride(tab.url, null, tab.id);
      break;
    case 'open-leak-test':
      handleOpenLeakTest();
      break;
    case 'reset-webrtc':
      handleResetWebRTC();
      break;
    case 'detect-local-proxy':
      void chrome.runtime.sendMessage({ type: 'vm-detect-proxy' });
      break;
  }
}

async function handleEnableGlobally(): Promise<void> {
  const config = await updateConfig({ globalEnabled: true });
  await applyWebRTCPolicy(config);
  await updateAcceptLanguageRule(config);
}

async function handleDisableGlobally(): Promise<void> {
  const config = await updateConfig({ globalEnabled: false });
  await applyWebRTCPolicy(config);
  await updateAcceptLanguageRule(config);
}

/** 与弹窗共用站点例外；保存请求头规则后再刷新当前页面。 */
async function handleSiteOverride(url: string, enabled: boolean | null, tabId?: number): Promise<void> {
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol)) return;
  const config = await setSiteEnabled(parsed.hostname, enabled);
  await updateAcceptLanguageRule(config);
  if (tabId !== undefined) await chrome.tabs.reload(tabId);
}

function handleOpenLeakTest(): void {
  chrome.tabs.create({
    url: chrome.runtime.getURL('leak-test/leak-test.html')
  });
}

async function handleResetWebRTC(): Promise<void> {
  await resetWebRTCPolicy();
  const config = await getConfig();
  config.webrtc.enabled = false;
  config.webrtc.policy = 'default';
  await updateConfig(config);
}
