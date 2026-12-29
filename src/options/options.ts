import './options.css';
import { normalizeDomainList } from '../shared/domain-matcher';
import { getConfig, setConfig, resetConfig, applyProfile, saveConfigChanges } from '../shared/storage';
import { DEFAULT_CONFIG, DEFAULT_PROFILES } from '../shared/defaults';
import type { PrivacyConfig, Profile } from '../shared/types';
import { populateSharedConfig, readSharedConfig, applyGeoIPToForm, selectedIPProvider } from '../shared/config-form';
import { ipLookupMessage } from '../shared/geo-ip';
import { rotateFingerprintSeed } from '../shared/storage';

let currentConfig: PrivacyConfig;
let savedConfig: PrivacyConfig;

// DOM elements
const globalEnabledEl = document.getElementById('globalEnabled') as HTMLInputElement;
const autoIPSyncEl = document.getElementById('autoIPSync') as HTMLInputElement;
const debugModeEl = document.getElementById('debugMode') as HTMLInputElement;
const matchModeEl = document.getElementById('matchMode') as HTMLSelectElement;
const domainListEl = document.getElementById('domainList') as HTMLTextAreaElement;

// Current config elements
const geolocationEnabledEl = document.getElementById('geolocationEnabled') as HTMLInputElement;
const latitudeEl = document.getElementById('latitude') as HTMLInputElement;
const longitudeEl = document.getElementById('longitude') as HTMLInputElement;
const accuracyEl = document.getElementById('accuracy') as HTMLInputElement;
const randomizeEl = document.getElementById('randomize') as HTMLInputElement;
const randomRadiusMetersEl = document.getElementById('randomRadiusMeters') as HTMLInputElement;
const spoofPermissionEl = document.getElementById('spoofPermission') as HTMLInputElement;
const getFromIPBtn = document.getElementById('getFromIP') as HTMLButtonElement;

const timezoneEnabledEl = document.getElementById('timezoneEnabled') as HTMLInputElement;
const timezoneEl = document.getElementById('timezone') as HTMLInputElement;
const utcOffsetEl = document.getElementById('utcOffset') as HTMLInputElement;

const languageEnabledEl = document.getElementById('languageEnabled') as HTMLInputElement;
const languageEl = document.getElementById('language') as HTMLInputElement;
const languagesEl = document.getElementById('languages') as HTMLInputElement;
const acceptLanguageEl = document.getElementById('acceptLanguage') as HTMLInputElement;

const webrtcEnabledEl = document.getElementById('webrtcEnabled') as HTMLInputElement;
const webrtcPolicyEl = document.getElementById('webrtcPolicy') as HTMLSelectElement;

const defaultProfilesEl = document.getElementById('defaultProfiles') as HTMLElement;
const customProfilesEl = document.getElementById('customProfiles') as HTMLElement;

const siteRulesEl = document.getElementById('siteRules') as HTMLElement;

const exportConfigBtn = document.getElementById('exportConfig') as HTMLButtonElement;
const importConfigBtn = document.getElementById('importConfig') as HTMLButtonElement;
const importFileEl = document.getElementById('importFile') as HTMLInputElement;
const resetAllBtn = document.getElementById('resetAll') as HTMLButtonElement;

const saveBtn = document.getElementById('save') as HTMLButtonElement;
const saveAsCustomBtn = document.getElementById('saveAsCustom') as HTMLButtonElement;

// Modal elements
const saveProfileModal = document.getElementById('saveProfileModal') as HTMLElement;
const newProfileNameEl = document.getElementById('newProfileName') as HTMLInputElement;
const newProfileDescriptionEl = document.getElementById('newProfileDescription') as HTMLInputElement;
const confirmSaveProfileBtn = document.getElementById('confirmSaveProfile') as HTMLButtonElement;
const cancelSaveProfileBtn = document.getElementById('cancelSaveProfile') as HTMLButtonElement;

