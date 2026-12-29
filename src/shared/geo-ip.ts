import type { IPProvider, PrivacyConfig } from './types';

export const COUNTRY_LANGUAGE_MAP: Record<string, string> = {
  US: 'en-US', GB: 'en-GB', CA: 'en-CA', AU: 'en-AU', SG: 'en-SG',
  JP: 'ja-JP', KR: 'ko-KR', DE: 'de-DE', FR: 'fr-FR', NL: 'nl-NL',
  CH: 'de-CH', ES: 'es-ES', IT: 'it-IT', BR: 'pt-BR', CN: 'zh-CN',
  TW: 'zh-TW', HK: 'zh-HK', IN: 'hi-IN', NZ: 'en-NZ', IE: 'en-IE',
  RU: 'ru-RU', PT: 'pt-PT', MX: 'es-MX', SE: 'sv-SE', NO: 'nb-NO',
  DK: 'da-DK', FI: 'fi-FI', PL: 'pl-PL', TR: 'tr-TR', TH: 'th-TH',
  VN: 'vi-VN', ID: 'id-ID', MY: 'ms-MY'
};

export function countryToLanguageConfig(countryCode: string): { language: string; languages: string[]; acceptLanguage: string } {
  const language = COUNTRY_LANGUAGE_MAP[countryCode.toUpperCase()] || 'en-US';
  const baseLanguage = language.split('-')[0];
  return { language, languages: [language, baseLanguage], acceptLanguage: `${language},${baseLanguage};q=0.9` };
}

// Retry-After accepts integer seconds or an HTTP date. Date.parse alone also
// accepts fragments such as "1.5" and "-1", which are not valid delays.
function retryDeadline(header: string | null | undefined): number | undefined {
  const value = header?.trim();
  if (!value) return;
  const now = Date.now();
  if (/^\d+$/.test(value)) {
    const until = now + Number(value) * 1000;
    if (until > now && until <= 8.64e15) return until;
  } else if (/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) {
    const until = Date.parse(value);
    if (until > now && new Date(until).toUTCString() === value) return until;
  }
}

export class IPRateLimitError extends Error {
  constructor(readonly retryAt?: number) {
    const seconds = retryAt && Math.ceil((retryAt - Date.now()) / 1000);
    const retry = seconds && seconds > 0 ? `建议 ${seconds} 秒后重试` : '请稍后重试';
    super(`IP 查询服务已限流（HTTP 429），${retry}或手动配置。`);
  }
}

export function ipLookupMessage(error: unknown): string {
  return error instanceof IPRateLimitError ? error.message : '从 IP 获取配置失败，请手动输入或稍后重试';
}

export async function fetchJsonWithTimeout(url: string, controller: AbortController, timeoutMs = 15000) {
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { cache: 'no-store', signal: controller.signal });
    if (response.status === 429) throw new IPRateLimitError(retryDeadline(response.headers?.get('Retry-After')));
    if (!response.ok) throw new Error(`IP lookup failed: ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

export type GeoIPData = {
  success: true; ip: string; latitude: number; longitude: number;
  timezone: string; timezone_gmtOffset: number; country_code: string; city?: string; country?: string;
};

export function normalizeIPProvider(value: unknown): IPProvider {
  return value === 'ipwho.is' ? 'ipwho.is' : 'ipwhois.app';
}

export function isValidGeoIPData(data: any, expectedIp?: string): data is GeoIPData {
  if (!data || data.success !== true || typeof data.ip !== 'string' || !data.ip.trim() || (expectedIp !== undefined && data.ip !== expectedIp) ||
      typeof data.latitude !== 'number' || !Number.isFinite(data.latitude) || data.latitude < -90 || data.latitude > 90 ||
      typeof data.longitude !== 'number' || !Number.isFinite(data.longitude) || data.longitude < -180 || data.longitude > 180 ||
      typeof data.timezone !== 'string' || !data.timezone ||
      typeof data.timezone_gmtOffset !== 'number' || !Number.isFinite(data.timezone_gmtOffset) ||
      data.timezone_gmtOffset < -12 * 3600 || data.timezone_gmtOffset > 14 * 3600 ||
      typeof data.country_code !== 'string' || !data.country_code) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: data.timezone });
    return true;
  } catch {
    return false;
  }
}

export const IPWHOIS_URL = 'https://ipwhois.app/json/';

export async function fetchGeoIP(provider: IPProvider, controller: AbortController, timeoutMs = 15000, expectedIp?: string): Promise<GeoIPData> {
  const alternate = provider === 'ipwho.is';
  const url = alternate ? 'https://ipwho.is/' : IPWHOIS_URL + encodeURIComponent(expectedIp ?? '');
  const raw = await fetchJsonWithTimeout(url, controller, timeoutMs);
  const data = alternate ? { ...raw, timezone: raw?.timezone?.id, timezone_gmtOffset: raw?.timezone?.offset } : raw;
  if (!isValidGeoIPData(data, expectedIp)) throw new Error('IP lookup returned invalid location data');
  return data;
}

export function applyGeoIPToConfig(config: PrivacyConfig, data: { latitude: number; longitude: number; timezone: string; timezone_gmtOffset: number; country_code: string }): PrivacyConfig {
  return {
    ...config,
    geolocation: { ...config.geolocation, latitude: data.latitude, longitude: data.longitude },
    timezone: { ...config.timezone, timezone: data.timezone, offsetMinutes: -data.timezone_gmtOffset / 60 },
    language: { ...config.language, ...countryToLanguageConfig(data.country_code) },
    profile: { ...config.profile, activeProfileId: null }
  };
}
