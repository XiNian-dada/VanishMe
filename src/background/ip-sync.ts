import { getConfig } from '../shared/storage';
import type { PrivacyConfig } from '../shared/types';
import { fetchJsonWithTimeout as fetchJson, isValidGeoIPData, applyGeoIPToConfig, IPRateLimitError } from '../shared/geo-ip';

const ALARM_NAME = 'vanishme-check-exit-ip';
const LAST_IP_KEY = 'vanishme_last_synced_ip';
const IP_API = 'https://ipwhois.app/json/';
const RETRY_KEY = 'vanishme_ip_sync_retry';
const PERIOD_MINUTES = 5;
type RetryState = { until: number; backoffMinutes: number };
let pendingRetry: RetryState | undefined;

async function readRetry(): Promise<RetryState | undefined> {
  if (pendingRetry) return pendingRetry;
  const stored = (await chrome.storage.local.get(RETRY_KEY))[RETRY_KEY];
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
  try {
    if (!isSyncEnabled(await getConfig()) || controller.signal.aborted) return;
    retry = await readRetry();
    if (controller.signal.aborted || (retry && retry.until > Date.now())) return;
    const { ip } = await fetchJson(`${IP_API}?objects=ip`, controller);
    if (typeof ip !== 'string' || !ip.trim()) {
      throw new Error('IP lookup returned no IP');
    }

    const stored = await chrome.storage.local.get(LAST_IP_KEY);
    if (controller.signal.aborted) return;
    if (stored[LAST_IP_KEY] === ip) {
      if (retry) await clearRetry();
      return;
    }

    // 仅 IP 变化（含首次检测）时查询地区，并指定该 IP，避免两次请求出口不一致。
    const data = await fetchJson(`${IP_API}${encodeURIComponent(ip)}`, controller);
    if (!isValidGeoIPData(data, ip)) {
      throw new Error('IP lookup returned invalid location data');
    }

    // 网络请求完成后再读取最新配置，保留其他设置及各模块的启用状态。
    const config = await getConfig();
    if (!isSyncEnabled(config) || controller.signal.aborted) return;
    const updated = applyGeoIPToConfig(config, data);

    // 配置和已同步 IP 一起写入；失败时不推进 IP，下一轮仍会重试。
    await chrome.storage.local.set({
      bpg_config: updated,
      [LAST_IP_KEY]: ip
    });
    if (retry && !controller.signal.aborted) await clearRetry();
  } catch (error) {
    if (!controller.signal.aborted) {
      if (error instanceof IPRateLimitError) {
        const backoffMinutes = Math.min(60, 2 * (retry?.backoffMinutes ?? PERIOD_MINUTES));
        const until = error.retryAt ?? Date.now() + backoffMinutes * 60_000;
        pendingRetry = { until, backoffMinutes };
        try {
          await chrome.storage.local.set({ [RETRY_KEY]: pendingRetry });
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

async function clearRetry() {
  pendingRetry = undefined;
  await chrome.storage.local.remove(RETRY_KEY);
}

export function ensureIPCheckAlarm(): Promise<void> {
  // 串行更新，防止快速切换开关时旧的创建操作晚于清除操作完成。
  alarmUpdate = alarmUpdate.catch(() => {}).then(async () => {
    if (!isSyncEnabled(await getConfig())) {
      await chrome.alarms.clear(ALARM_NAME);
      return;
    }
    const retry = await readRetry();
    const alarm = await chrome.alarms.get(ALARM_NAME);
    // Delay the first tick only. A timeout or 503 on that tick must not stop syncing.
    if (retry && retry.until > Date.now()) {
      if (alarm?.scheduledTime !== retry.until || alarm.periodInMinutes !== PERIOD_MINUTES) {
        await chrome.alarms.create(ALARM_NAME, { when: retry.until, periodInMinutes: PERIOD_MINUTES });
      }
    } else if (!alarm || alarm.periodInMinutes !== PERIOD_MINUTES) {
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
  if (enabled === isSyncEnabled(change.oldValue)) return;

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