async function loadConfig() {
  currentConfig = await getConfig();
  savedConfig = structuredClone(currentConfig);

  // Global settings
  globalEnabledEl.checked = currentConfig.globalEnabled;
  autoIPSyncEl.checked = currentConfig.autoIPSync;
  debugModeEl.checked = currentConfig.debugMode || false;

  // Match mode
  matchModeEl.value = currentConfig.matchMode || 'global';
  domainListEl.value = normalizeDomainList(currentConfig.domainList || []).join('\n');

  // Geolocation
  geolocationEnabledEl.checked = currentConfig.geolocation.enabled;
  latitudeEl.value = currentConfig.geolocation.latitude.toString();
  longitudeEl.value = currentConfig.geolocation.longitude.toString();
  accuracyEl.value = currentConfig.geolocation.accuracy.toString();
  randomizeEl.checked = currentConfig.geolocation.randomize;
  randomRadiusMetersEl.value = currentConfig.geolocation.randomRadiusMeters.toString();
  spoofPermissionEl.checked = currentConfig.geolocation.spoofPermission;

  // Timezone
  timezoneEnabledEl.checked = currentConfig.timezone.enabled;
  timezoneEl.value = currentConfig.timezone.timezone;
  const utcOffsetHours = -currentConfig.timezone.offsetMinutes / 60;
  utcOffsetEl.value = utcOffsetHours.toString();

  // Language
  languageEnabledEl.checked = currentConfig.language.enabled;
  languageEl.value = currentConfig.language.language;
  languagesEl.value = currentConfig.language.languages.join(', ');
  acceptLanguageEl.value = currentConfig.language.acceptLanguage;

  // WebRTC
  webrtcEnabledEl.checked = currentConfig.webrtc.enabled;
  webrtcPolicyEl.value = currentConfig.webrtc.policy;
  populateSharedConfig(currentConfig);

  renderProfiles();
  renderSiteRules();
}

function renderProfiles() {
  // Default profiles (presets)
  defaultProfilesEl.innerHTML = '';
  DEFAULT_PROFILES.forEach(profile => {
    const card = createPresetProfileCard(profile);
    defaultProfilesEl.appendChild(card);
  });

  // Custom profiles
  customProfilesEl.innerHTML = '';
  const customProfiles = currentConfig.profile.profiles.filter(p =>
    !DEFAULT_PROFILES.some(dp => dp.id === p.id)
  );

  if (customProfiles.length === 0) {
    customProfilesEl.innerHTML = '<p style="color: #888; font-size: 14px;">暂无自定义配置文件</p>';
  } else {
    customProfiles.forEach(profile => {
      const card = createCustomProfileCard(profile);
      customProfilesEl.appendChild(card);
    });
  }
}

function createPresetProfileCard(profile: Profile): HTMLElement {
  const card = document.createElement('div');
  card.className = 'profile-card';

  const header = document.createElement('div');
  header.className = 'profile-header';

  const info = document.createElement('div');
  info.className = 'profile-info';

  const name = document.createElement('div');
  name.className = 'profile-name';
  name.textContent = profile.name;

  const desc = document.createElement('div');
  desc.className = 'profile-desc';
  desc.textContent = `${profile.geolocation.latitude}, ${profile.geolocation.longitude} | ${profile.timezone.timezone}`;

  info.appendChild(name);
  info.appendChild(desc);
  header.appendChild(info);

  const actions = document.createElement('div');
  actions.className = 'profile-actions';

  const applyBtn = document.createElement('button');
  applyBtn.className = 'btn-primary btn-sm';
  applyBtn.textContent = '应用';
  applyBtn.onclick = () => handleApplyProfile(profile.id);

  actions.appendChild(applyBtn);

  card.appendChild(header);
  card.appendChild(actions);

  return card;
}

function createCustomProfileCard(profile: Profile): HTMLElement {
  const card = document.createElement('div');
  card.className = 'profile-card';

  const header = document.createElement('div');
  header.className = 'profile-header';

  const info = document.createElement('div');
  info.className = 'profile-info';

  const name = document.createElement('div');
  name.className = 'profile-name';
  name.textContent = profile.name;

  const desc = document.createElement('div');
  desc.className = 'profile-desc';
  desc.textContent = profile.description || `${profile.geolocation.latitude}, ${profile.geolocation.longitude} | ${profile.timezone.timezone}`;

  info.appendChild(name);
  info.appendChild(desc);
  header.appendChild(info);

  const actions = document.createElement('div');
  actions.className = 'profile-actions';

  const applyBtn = document.createElement('button');
  applyBtn.className = 'btn-primary btn-sm';
  applyBtn.textContent = '应用';
  applyBtn.onclick = () => handleApplyProfile(profile.id);

  const exportBtn = document.createElement('button');
  exportBtn.className = 'btn-secondary btn-sm';
  exportBtn.textContent = '导出';
  exportBtn.onclick = () => exportProfile(profile);

  const deleteBtn = document.createElement('button');
  deleteBtn.className = 'btn-danger btn-sm';
  deleteBtn.textContent = '删除';
  deleteBtn.onclick = () => deleteProfile(profile.id);

  actions.appendChild(applyBtn);
  actions.appendChild(exportBtn);
  actions.appendChild(deleteBtn);

  card.appendChild(header);
  card.appendChild(actions);

  return card;
}

