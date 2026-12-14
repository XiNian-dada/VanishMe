import { getEffectiveConfigForUrl } from '../shared/storage';

// Listen for config requests from injected script
window.addEventListener('message', async (event) => {
  if (event.source !== window || !event.data) return;

  if (event.data.type === '__VM_REQ__') {
    const nonce = event.data.nonce;
    if (typeof nonce !== 'string' || nonce.length === 0) return;
    const config = await getEffectiveConfigForUrl(window.location.href);

    window.postMessage({
      type: '__VM_RES__',
      nonce,
      config
    }, '*');

  }
});

// Forward storage updates to injected script
chrome.storage.onChanged.addListener(async (changes, areaName) => {
  if (areaName === 'local' && changes.bpg_config) {
    const config = await getEffectiveConfigForUrl(window.location.href);

    window.postMessage({
      type: '__VM_UPDATE__',
      config
    }, '*');
  }
});
