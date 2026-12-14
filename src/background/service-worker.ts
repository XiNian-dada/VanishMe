import { getConfig } from '../shared/storage';
import { applyWebRTCPolicy } from './webrtc';
import { updateAcceptLanguageRule } from './dnr';
import { createContextMenus, handleContextMenuClick } from './context-menu';
import { checkExitIP, ensureIPCheckAlarm } from './ip-sync';
import { syncInjection } from './injection';
import { applyProxyConfig, detectAndSyncLocalProxy, testConfiguredProxy } from './proxy';

// Service worker 可随时休眠；每次唤醒确认 alarm 存在，但不重置已有计时。
void ensureIPCheckAlarm().catch(error => console.error('Failed to schedule IP checks:', error));

// 用户脚本开关没有变更事件，每次唤醒都重新确认注入方式。
void syncInjection().catch(error => console.error('Failed to sync injection:', error));

chrome.runtime.onInstalled.addListener(async () => {
  console.log('VanishMe installed');
  void checkExitIP();

  const config = await getConfig();
  await applyProxyConfig(config);
  await applyWebRTCPolicy(config);
  await updateAcceptLanguageRule(config);

  createContextMenus();
});

chrome.runtime.onStartup.addListener(async () => {
  void checkExitIP();
  const config = await getConfig();
  await applyProxyConfig(config);
  await applyWebRTCPolicy(config);
  await updateAcceptLanguageRule(config);
});

chrome.storage.onChanged.addListener(async (changes, areaName) => {
  if (areaName === 'local' && changes.bpg_config) {
    const config = await getConfig();
    await applyProxyConfig(config);
    await applyWebRTCPolicy(config);
    await updateAcceptLanguageRule(config);
    await syncInjection();
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'vm-sync-injection') {
    syncInjection().then(sendResponse, () => sendResponse(false));
    return true;
  }
  if (message?.type === 'vm-detect-proxy') {
    detectAndSyncLocalProxy(message).then(sendResponse, error => sendResponse({ success: false, error: String(error?.message || error) }));
    return true;
  }
  if (message?.type === 'vm-test-proxy') {
    testConfiguredProxy(message).then(sendResponse, error => sendResponse({ success: false, error: String(error?.message || error) }));
    return true;
  }
  if (message?.type === 'vm-proxy-status') {
    getConfig().then(applyProxyConfig).then(sendResponse, error => sendResponse({ applied: false, controllable: false, error: String(error?.message || error) }));
    return true;
  }
  return false;
});

chrome.contextMenus.onClicked.addListener(handleContextMenuClick);