function renderSiteRules() {
  siteRulesEl.innerHTML = '';

  const hostnames = Object.keys(currentConfig.siteRules);
  if (hostnames.length === 0) {
    siteRulesEl.innerHTML = '<p style="color: #888; font-size: 14px;">暂无站点特定规则</p>';
    return;
  }

  hostnames.forEach(hostname => {
    const rule = currentConfig.siteRules[hostname];
    const ruleEl = document.createElement('div');
    ruleEl.className = 'site-rule';

    const info = document.createElement('div');
    const hostnameEl = document.createElement('span');
    hostnameEl.className = 'site-hostname';
    hostnameEl.textContent = hostname;

    const statusEl = document.createElement('span');
    statusEl.className = `site-status ${rule.enabled ? 'enabled' : 'disabled'}`;
    statusEl.textContent = rule.enabled ? '已启用' : '已禁用';

    info.appendChild(hostnameEl);
    info.appendChild(statusEl);

    const deleteBtn = document.createElement('button');
    deleteBtn.className = 'btn-danger btn-sm';
    deleteBtn.textContent = '删除';
    deleteBtn.onclick = () => deleteSiteRule(hostname);

    ruleEl.appendChild(info);
    ruleEl.appendChild(deleteBtn);

    siteRulesEl.appendChild(ruleEl);
  });
}

async function handleApplyProfile(profileId: string) {
  try {
    await applyProfile(profileId);
    await loadConfig();
    alert('配置已应用');
  } catch (error) {
    console.error('Failed to apply profile:', error);
    alert('应用配置失败');
  }
}

function openSaveAsCustomModal() {
  newProfileNameEl.value = '';
  newProfileDescriptionEl.value = '';
  saveProfileModal.classList.add('active');
}

function closeSaveAsCustomModal() {
  saveProfileModal.classList.remove('active');
}

function handleSaveAsCustom() {
  const name = newProfileNameEl.value.trim();
  if (!name) {
    alert('请输入配置名称');
    return;
  }

  const id = name.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
  const description = newProfileDescriptionEl.value.trim();

  // Check if ID already exists
  const exists = currentConfig.profile.profiles.some(p => p.id === id);
  if (exists) {
    alert('配置名称已存在，请使用其他名称');
    return;
  }

  // Create new profile from current config
  const newProfile: Profile = {
    id,
    name,
    description: description || undefined,
    geolocation: {
      latitude: currentConfig.geolocation.latitude,
      longitude: currentConfig.geolocation.longitude,
      accuracy: currentConfig.geolocation.accuracy
    },
    language: {
      language: currentConfig.language.language,
      languages: [...currentConfig.language.languages],
      acceptLanguage: currentConfig.language.acceptLanguage
    },
    timezone: {
      timezone: currentConfig.timezone.timezone,
      offsetMinutes: currentConfig.timezone.offsetMinutes
    }
  };

  currentConfig.profile.profiles.push(newProfile);
  setConfig(currentConfig);

  renderProfiles();
  closeSaveAsCustomModal();
  alert('自定义配置已保存');
}

function exportProfile(profile: Profile) {
  const dataStr = JSON.stringify(profile, null, 2);
  const dataBlob = new Blob([dataStr], { type: 'application/json' });
  const url = URL.createObjectURL(dataBlob);

  const link = document.createElement('a');
  link.href = url;
  link.download = `vanishme-profile-${profile.id}-${Date.now()}.json`;
  link.click();

  URL.revokeObjectURL(url);
}

function deleteProfile(profileId: string) {
  if (!confirm('确定要删除这个配置文件吗？')) return;

  currentConfig.profile.profiles = currentConfig.profile.profiles.filter(p => p.id !== profileId);
  setConfig(currentConfig);
  renderProfiles();
}

function deleteSiteRule(hostname: string) {
  if (!confirm(`确定要删除 ${hostname} 的规则吗？`)) return;

  delete currentConfig.siteRules[hostname];
  renderSiteRules();
}

