import type { PrivacyConfig, ProxyConfig, ProxyProtocol, ProxyRouteScope } from '../shared/types';
import { domainPatternSource, normalizeDomain, normalizeDomainList, SECURITY_CHALLENGE_DOMAINS } from '../shared/domain-matcher';
import { getConfig, setConfig } from '../shared/storage';
import { applyGeoIPToConfig, fetchJsonWithTimeout, isValidGeoIPData } from '../shared/geo-ip';

export const COMMON_LOCAL_PROXIES: ReadonlyArray<{ port: number; protocols: ProxyProtocol[]; label: string }> = [
  { port: 7890, protocols: ['http', 'socks5'], label: 'Clash / Mihomo' },
  { port: 7897, protocols: ['http', 'socks5'], label: 'Clash Verge' },
  { port: 10808, protocols: ['socks5'], label: 'v2rayN SOCKS' },
  { port: 10809, protocols: ['http'], label: 'v2rayN HTTP' },
  { port: 2080, protocols: ['http', 'socks5'], label: 'Sing-box / NekoBox' },
  { port: 1080, protocols: ['socks5'], label: 'SOCKS5 Default' },
  { port: 7891, protocols: ['socks5'], label: 'Clash SOCKS' },
  { port: 7892, protocols: ['http'], label: 'Clash HTTP' },
  { port: 6152, protocols: ['http'], label: 'Surge HTTP' },
  { port: 6153, protocols: ['socks5'], label: 'Surge SOCKS' },
  { port: 20171, protocols: ['http'], label: 'v2rayA HTTP' },
  { port: 20172, protocols: ['socks5'], label: 'v2rayA SOCKS' }
];

export const LOCAL_BYPASS_LIST = ['localhost', '127.0.0.1', '[::1]', '<local>', '*.local', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];
export const IP_PROBE_HOSTS = ['ipwhois.app', 'ipwho.is', 'ipapi.co', '1.1.1.1'];
const getFirefoxProxy = () => {
  const proxy = (globalThis as any).browser?.proxy;
  return typeof proxy?.onRequest?.addListener === 'function' ? proxy : null;
};
let activeFirefoxProbe: Candidate | null = null;
let activeFirefoxConfig: PrivacyConfig | null = null;
let attachedFirefoxProxy: any = null;
const matchesHost = (host: string, domains: readonly string[]) => domains.some(domain => host === domain || host.endsWith(`.${domain}`));

export function shouldRouteHostThroughProxy(rawHost: string, config: PrivacyConfig): 'DIRECT' | 'PROXY' {
  const host = String(rawHost || '').toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1' || /^127\./.test(host) || /(^|\.)local$/.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2[0-9]|3[01])\./.test(host) || (!host.includes('.') && !host.includes(':'))) return 'DIRECT';
  if (matchesHost(host, IP_PROBE_HOSTS) || config.proxy.scope === 'global') return 'PROXY';
  if (Object.prototype.hasOwnProperty.call(config.siteRules || {}, host)) {
    const rule = config.siteRules[host];
    return (typeof rule === 'object' ? rule.enabled : rule) ? 'PROXY' : 'DIRECT';
  }
  if (config.matchMode === 'global') return 'PROXY';
  if (config.matchMode !== 'blacklist' && matchesHost(host, SECURITY_CHALLENGE_DOMAINS)) return 'PROXY';
  const matched = normalizeDomainList(config.domainList).some(pattern => new RegExp(`^${domainPatternSource(pattern)}$`, 'i').test(host));
  return (config.matchMode === 'whitelist' ? matched : !matched) ? 'PROXY' : 'DIRECT';
}

export function toFirefoxProxyInfo(protocol: ProxyProtocol, host: string, port: number) {
  const rawHost = normalizeProxyHost(host).replace(/^\[|\]$/g, '');
  if (!isValidProxyPort(port)) throw new Error('Invalid proxy port');
  return protocol === 'http' ? { type: 'http', host: rawHost, port } : { type: 'socks', host: rawHost, port, proxyDNS: true };
}

function firefoxRequestListener(details: { url: string }) {
  let host: string;
  try { host = new URL(details.url).hostname.toLowerCase().replace(/\.$/, ''); } catch { return { type: 'direct' }; }
  if (activeFirefoxProbe && matchesHost(host, IP_PROBE_HOSTS)) return toFirefoxProxyInfo(activeFirefoxProbe.protocol, activeFirefoxProbe.host, activeFirefoxProbe.port);
  if (activeFirefoxConfig && shouldRouteHostThroughProxy(host, activeFirefoxConfig) === 'PROXY') {
    const proxy = activeFirefoxConfig.proxy;
    return toFirefoxProxyInfo(proxy.protocol, proxy.host, proxy.port);
  }
  return { type: 'direct' };
}

