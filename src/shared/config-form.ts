import type { PrivacyConfig } from './types';
import { countryToLanguageConfig, fetchGeoIP, normalizeIPProvider } from './geo-ip';

const element = (id: string): HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null =>
  document.getElementById(id) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null;

export function populateSharedConfig(config: PrivacyConfig): void {
  const values: Record<string, string | boolean> = {
    ipProvider: normalizeIPProvider(config.ipProvider),
    proxyEnabled: config.proxy.enabled, proxyScope: config.proxy.scope, proxyProtocol: config.proxy.protocol,
    proxyHost: config.proxy.host, proxyPort: String(config.proxy.port),
    fingerprintEnabled: config.fingerprint.enabled, fpCanvasNoise: config.fingerprint.canvasNoise,
    fpWebglNoise: config.fingerprint.webglNoise, fpAudioNoise: config.fingerprint.audioNoise,
    fpHardwareSpoof: config.fingerprint.hardwareSpoof, canvasEnabled: config.canvas.enabled
  };
  for (const [id, value] of Object.entries(values)) {
    const node = element(id);
    if (!node) continue;
    if (typeof value === 'boolean' && 'checked' in node) node.checked = value;
    else node.value = String(value);
  }
  const seed = config.fingerprint.seed;
  const preview = document.getElementById('fpSeedPreview');
  if (preview) preview.textContent = `当前种子: ${seed.slice(0, 4)}...${seed.slice(-4)}`;
}

export function readSharedConfig(config: PrivacyConfig): PrivacyConfig {
  const result = structuredClone(config);
  result.ipProvider = selectedIPProvider();
  const value = (id: string, fallback: string) => element(id)?.value ?? fallback;
  const checked = (id: string, fallback: boolean) => (element(id) as HTMLInputElement | null)?.checked ?? fallback;
  const portValue = value('proxyPort', String(config.proxy.port));
  const port = portValue.trim() ? Number(portValue) : config.proxy.port;
  const host = value('proxyHost', config.proxy.host).trim() || config.proxy.host || '127.0.0.1';
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('代理端口必须在 1 到 65535 之间');
  const ipv4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
  const label = '[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?';
  const hostname = new RegExp(`^(?=.{1,253}$)(?:${label})(?:\\.(?:${label}))*\\.?$`);
  let validIPv6 = false;
  if (/^\[?[0-9a-fA-F:]+\]?$/.test(host)) try { new URL(`http://[${host.replace(/^\[|\]$/g, '')}]/`); validIPv6 = true; } catch {}
  if (!ipv4.test(host) && !hostname.test(host) && !validIPv6) throw new Error('代理主机名无效');
  const scope = (value('proxyScope', config.proxy.scope) || config.proxy.scope) as string;
  const protocol = (value('proxyProtocol', config.proxy.protocol) || config.proxy.protocol) as string;
  if (!['rules', 'global'].includes(scope) || !['http', 'socks5'].includes(protocol)) throw new Error('代理协议或流量范围无效');
  result.proxy = { enabled: checked('proxyEnabled', config.proxy.enabled), scope: scope as 'rules' | 'global', protocol: protocol as 'http' | 'socks5', host, port };
  result.fingerprint = { ...config.fingerprint, enabled: checked('fingerprintEnabled', config.fingerprint.enabled), canvasNoise: checked('fpCanvasNoise', config.fingerprint.canvasNoise), webglNoise: checked('fpWebglNoise', config.fingerprint.webglNoise), audioNoise: checked('fpAudioNoise', config.fingerprint.audioNoise), hardwareSpoof: checked('fpHardwareSpoof', config.fingerprint.hardwareSpoof) };
  result.canvas = { ...config.canvas, enabled: checked('canvasEnabled', config.canvas.enabled) };
  return result;
}

export function selectedIPProvider() {
  return normalizeIPProvider(element('ipProvider')?.value);
}

export async function applyGeoIPToForm(): Promise<{ city: string; country: string }> {
  const provider = selectedIPProvider();
  const data = await fetchGeoIP(provider, new AbortController());
  if (provider !== selectedIPProvider()) throw new Error('IP provider changed during lookup');
  const put = (id: string, value: string) => { const node = element(id); if (node) node.value = value; };
  const check = (id: string) => { const node = element(id) as HTMLInputElement | null; if (node) node.checked = true; };
  put('latitude', String(data.latitude)); put('longitude', String(data.longitude)); check('geolocationEnabled');
  put('timezone', data.timezone); check('timezoneEnabled'); put('utcOffset', String(data.timezone_gmtOffset / 3600));
  const lang = countryToLanguageConfig(data.country_code);
  put('language', lang.language); put('languages', lang.languages.join(', ')); put('acceptLanguage', lang.acceptLanguage); check('languageEnabled');
  return { city: data.city || '', country: data.country || '' };
}