async function handleGetFromIP() {
  const label = getFromIPBtn.textContent;
  try {
    getFromIPBtn.disabled = true;
    getFromIPBtn.textContent = '获取中...';

    const data = await applyGeoIPToForm();
    const place = [data.city, data.country].filter(Boolean).join(', ');
    await saveSettings(place ? '已从 IP 获取并保存配置：' + place : '已从 IP 获取并保存配置');
  } catch (error) {
    console.error('Failed to get config from IP:', error);
    alert(ipLookupMessage(error));
  } finally {
    getFromIPBtn.disabled = false;
    getFromIPBtn.textContent = label;
  }
}

async function saveSettings(successMessage = '设置已保存') {
  try {
    // Parse domain list
    const domainListArray = normalizeDomainList(domainListEl.value.split('\n'));

    // Parse languages
    const languagesArray = languagesEl.value
      .split(',')
      .map(l => l.trim())
      .filter(l => l.length > 0);

    // Validate inputs
    const lat = parseFloat(latitudeEl.value);
    const lon = parseFloat(longitudeEl.value);
    const acc = parseFloat(accuracyEl.value);
    const utcOffsetHours = parseFloat(utcOffsetEl.value);

    if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
      alert('纬度必须在 -90 到 90 之间');
      return;
    }
    if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
      alert('经度必须在 -180 到 180 之间');
      return;
    }
    if (!Number.isFinite(acc) || acc <= 0) {
      alert('精度必须大于 0');
      return;
    }
    if (!Number.isFinite(utcOffsetHours) || utcOffsetHours < -12 || utcOffsetHours > 14) {
      alert('UTC 偏移必须在 -12 到 +14 小时之间');
      return;
    }

    const offsetMinutes = -utcOffsetHours * 60;

    currentConfig.globalEnabled = globalEnabledEl.checked;
    currentConfig.autoIPSync = autoIPSyncEl.checked;
    currentConfig.debugMode = debugModeEl.checked;
    currentConfig.matchMode = matchModeEl.value as 'global' | 'whitelist' | 'blacklist';
    currentConfig.domainList = domainListArray;

    currentConfig.geolocation.enabled = geolocationEnabledEl.checked;
    currentConfig.geolocation.latitude = lat;
    currentConfig.geolocation.longitude = lon;
    currentConfig.geolocation.accuracy = acc;
    currentConfig.geolocation.randomize = randomizeEl.checked;
    currentConfig.geolocation.randomRadiusMeters = parseFloat(randomRadiusMetersEl.value);
    currentConfig.geolocation.spoofPermission = spoofPermissionEl.checked;

    currentConfig.timezone.enabled = timezoneEnabledEl.checked;
    currentConfig.timezone.timezone = timezoneEl.value;
    currentConfig.timezone.offsetMinutes = offsetMinutes;

    currentConfig.language.enabled = languageEnabledEl.checked;
    currentConfig.language.language = languageEl.value;
    currentConfig.language.languages = languagesArray;
    currentConfig.language.acceptLanguage = acceptLanguageEl.value;

    currentConfig.webrtc.enabled = webrtcEnabledEl.checked;
    currentConfig.webrtc.policy = webrtcPolicyEl.value as any;
    currentConfig = readSharedConfig(currentConfig);

    await saveConfigChanges(savedConfig, currentConfig);
    savedConfig = structuredClone(currentConfig);
    domainListEl.value = currentConfig.domainList.join('\n');
    alert(successMessage);
  } catch (error) {
    console.error('Failed to save config:', error);
    alert(error instanceof Error ? error.message : '保存配置失败');
  }
}

function exportConfiguration() {
  const dataStr = JSON.stringify(currentConfig, null, 2);
  const dataBlob = new Blob([dataStr], { type: 'application/json' });
  const url = URL.createObjectURL(dataBlob);

  const link = document.createElement('a');
  link.href = url;
  link.download = `vanishme-config-${Date.now()}.json`;
  link.click();

  URL.revokeObjectURL(url);
}

function importConfiguration() {
  importFileEl.click();
}

async function handleImportFile(event: Event) {
  const file = (event.target as HTMLInputElement).files?.[0];
  if (!file) return;

  try {
    const text = await file.text();
    const imported = JSON.parse(text) as PrivacyConfig;

    if (!imported.geolocation || !imported.webrtc || !imported.language || !imported.timezone) {
      throw new Error('Invalid configuration file');
    }

    if (confirm('导入此配置？这将替换你的当前设置。')) {
      await setConfig(imported);
      await loadConfig();
      alert('配置导入成功');
    }
  } catch (error) {
    console.error('Import failed:', error);
    alert('导入配置失败，请检查文件格式');
  }

  importFileEl.value = '';
}

