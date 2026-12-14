import type { InjectedConfig } from '../shared/types';
import { isSecurityChallenge, isSiteEnabled } from '../shared/domain-matcher';
import { toInjectedConfig } from '../shared/storage';
import { saveOriginalMethods, makeNativeFunction, createNativeGetter } from './utils';
import { installGeolocationSpoof } from './geolocation';
import { installPermissionsSpoof } from './permissions';
import { installTimezoneSpoof } from './timezone';
import { installLanguageSpoof } from './language';
import { installAntiDetection } from './anti-detection';
import { setupCanvasSpoofing } from './canvas-spoofing';
import { installSpeechSpoof } from './speech';
import { installWebRTCSpoof } from './webrtc';
import { installWorkerSpoof } from './worker';
import { installFingerprintSpoof } from './fingerprint';

(function() {
  // 用户脚本同步传入的配置，读取后立即删除，页面脚本运行前不留痕迹。
  const bootConfig = (window as any).__vm_boot__;
  delete (window as any).__vm_boot__;

  if (isSecurityChallenge(window.location.hostname)) return;

  // 1. 保存原始方法，确认站点启用后再安装伪装。
  saveOriginalMethods();
  let activeConfig: InjectedConfig | null = null;
  let debugMode = false;

  // Track windows where spoofing has already been applied
  // Using WeakSet avoids polluting window objects with custom properties,
  // preventing SecurityError on cross-origin iframes (Cloudflare Turnstile, OpenAI login, etc.)
  const protectedWindows = new WeakSet<any>();

  const log = (...args: any[]) => {
    if (debugMode) {
      console.log('[VanishMe]', ...args);
    }
  };

  function applyConfigToWindow(config: InjectedConfig, targetWin: any) {
    if (!config || !config.enabled || !targetWin) return;
    if (protectedWindows.has(targetWin)) return;
    protectedWindows.add(targetWin);

    try {
      if (targetWin !== window) {
        installAntiDetection(targetWin);
      }
      if (config.geolocation && config.geolocation.enabled) {
        installGeolocationSpoof(config.geolocation, targetWin);
        installPermissionsSpoof({ ...config.geolocation, history: [] }, targetWin);
      }
      if (config.timezone && config.timezone.enabled) {
        installTimezoneSpoof(config.timezone, targetWin, config.language?.language);
      }
      if (config.language && config.language.enabled) {
        installLanguageSpoof(config.language, targetWin);
        installSpeechSpoof(targetWin);
      }
      if (config.language?.enabled || config.timezone?.enabled || config.fingerprint?.enabled) {
        installWorkerSpoof(() => activeConfig, targetWin);
      }
      if (targetWin !== window && config.canvas && config.canvas.enabled) {
        setupCanvasSpoofing(config.canvas, targetWin);
      }
      if (config.webrtc && config.webrtc.enabled) {
        installWebRTCSpoof(config.webrtc, targetWin);
      }
      if (config.fingerprint && config.fingerprint.enabled) installFingerprintSpoof(config.fingerprint, targetWin);
    } catch (e) {
      log('Failed to apply config to sub-window:', e);
    }
  }

  function applyConfig(config: InjectedConfig) {
    if (!config) return;
    if (protectedWindows.has(window) && !config.enabled) {
      log('Ignoring disable update on already protected window');
      return;
    }
    activeConfig = config;
    debugMode = config.debugMode || false;

    if (!config.enabled) {
      log('Extension is disabled for this domain');
      return;
    }

    log('Applying spoofing configuration...');

    try {
      if (!protectedWindows.has(window)) {
        installAntiDetection();
        installIframeHooks();
      }
      applyConfigToWindow(config, window);
      if (config.canvas) {
        if (config.canvas.enabled) log('Installing Canvas spoof');
        setupCanvasSpoofing(config.canvas, window);
      }
      log('All spoofs installed successfully');
    } catch (error) {
      console.error('VanishMe: Failed to install spoofs:', error);
    }
  }

  // 2. 握手是异步的，页面最早的脚本会先于它运行，因此优先用同步配置，其次用缓存，以避免泄漏真实环境。
  // 只缓存已启用站点的配置；站点被禁用时清除，已禁用的站点不会提前安装不可撤销的钩子。
  const CACHE_KEY = '__vm_cfg__';

  function cacheConfig(config: InjectedConfig) {
    try {
      if (bootConfig) {
        sessionStorage.removeItem(CACHE_KEY);
      } else if (config && config.enabled) {
        sessionStorage.setItem(CACHE_KEY, JSON.stringify(sanitizeConfig(config)));
      } else {
        sessionStorage.removeItem(CACHE_KEY);
      }
    } catch {}
  }

  function sanitizeConfig(config: InjectedConfig): InjectedConfig {
    if (!config.enabled) return { enabled: false, debugMode: false };
    const clean: InjectedConfig = { enabled: true, debugMode: config.debugMode || false };
    if (config.geolocation) {
      const { history, ...geolocation } = config.geolocation as any;
      clean.geolocation = geolocation;
    }
    if (config.language) clean.language = { ...config.language };
    if (config.timezone) clean.timezone = { ...config.timezone };
    if (config.canvas) clean.canvas = { ...config.canvas, targetFonts: [...(config.canvas.targetFonts || [])] };
    if (config.webrtc) clean.webrtc = { ...config.webrtc };
    if (config.fingerprint) {
      const { enabled, siteSeed, canvasNoise, webglNoise, audioNoise, hardwareSpoof } = config.fingerprint;
      clean.fingerprint = { enabled, siteSeed, canvasNoise, webglNoise, audioNoise, hardwareSpoof };
    }
    return clean;
  }

  if (bootConfig) {
    const enabled = isSiteEnabled(window.location.hostname, bootConfig);
    const config = !enabled ? { enabled: false, debugMode: false }
      : bootConfig.matchMode && bootConfig.domainList && bootConfig.siteRules
        ? toInjectedConfig(window.location.hostname, bootConfig)
        : sanitizeConfig({ ...bootConfig, enabled: true });
    cacheConfig(config);
    applyConfig(config);
  } else try {
    const raw = sessionStorage.getItem(CACHE_KEY);
    const cached = raw ? JSON.parse(raw) : null;
    if (cached && typeof cached === 'object' && cached.enabled === true) {
      applyConfig(sanitizeConfig(cached));
    }
  } catch {}

  // 校验本次请求的 nonce，再用扩展返回的最新配置更新缓存。
  const nonce = typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2) + Date.now().toString(36);

  let liveConfigApplied = false;

  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data) return;
    const incoming = event.data.config;
    if (!incoming || typeof incoming !== 'object' || typeof incoming.enabled !== 'boolean') return;

    if (event.data.type === '__VM_RES__' && event.data.nonce === nonce) {
      if (liveConfigApplied) return;
      liveConfigApplied = true;

      const config = sanitizeConfig(incoming);
      cacheConfig(config);
      applyConfig(config);
    } else if (event.data.type === '__VM_UPDATE__') {
      const config = sanitizeConfig(incoming);
      cacheConfig(config);
      applyConfig(config);
    }
  });

  // Request latest config from content script
  window.postMessage({ type: '__VM_REQ__', nonce }, '*');

  // 3. Hook iframe creation & contentWindow safely for same-origin dynamic iframes
  // Critical fix for Issue #4 / Cloudflare Turnstile / OpenAI login:
  // - Never access custom properties on cross-origin windows
  // - Catch all SecurityError when probing iframe origin
  // - Never throw from contentWindow getter
  function isSameOriginWindow(win: any): boolean {
    if (!win) return false;
    try {
      return Boolean(win.document && win.location && win.location.href);
    } catch {
      return false;
    }
  }

  function installIframeHooks() {
    try {
      if (typeof HTMLIFrameElement !== 'undefined' && HTMLIFrameElement.prototype) {
        const origContentWindowDesc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow');
        if (origContentWindowDesc && origContentWindowDesc.get) {
          const origGet = origContentWindowDesc.get;
          const wrappedContentWindow = function(this: HTMLIFrameElement) {
            const iWin = origGet.call(this);
            try {
              if (iWin && (iWin as any) !== window && isSameOriginWindow(iWin)) {
                if (activeConfig && activeConfig.enabled && !protectedWindows.has(iWin)) {
                  applyConfigToWindow(activeConfig, iWin);
                }
              }
            } catch {
              // Silently swallow any cross-origin inspection errors
            }
            return iWin;
          };

          Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
            get: createNativeGetter('contentWindow', wrappedContentWindow, origGet) as any,
            configurable: true,
            enumerable: true
          });
        }
      }

      const targetDocProto = typeof Document !== 'undefined' ? Document.prototype : document;
      const originalCreateElement = targetDocProto.createElement || document.createElement;
      const wrappedCreateElement = function createElement(this: Document, tagName: string, options?: any) {
        const element = originalCreateElement.call(this, tagName, options);
        if (typeof tagName === 'string' && tagName.toLowerCase() === 'iframe') {
          element.addEventListener('load', () => {
            try {
              const iframeWin = (element as HTMLIFrameElement).contentWindow;
              if (iframeWin && (iframeWin as any) !== window && isSameOriginWindow(iframeWin)) {
                if (activeConfig && activeConfig.enabled && !protectedWindows.has(iframeWin)) {
                  applyConfigToWindow(activeConfig, iframeWin);
                }
              }
            } catch {}
          });
        }
        return element;
      };

      targetDocProto.createElement = makeNativeFunction(wrappedCreateElement, originalCreateElement, 'createElement') as any;
    } catch (e) {
      console.warn('VanishMe: Failed to hook iframe creation:', e);
    }
  }
})();