function syncFirefoxListener() {
  const proxy = getFirefoxProxy();
  if (attachedFirefoxProxy && (attachedFirefoxProxy !== proxy || (!activeFirefoxConfig && !activeFirefoxProbe))) {
    attachedFirefoxProxy.onRequest.removeListener(firefoxRequestListener);
    attachedFirefoxProxy = null;
  }
  if (proxy && !attachedFirefoxProxy && (activeFirefoxConfig || activeFirefoxProbe)) {
    proxy.onRequest.addListener(firefoxRequestListener, { urls: ['<all_urls>'] });
    attachedFirefoxProxy = proxy;
  }
}

export function normalizeProxyHost(host: string): string {
  const value = String(host ?? '').trim() || '127.0.0.1';
  const ipv4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
  const label = '[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?';
  const hostname = new RegExp(`^(?=.{1,253}$)(?:${label})(?:\\.(?:${label}))*\\.?$`);
  const ipv6 = /^\[?[0-9a-fA-F:]+\]?$/;
  let validIPv6 = false;
  if (ipv6.test(value)) {
    try {
      new URL(`http://[${value.replace(/^\[|\]$/g, '')}]/`);
      validIPv6 = true;
    } catch {}
  }
  if (!ipv4.test(value) && !hostname.test(value) && !validIPv6) throw new Error('Invalid proxy host');
  if (value.includes(':') && !ipv4.test(value)) {
    const raw = value.replace(/^\[|\]$/g, '');
    return `[${raw}]`;
  }
  return value;
}

export function isValidProxyPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function formatPacProxyToken(protocol: ProxyProtocol, host: string, port: number): string {
  const formattedHost = normalizeProxyHost(host);
  if (!isValidProxyPort(port)) throw new Error('Invalid proxy port');
  const endpoint = `${formattedHost}:${port}`;
  return protocol === 'http' ? `PROXY ${endpoint}` : `SOCKS5 ${endpoint}; SOCKS ${endpoint}`;
}

export function buildProxyPacScript(config: PrivacyConfig): string {
  const proxyToken = formatPacProxyToken(config.proxy.protocol, config.proxy.host, config.proxy.port);
  const patterns = normalizeDomainList(config.domainList).map(domainPatternSource);
  const challenges = SECURITY_CHALLENGE_DOMAINS;
  const probes = IP_PROBE_HOSTS;
  const siteRules = config.siteRules || {};
  const matchMode = config.matchMode;
  const proxyScope = config.proxy.scope;
  return `var proxyToken=${JSON.stringify(proxyToken)};var proxyScope=${JSON.stringify(proxyScope)};var patterns=${JSON.stringify(patterns)};var challenges=${JSON.stringify(challenges)};var probes=${JSON.stringify(probes)};var siteRules=${JSON.stringify(siteRules)};var matchMode=${JSON.stringify(matchMode)};\n` +
    `function FindProxyForURL(url,host){host=String(host||'').toLowerCase().replace(/\\.$/,'');` +
    `if(host==='localhost'||host==='::1'||host==='[::1]'||/^127\\./.test(host)||/(^|\\.)local$/.test(host)||/^10\\./.test(host)||/^192\\.168\\./.test(host)||/^172\\.(1[6-9]|2[0-9]|3[01])\\./.test(host)||isPlainHostName(host))return 'DIRECT';` +
    `if(probes.some(function(d){return host===d||host.slice(-(d.length+1))==='.'+d;}))return proxyToken;` +
    `if(proxyScope==='global')return proxyToken;` +
    `if(Object.prototype.hasOwnProperty.call(siteRules,host)){var rule=siteRules[host];return (typeof rule==='object'?rule.enabled:rule)?proxyToken:'DIRECT';}` +
    `if(matchMode==='global')return proxyToken;` +
    `var challenge=challenges.some(function(d){return host===d||host.slice(-(d.length+1))==='.'+d;});` +
    `if(challenge&&matchMode!=='blacklist')return proxyToken;` +
    `var matched=patterns.some(function(p){return new RegExp('^'+p+'$','i').test(host);});` +
    `return (matchMode==='whitelist'?matched:!matched)?proxyToken:'DIRECT';}`;
}

