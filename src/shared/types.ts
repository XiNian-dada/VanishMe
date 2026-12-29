export interface GeolocationHistory {
  latitude: number;
  longitude: number;
  accuracy: number;
  label?: string;
  createdAt: number;
}

export interface GeolocationConfig {
  enabled: boolean;
  latitude: number;
  longitude: number;
  accuracy: number;
  randomize: boolean;
  randomRadiusMeters: number;
  spoofPermission: boolean;
  history: GeolocationHistory[];
}

export interface WebRTCConfig {
  enabled: boolean;
  policy: 'default' | 'default_public_interface_only' | 'default_public_and_private_interfaces' | 'disable_non_proxied_udp';
}

export interface LanguageConfig {
  enabled: boolean;
  language: string;
  languages: string[];
  acceptLanguage: string;
}

export interface TimezoneConfig {
  enabled: boolean;
  timezone: string;
  offsetMinutes: number;
}

export interface CanvasConfig {
  enabled: boolean;
  spoofFonts: boolean;
  targetFonts: string[]; // 要隐藏的字体列表，让检测失败（如隐藏中文字体）
}

export interface SiteRule {
  enabled: boolean;
}

export interface Profile {
  id: string;
  name: string;
  description?: string;
  geolocation: {
    latitude: number;
    longitude: number;
    accuracy: number;
  };
  language: {
    language: string;
    languages: string[];
    acceptLanguage: string;
  };
  timezone: {
    timezone: string;
    offsetMinutes: number;
  };
}

export interface ProfileConfig {
  activeProfileId: string | null;
  profiles: Profile[];
}

export type MatchMode = 'global' | 'whitelist' | 'blacklist';

export type ProxyProtocol = 'http' | 'socks5';
export type ProxyRouteScope = 'rules' | 'global';
export interface ProxyConfig {
  enabled: boolean;
  protocol: ProxyProtocol;
  host: string;
  port: number;
  scope: ProxyRouteScope;
}
export interface FingerprintConfig {
  enabled: boolean;
  seed: string;
  canvasNoise: boolean;
  webglNoise: boolean;
  audioNoise: boolean;
  hardwareSpoof: boolean;
}
export interface InjectedFingerprintConfig extends Omit<FingerprintConfig, 'seed'> {
  siteSeed: number;
}
export type InjectedGeolocationConfig = Omit<GeolocationConfig, 'history'>;

export type IPProvider = 'ipwhois.app' | 'ipwho.is';

export interface PrivacyConfig {
  ipProvider: IPProvider;
  proxy: ProxyConfig;
  fingerprint: FingerprintConfig;
  globalEnabled: boolean;
  autoIPSync: boolean;
  debugMode: boolean; // 调试模式：是否在控制台输出详细日志
  matchMode: MatchMode; // 匹配模式：全局、白名单、黑名单
  domainList: string[]; // 域名列表（用于白名单或黑名单）
  siteRules: Record<string, SiteRule>;
  geolocation: GeolocationConfig;
  webrtc: WebRTCConfig;
  language: LanguageConfig;
  timezone: TimezoneConfig;
  canvas: CanvasConfig;
  profile: ProfileConfig;
}

export interface InjectedConfig {
  enabled: boolean;
  debugMode: boolean;
  geolocation?: InjectedGeolocationConfig;
  language?: LanguageConfig;
  timezone?: TimezoneConfig;
  canvas?: CanvasConfig;
  webrtc?: WebRTCConfig;
  fingerprint?: InjectedFingerprintConfig;
}
