import type { PrivacyConfig } from '../shared/types';

export async function applyWebRTCPolicy(config: PrivacyConfig): Promise<void> {
  const setting = (globalThis as any).browser?.privacy?.network?.webRTCIPHandlingPolicy || chrome.privacy?.network?.webRTCIPHandlingPolicy;
  if (!setting) {
    console.warn('WebRTC IP handling policy API not available');
    return;
  }

  try {
    const policy = config.webrtc.enabled ? config.webrtc.policy : 'default';
    await setting.set({
      value: policy
    });
  } catch (error) {
    console.error('Failed to set WebRTC policy:', error);
  }
}

export async function resetWebRTCPolicy(): Promise<void> {
  const setting = (globalThis as any).browser?.privacy?.network?.webRTCIPHandlingPolicy || chrome.privacy?.network?.webRTCIPHandlingPolicy;
  if (!setting) {
    return;
  }

  try {
    await setting.set({
      value: 'default'
    });
  } catch (error) {
    console.error('Failed to reset WebRTC policy:', error);
  }
}