async function proxyControl(): Promise<{ controllable: boolean; levelOfControl?: string }> {
  if (getFirefoxProxy()) return { controllable: true, levelOfControl: 'controllable_by_this_extension' };
  const settings = chrome.proxy?.settings;
  if (!settings) return { controllable: false };
  if (typeof settings.get !== 'function') return { controllable: true };
  const state = await invokeSetting(settings.get, {});
  const levelOfControl = state?.levelOfControl;
  return {
    controllable: levelOfControl !== 'controlled_by_other_extensions' && levelOfControl !== 'not_controllable',
    levelOfControl
  };
}

function invokeSetting(method: Function, details: object): Promise<any> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (value?: unknown) => {
      if (settled) return;
      settled = true;
      const runtimeError = chrome.runtime?.lastError;
      if (runtimeError) reject(new Error(runtimeError.message));
      else resolve(value);
    };
    try {
      const result = method.call(chrome.proxy.settings, details, done);
      if (result && typeof result.then === 'function') result.then(done, reject);
      else if (method.length < 2) done();
    } catch (error) { reject(error); }
  });
}

async function applyProxyConfigUnlocked(config: PrivacyConfig): Promise<{ applied: boolean; controllable: boolean; levelOfControl?: string }> {
  if (getFirefoxProxy()) {
    if (config.globalEnabled && config.proxy?.enabled) {
      toFirefoxProxyInfo(config.proxy.protocol, config.proxy.host, config.proxy.port);
      activeFirefoxConfig = structuredClone(config);
    } else activeFirefoxConfig = null;
    syncFirefoxListener();
    return { applied: Boolean(activeFirefoxConfig), controllable: true, levelOfControl: 'controllable_by_this_extension' };
  }
  const settings = chrome.proxy?.settings;
  if (!settings) return { applied: false, controllable: false };
  const control = await proxyControl();
  if (!control.controllable) return { applied: false, ...control };
  if (!config.globalEnabled || !config.proxy?.enabled) {
    await invokeSetting(settings.clear, { scope: 'regular' });
    return { applied: false, controllable: true, levelOfControl: control.levelOfControl };
  }
  const host = normalizeProxyHost(config.proxy.host);
  if (!isValidProxyPort(config.proxy.port)) throw new Error('Invalid proxy port');
  if (config.proxy.scope === 'global') {
    await invokeSetting(settings.set, { scope: 'regular', value: { mode: 'fixed_servers', rules: {
      singleProxy: { scheme: config.proxy.protocol, host, port: config.proxy.port }, bypassList: LOCAL_BYPASS_LIST
    } } });
  } else {
    await invokeSetting(settings.set, { scope: 'regular', value: { mode: 'pac_script', pacScript: { data: buildProxyPacScript(config), mandatory: false } } });
  }
  return { applied: true, controllable: true, levelOfControl: control.levelOfControl };
}

export async function applyProxyConfig(config: PrivacyConfig): Promise<{ applied: boolean; controllable: boolean; levelOfControl?: string }> {
  return withProxyLock(() => applyProxyConfigUnlocked(config));
}

type Candidate = { protocol: ProxyProtocol; host: string; port: number };
type GeoIPData = { success: true; ip: string; latitude: number; longitude: number; timezone: string; timezone_gmtOffset: number; country_code: string; city?: string; country?: string };

export async function probeGeoIPThroughCandidate(candidate: Candidate, timeoutMs = 2500): Promise<GeoIPData> {
  if (!isValidProxyPort(candidate.port)) throw new Error('Invalid proxy port');
  const token = formatPacProxyToken(candidate.protocol, candidate.host, candidate.port);
  const hosts = JSON.stringify(IP_PROBE_HOSTS);
  const pac = `var hosts=${hosts};var token=${JSON.stringify(token)};function FindProxyForURL(url,host){host=String(host||'').toLowerCase().replace(/\\.$/,'');return hosts.some(function(d){return host===d||host.slice(-(d.length+1))==='.'+d;})?token:'DIRECT';}`;
  const firefox = getFirefoxProxy();
  if (firefox) {
    activeFirefoxProbe = candidate;
    syncFirefoxListener();
  } else await invokeSetting(chrome.proxy.settings.set, { scope: 'regular', value: { mode: 'pac_script', pacScript: { data: pac, mandatory: false } } });
  const controller = new AbortController();
  try {
    const data = await fetchJsonWithTimeout('https://ipwhois.app/json/', controller, timeoutMs);
    if (!isValidGeoIPData(data)) throw new Error('IP lookup returned invalid location data');
    return data;
  } catch (firstError) {
    const controllerFallback = new AbortController();
    try {
      const d = await fetchJsonWithTimeout('https://ipwho.is/', controllerFallback, timeoutMs);
      const normalized: GeoIPData = { success: true, ip: d?.ip, latitude: d?.latitude, longitude: d?.longitude,
        timezone: d?.timezone?.id, timezone_gmtOffset: d?.timezone?.offset, country_code: d?.country_code,
        city: d?.city, country: d?.country };
      if (d?.success !== true) throw new Error('IP lookup returned invalid location data');
      if (!isValidGeoIPData(normalized)) throw new Error('IP lookup returned invalid location data');
      return normalized;
    } catch {
      throw firstError;
    }
  } finally {
    if (firefox) {
      activeFirefoxProbe = null;
      syncFirefoxListener();
    }
  }
}

