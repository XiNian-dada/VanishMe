import { getConfig } from '../shared/storage';
import type { IPProvider, PrivacyConfig } from '../shared/types';
import { fetchJsonWithTimeout, fetchGeoIP, normalizeIPProvider, IPWHOIS_URL, applyGeoIPToConfig, IPRateLimitError } from '../shared/geo-ip';

const ALARM_NAME = 'vanishme-check-exit-ip';
const LAST_IP_KEY = 'vanishme_last_synced_ip';
const retryKey = (provider: IPProvider) => 'vanishme_ip_sync_retry_' + provider;
const PERIOD_MINUTES = 5;
type RetryState = { until: number; backoffMinutes: number };
const pendingRetries = new Map<IPProvider, RetryState>();

async function readRetry(provider: IPProvider): Promise<RetryState | undefined> {
  const pendingRetry = pendingRetries.get(provider);
  if (pendingRetry) return pendingRetry;
  const key = retryKey(provider);
  const stored = (await chrome.storage.local.get(key))[key];
  if (Number.isSafeInteger(stored?.until) && [10, 20, 40, 60].includes(stored.backoffMinutes)) return stored;
}

let activeCheck: AbortController | null = null;
let alarmUpdate = Promise.resolve();

function isSyncEnabled(config?: Partial<PrivacyConfig>): boolean {
  return config?.globalEnabled === true && config.autoIPSync === true;
}


export async function checkExitIP(): Promise<void> {
  // 启动、安装和 alarm 可能同时触发，避免重复请求与配置写入。
  if (activeCheck) return;
  const controller = new AbortController();
  activeCheck = controller;
  let retry: RetryState | undefined;
  let provider: IPProvider = 'ipwhois.app';
  try {
    const initial = await getConfig();
    if (!isSyncEnabled(initial) || controller.signal.aborted) return;
    provider = normalizeIPProvider(initial.ipProvider);
    retry = await readRetry(provider);
    if (controller.signal.aborted || (retry && retry.until > Date.now())) return;
    // ipwho.is 同时返回 IP 和地区，复用同一次请求。
    const region = provider === 'ipwho.is' ? await fetchGeoIP(provider, controller) : undefined;
    const { ip } = region ?? await fetchJsonWithTimeout(IPWHOIS_URL + '?objects=ip', controller);
    if (typeof ip !== 'string' || !ip.trim()) {
      throw new Error('IP lookup returned no IP');
    }

    const stored = await chrome.storage.local.get(LAST_IP_KEY);
    if (controller.signal.aborted) return;
    if (stored[LAST_IP_KEY] === ip) {
      if (retry) await clearRetry(provider);
      return;
    }

    // ipwhois.app 仅在出口变化时请求地区，并核对响应 IP。
    const data = region ?? await fetchGeoIP(provider, controller, undefined, ip);

    // 网络请求完成后再读取最新配置，保留其他设置及各模块的启用状态。
    const config = await getConfig();
    if (!isSyncEnabled(config) || provider !== normalizeIPProvider(config.ipProvider) || controller.signal.aborted) return;
    const updated = applyGeoIPToConfig(config, data);

    // 配置和已同步 IP 一起写入；失败时不推进 IP，下一轮仍会重试。
    await chrome.storage.local.set({
      bpg_config: updated,
      [LAST_IP_KEY]: ip
    });
    if (retry && !controller.signal.aborted) await clearRetry(provider);
  } catch (error) {
    if (!controller.signal.aborted) {
      if (error instanceof IPRateLimitError) {
        const backoffMinutes = Math.min(60, 2 * (retry?.backoffMinutes ?? PERIOD_MINUTES));
        const until = error.retryAt ?? Date.now() + backoffMinutes * 60_000;
        const pendingRetry = { until, backoffMinutes };
        pendingRetries.set(provider, pendingRetry);
        try {
          await chrome.storage.local.set({ [retryKey(provider)]: pendingRetry });
        } catch (storageError) {
          console.warn('Failed to persist IP retry deadline:', storageError);
        }
        await ensureIPCheckAlarm().catch(e => console.error('Failed to defer IP check:', e));
      }
      console.warn('Automatic IP sync failed; keeping existing config:', error);
    }
  } finally {
    if (activeCheck === controller) activeCheck = null;
  }
}

async function clearRetry(provider: IPProvider) {
  pendingRetries.delete(provider);
  await chrome.storage.local.remove(retryKey(provider));
}

export function ensureIPCheckAlarm(): Promise<void> {
  // 串行更新，防止快速切换开关时旧的创建操作晚于清除操作完成。
  alarmUpdate = alarmUpdate.catch(() => {}).then(async () => {
    const config = await getConfig();
    if (!isSyncEnabled(config)) {
      await chrome.alarms.clear(ALARM_NAME);
      return;
    }
    const retry = await readRetry(normalizeIPProvider(config.ipProvider));
    const alarm = await chrome.alarms.get(ALARM_NAME);
    // Delay the first tick only. A timeout or 503 on that tick must not stop syncing.
    if (retry && retry.until > Date.now()) {
      if (alarm?.scheduledTime !== retry.until || alarm.periodInMinutes !== PERIOD_MINUTES) {
        await chrome.alarms.create(ALARM_NAME, { when: retry.until, periodInMinutes: PERIOD_MINUTES });
      }
    } else if (!alarm || alarm.periodInMinutes !== PERIOD_MINUTES ||
               alarm.scheduledTime > Date.now() + PERIOD_MINUTES * 60_000) {
      await chrome.alarms.create(ALARM_NAME, { periodInMinutes: PERIOD_MINUTES });
    }
  });
  return alarmUpdate;
}

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === ALARM_NAME) void checkExitIP();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  const change = changes.bpg_config;
  if (areaName !== 'local' || !change) return;
  const enabled = isSyncEnabled(change.newValue);
  const switched = normalizeIPProvider(change.newValue?.ipProvider) !== normalizeIPProvider(change.oldValue?.ipProvider);
  if (enabled === isSyncEnabled(change.oldValue) && !(enabled && switched)) return;

  // 立即作废进行中的请求，即使用户随后重新开启，也不接受旧响应。
  activeCheck?.abort();
  activeCheck = null;
  void (async () => {
    // 每次重新开启都同步一次；失败时定时任务仍可重试同一个 IP。
    if (enabled) await chrome.storage.local.remove(LAST_IP_KEY);
    await ensureIPCheckAlarm();
    if (enabled) await checkExitIP();
  })().catch(error => console.error('Failed to update automatic IP sync:', error));
});
