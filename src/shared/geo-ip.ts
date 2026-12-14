import type { PrivacyConfig } from './types';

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

export async function fetchJsonWithTimeout(url: string, controller: AbortController, timeoutMs = 15000) {
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { cache: 'no-store', signal: controller.signal });
    if (!response.ok) throw new Error(`IP lookup failed: ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

export function isValidGeoIPData(data: any, expectedIp?: string): boolean {
  if (!data || data.success !== true || (expectedIp !== undefined && data.ip !== expectedIp) ||
      typeof data.latitude !== 'number' || !Number.isFinite(data.latitude) || data.latitude < -90 || data.latitude > 90 ||
      typeof data.longitude !== 'number' || !Number.isFinite(data.longitude) || data.longitude < -180 || data.longitude > 180 ||
      typeof data.timezone !== 'string' || !data.timezone ||
      typeof data.timezone_gmtOffset !== 'number' || !Number.isFinite(data.timezone_gmtOffset) ||
      typeof data.country_code !== 'string' || !data.country_code) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: data.timezone });
    return true;
  } catch {
    return false;
  }
}

export async function fetchGeoIPFromIpwhois(controller: AbortController, timeoutMs = 15000) {
  const data = await fetchJsonWithTimeout('https://ipwhois.app/json/', controller, timeoutMs);
  if (!isValidGeoIPData(data)) throw new Error('IP lookup returned invalid location data');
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