let mutex: Promise<void> = Promise.resolve();
async function withProxyLock<T>(work: () => Promise<T>): Promise<T> {
  const previous = mutex;
  let release!: () => void;
  mutex = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try { return await work(); } finally { release(); }
}

const controlError = '代理设置已被其他扩展接管（如 SwitchyOmega），请先停用冲突扩展';

async function ensureControllable(): Promise<void> {
  const control = await proxyControl();
  if (!control.controllable) throw new Error(controlError);
}

export async function testConfiguredProxy(options: { protocol: ProxyProtocol; host: string; port: number; syncGeo?: boolean; timeoutMs?: number }) {
  return withProxyLock(async () => {
    let success = false;
    try {
      await ensureControllable();
      const geoData = await probeGeoIPThroughCandidate(options, options.timeoutMs);
      if (options.syncGeo) {
        const latest = await getConfig();
        const updated = applyGeoIPToConfig(latest, geoData);
        await setConfig(updated);
      }
      success = true;
      return { success: true, ip: geoData.ip, countryCode: geoData.country_code, country: geoData.country || geoData.country_code, city: geoData.city || '', timezone: geoData.timezone, latitude: geoData.latitude, longitude: geoData.longitude };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      await applyProxyConfigUnlocked(await getConfig());
    }
  });
}

export async function detectAndSyncLocalProxy(options: { preferredHost?: string; preferredPort?: number; preferredProtocol?: ProxyProtocol; scope?: ProxyRouteScope; timeoutMs?: number } = {}) {
  return withProxyLock(async () => {
    let succeeded = false;
    try {
      await ensureControllable();
      const host = normalizeProxyHost(options.preferredHost || '127.0.0.1');
      const candidates: Candidate[] = [];
      const add = (protocol: ProxyProtocol, candidateHost: string, port: number) => {
        if (!isValidProxyPort(port)) return;
        if (!candidates.some(item => item.protocol === protocol && item.host === candidateHost && item.port === port)) candidates.push({ protocol, host: candidateHost, port });
      };
      if (options.preferredPort !== undefined && isValidProxyPort(options.preferredPort)) {
        const protocol = options.preferredProtocol || 'http';
        add(protocol, host, options.preferredPort);
        add(protocol === 'http' ? 'socks5' : 'http', host, options.preferredPort);
      }
      for (const item of COMMON_LOCAL_PROXIES) for (const protocol of item.protocols) add(protocol, host, item.port);
      let lastError: unknown;
      for (const candidate of candidates) {
        try {
          const geoData = await probeGeoIPThroughCandidate(candidate, options.timeoutMs);
          const latest = await getConfig();
          let updated: PrivacyConfig = applyGeoIPToConfig(latest, geoData);
          updated = {
            ...updated, globalEnabled: true,
            geolocation: { ...updated.geolocation, enabled: true },
            timezone: { ...updated.timezone, enabled: true },
            language: { ...updated.language, enabled: true },
            proxy: { enabled: true, protocol: candidate.protocol, host: normalizeProxyHost(candidate.host), port: candidate.port,
              scope: options.scope ?? latest.proxy.scope }
          };
          await setConfig(updated);
          await applyProxyConfigUnlocked(updated);
          succeeded = true;
          return { success: true, proxy: updated.proxy, ip: geoData.ip, countryCode: geoData.country_code, country: geoData.country || geoData.country_code,
            city: geoData.city || '', timezone: geoData.timezone, latitude: geoData.latitude, longitude: geoData.longitude };
        } catch (error) { lastError = error; }
      }
      return { success: false, error: lastError instanceof Error ? lastError.message : 'No working local proxy found' };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      if (!succeeded) await applyProxyConfigUnlocked(await getConfig());
    }
  });
}