async function resetAllData() {
  if (confirm('重置所有数据为默认值？此操作无法撤销。')) {
    if (confirm('确定要继续吗？')) {
      await resetConfig();
      await loadConfig();
      alert('所有数据已重置');
    }
  }
}

// Tab switching
document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const targetTab = (btn as HTMLElement).dataset.tab;

    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));

    btn.classList.add('active');
    document.querySelector?.(`.tab-content[data-tab="${targetTab}"]`)?.classList.add('active');
  });
});

// Event listeners
saveBtn.addEventListener('click', () => saveSettings());
saveAsCustomBtn.addEventListener('click', openSaveAsCustomModal);
confirmSaveProfileBtn.addEventListener('click', handleSaveAsCustom);
cancelSaveProfileBtn.addEventListener('click', closeSaveAsCustomModal);

getFromIPBtn.addEventListener('click', handleGetFromIP);

async function handleProxyMessage(type: 'vm-detect-proxy' | 'vm-test-proxy') {
  const hint = document.getElementById('proxyStatusHint')!;
  const detect = document.getElementById('detectProxyBtn') as HTMLButtonElement;
  detect.disabled = true; hint.textContent = '正在检测代理并同步地区…';
  try {
    const host = (document.getElementById('proxyHost') as HTMLInputElement).value;
    const port = Number((document.getElementById('proxyPort') as HTMLInputElement).value);
    const protocol = (document.getElementById('proxyProtocol') as HTMLSelectElement).value;
    const result = await chrome.runtime?.sendMessage?.(type === 'vm-detect-proxy'
      ? { type, ipProvider: selectedIPProvider(), preferredHost: host, preferredPort: port, preferredProtocol: protocol, scope: (document.getElementById('proxyScope') as HTMLSelectElement).value }
      : { type, ipProvider: selectedIPProvider(), host, port, protocol, syncGeo: true });
    if (!result?.success) throw new Error(result?.error || '未能连接本机代理');
    await loadConfig();
    hint.textContent = result.proxy ? `已连接 ${result.proxy.protocol.toUpperCase()} ${result.proxy.host}:${result.proxy.port}${result.ip ? ` · 出口 ${result.ip} (${result.countryCode || ''} / ${result.timezone || ''})` : ''}` : `代理连通 · 出口 ${result.ip || ''} (${result.countryCode || ''} / ${result.timezone || ''})`;
  } catch (error) { hint.textContent = error instanceof Error ? error.message : '代理检测失败'; }
  finally { detect.disabled = false; }
}
document.getElementById('detectProxyBtn')?.addEventListener('click', () => void handleProxyMessage('vm-detect-proxy'));
document.getElementById('testProxyBtn')?.addEventListener('click', () => void handleProxyMessage('vm-test-proxy'));
document.getElementById('rotateSeedBtn')?.addEventListener('click', async () => { await rotateFingerprintSeed(); currentConfig = await getConfig(); savedConfig.fingerprint = structuredClone(currentConfig.fingerprint); populateSharedConfig(currentConfig); alert('虚拟指纹身份已更新'); });
document.getElementById('resetFonts')?.addEventListener('click', async () => {
  const latest = await getConfig();
  latest.canvas.targetFonts = [...DEFAULT_CONFIG.canvas.targetFonts];
  await setConfig(latest);
  currentConfig.canvas.targetFonts = [...DEFAULT_CONFIG.canvas.targetFonts];
  savedConfig.canvas.targetFonts = [...DEFAULT_CONFIG.canvas.targetFonts];
  alert('字体屏蔽列表已更新到最新默认值');
});
void chrome.runtime?.sendMessage?.({ type: 'vm-proxy-status' })?.then((status: any) => { if (status?.controllable === false && status?.levelOfControl === 'controlled_by_other_extensions') document.getElementById('proxyStatusHint')!.textContent = '另一个代理扩展当前正在控制代理设置。'; })?.catch?.(() => {});

exportConfigBtn.addEventListener('click', exportConfiguration);
importConfigBtn.addEventListener('click', importConfiguration);
importFileEl.addEventListener('change', handleImportFile);
resetAllBtn.addEventListener('click', resetAllData);

// Close modal on outside click
saveProfileModal.addEventListener('click', (e) => {
  if (e.target === saveProfileModal) {
    closeSaveAsCustomModal();
  }
});

// Initialize
loadConfig();
