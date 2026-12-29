import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';

const root = resolve(import.meta.dirname, '..');
const location = { success: true, ip: '203.0.113.7', latitude: 35.6, longitude: 139.6, timezone: 'Asia/Tokyo', timezone_gmtOffset: 32400, country_code: 'JP', city: 'Tokyo', country: 'Japan' };
const clone = value => value === undefined ? undefined : structuredClone(value);
const transpile = source => ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;

function setup({ overrides = {}, fetchImpl, control = 'controlled_by_this_extension' } = {}) {
  let stored;
  let levelOfControl = control;
  let settingsValue;
  const settingsCalls = [];
  const storageListeners = [];
  const chrome = {
    proxy: { settings: {
      get: async () => ({ levelOfControl }),
      set: async value => { settingsValue = clone(value); settingsCalls.push({ type: 'set', value: clone(value) }); },
      clear: async value => { settingsValue = undefined; settingsCalls.push({ type: 'clear', value }); }
    } },
    storage: { local: {
      get: async key => ({ [key]: clone(stored) }),
      set: async values => { if (values.bpg_config) stored = clone(values.bpg_config); }
    }, onChanged: { addListener: fn => storageListeners.push(fn) } },
    runtime: { onMessage: { addListener() {} }, onInstalled: { addListener() {} }, onStartup: { addListener() {} } },
    contextMenus: { onClicked: { addListener() {} }, removeAll(callback) { callback?.(); }, create() {} },
    tabs: { create() {}, reload: async () => {} },
    alarms: { onAlarm: { addListener() {} }, get: async () => undefined, create: async () => {}, clear: async () => {} },
    declarativeNetRequest: { getDynamicRules: async () => [], updateDynamicRules: async () => {}, RuleActionType: {}, ResourceType: {}, HeaderOperation: {} }
  };
  const requests = [];
  const context = vm.createContext({ chrome, Error, AbortController, Intl, URL, console, structuredClone,
    fetch: async (url, options) => { requests.push(url); return fetchImpl ? fetchImpl(url, options, settingsValue) : { ok: true, json: async () => clone(location) }; },
    setTimeout, clearTimeout, setInterval, clearInterval, crypto: globalThis.crypto });
  const modules = new Map();
  function load(path) {
    if (path.endsWith('.css')) return {};
    if (!path.endsWith('.ts')) path += '.ts';
    if (modules.has(path)) return modules.get(path).exports;
    const module = { exports: {} };
    modules.set(path, module);
    const source = readFileSync(path, 'utf8');
    vm.runInContext(`(function(require,module,exports){${transpile(source)}\n})`, context, { filename: path })(name => load(resolve(dirname(path), name)), module, module.exports);
    return module.exports;
  }
  const defaults = load(resolve(root, 'src/shared/defaults.ts')).DEFAULT_CONFIG;
  stored = { ...clone(defaults), ...clone(overrides), proxy: { ...clone(defaults.proxy), ...(overrides.proxy || {}) } };
  return { load, chrome, requests, settingsCalls, get stored() { return clone(stored); }, setControl: value => { levelOfControl = value; }, get settingsValue() { return clone(settingsValue); } };
}

function evaluatePac(source, host) {
  const sandbox = vm.createContext({ isPlainHostName: value => !value.includes('.') && !value.includes(':') });
  return new vm.Script(`${source}\nFindProxyForURL('https://'+${JSON.stringify(host)},${JSON.stringify(host)})`).runInContext(sandbox);
}

test('PAC applies global, whitelist, blacklist, exceptions, bypasses, probes and challenges', () => {
  const env = setup({ overrides: { proxy: { enabled: true, host: '127.0.0.1', port: 7890, protocol: 'socks5', scope: 'rules' }, domainList: ['example.com'], siteRules: { 'forced.example': { enabled: true }, 'blocked.example': { enabled: false } } } });
  const proxy = env.load(resolve(root, 'src/background/proxy.ts'));
  const config = env.stored;
  const pac = proxy.buildProxyPacScript(config);
  assert.equal(evaluatePac(pac, 'example.com'), 'SOCKS5 127.0.0.1:7890; SOCKS 127.0.0.1:7890');
  assert.equal(evaluatePac(pac, 'other.test'), 'DIRECT');
  assert.equal(evaluatePac(pac, 'forced.example'), 'SOCKS5 127.0.0.1:7890; SOCKS 127.0.0.1:7890');
  assert.equal(evaluatePac(pac, 'blocked.example'), 'DIRECT');
  for (const host of ['localhost', '127.0.0.1', '10.1.2.3', '192.168.1.2', '172.20.1.2', 'printer.local', 'intranet']) assert.equal(evaluatePac(pac, host), 'DIRECT', host);
  for (const host of ['ipwhois.app', 'sub.ipwho.is', 'ipapi.co', '1.1.1.1', 'challenges.cloudflare.com', 'sub.hcaptcha.com']) assert.equal(evaluatePac(pac, host).startsWith('SOCKS5 '), true, host);
  assert.equal(evaluatePac(proxy.buildProxyPacScript({ ...config, matchMode: 'blacklist', domainList: ['blocked.test'] }), 'blocked.test'), 'DIRECT');
  assert.equal(evaluatePac(proxy.buildProxyPacScript({ ...config, matchMode: 'blacklist', domainList: ['blocked.test'] }), 'allowed.test').startsWith('SOCKS5 '), true);
  assert.equal(evaluatePac(proxy.buildProxyPacScript({ ...config, matchMode: 'global' }), 'other.test').startsWith('SOCKS5 '), true);
  assert.equal(proxy.formatPacProxyToken('http', '::1', 8080), 'PROXY [::1]:8080');
});

test('host and port validation reject PAC injection and invalid endpoints', () => {
  const proxy = setup().load(resolve(root, 'src/background/proxy.ts'));
  assert.equal(proxy.normalizeProxyHost('  '), '127.0.0.1');
  assert.equal(proxy.normalizeProxyHost('2001:db8::1'), '[2001:db8::1]');
  for (const host of ['127.0.0.1:7890"; alert(1)//', 'host/path', 'a b', 'host;evil', '"host"']) assert.throws(() => proxy.normalizeProxyHost(host), { message: 'Invalid proxy host' });
  assert.equal(proxy.isValidProxyPort(65535), true);
  for (const port of [0, 65536, 1.5, NaN]) assert.equal(proxy.isValidProxyPort(port), false);
});

test('applyProxyConfig clears disabled settings, applies fixed and PAC modes, and respects ownership', async () => {
  const env = setup({ overrides: { proxy: { enabled: true, protocol: 'http', host: 'localhost', port: 8080, scope: 'global' } } });
  const proxy = env.load(resolve(root, 'src/background/proxy.ts'));
  assert.equal((await proxy.applyProxyConfig({ ...env.stored, globalEnabled: false })).applied, false);
  assert.equal(env.settingsCalls.at(-1).type, 'clear');
  assert.equal((await proxy.applyProxyConfig(env.stored)).applied, true);
  assert.equal(env.settingsValue.value.mode, 'fixed_servers');
  assert.equal(env.settingsValue.value.rules.singleProxy.host, 'localhost');
  const rules = { ...env.stored, proxy: { ...env.stored.proxy, scope: 'rules' } };
  await proxy.applyProxyConfig(rules);
  assert.equal(env.settingsValue.value.mode, 'pac_script');
  env.setControl('controlled_by_other_extensions');
  assert.equal(JSON.stringify(await proxy.applyProxyConfig(env.stored)), JSON.stringify({ applied: false, controllable: false, levelOfControl: 'controlled_by_other_extensions' }));
});

test('detection scans candidates, syncs locale settings and restores config after failures', async () => {
  let mode = 'success';
  const env = setup({ overrides: { proxy: { enabled: false, protocol: 'http', host: '127.0.0.1', port: 8080, scope: 'rules' }, geolocation: { enabled: false }, timezone: { enabled: false }, language: { enabled: false } }, fetchImpl: async (_url, _options, settings) => {
    const script = settings?.value?.pacScript?.data || '';
    if (mode === 'fail' || !script.includes('SOCKS5 127.0.0.1:7897')) throw new Error('connection refused');
    return { ok: true, json: async () => clone(location) };
  } });
  const proxy = env.load(resolve(root, 'src/background/proxy.ts'));
  const result = await proxy.detectAndSyncLocalProxy({ timeoutMs: 50 });
  assert.equal(result.success, true);
  assert.equal(result.proxy.port, 7897);
  assert.equal(result.proxy.protocol, 'socks5');
  assert.equal(env.stored.globalEnabled, true);
  assert.equal(env.stored.geolocation.enabled, true);
  assert.equal(env.stored.timezone.enabled, true);
  assert.equal(env.stored.language.enabled, true);
  assert.equal(env.stored.timezone.timezone, 'Asia/Tokyo');
  assert.equal(env.stored.language.language, 'ja-JP');
  assert.equal(env.settingsValue.value.mode, 'pac_script');

  mode = 'fail';
  const before = env.stored;
  const failed = await proxy.detectAndSyncLocalProxy({ timeoutMs: 10 });
  assert.equal(failed.success, false);
  assert.deepEqual(env.stored, before);
  assert.equal(env.settingsValue.value.mode, 'pac_script');
  assert.ok(env.settingsCalls.at(-1).value.value.mode === 'pac_script');
});

test('service worker routes detect and test messages asynchronously', async () => {
  const listeners = [];
  const chrome = { runtime: { onMessage: { addListener: fn => listeners.push(fn) }, onInstalled: { addListener() {} }, onStartup: { addListener() {} } },
    storage: { onChanged: { addListener() {} } }, alarms: { onAlarm: { addListener() {} } }, contextMenus: { onClicked: { addListener() {} } } };
  const calls = [];
  const stubs = {
    '../shared/storage': { getConfig: async () => ({}) }, './webrtc': { applyWebRTCPolicy: async () => {} }, './dnr': { updateAcceptLanguageRule: async () => {} },
    './context-menu': { createContextMenus() {}, handleContextMenuClick() {} }, './ip-sync': { checkExitIP() {}, ensureIPCheckAlarm: async () => {} }, './injection': { syncInjection: async () => true },
    './proxy': { applyProxyConfig: async () => ({}), detectAndSyncLocalProxy: async args => ({ success: true, args }), testConfiguredProxy: async args => ({ success: true, args }) }
  };
  const context = vm.createContext({ chrome, console, setTimeout, clearTimeout });
  const source = readFileSync(resolve(root, 'src/background/service-worker.ts'), 'utf8');
  vm.runInContext(`(function(require,module,exports){${transpile(source)}\n})`, context)(name => stubs[name] || {}, { exports: {} }, {});
  const send = message => new Promise(resolve => { assert.equal(listeners[0](message, {}, resolve), true); });
  assert.deepEqual(await send({ type: 'vm-detect-proxy', preferredPort: 7890 }), { success: true, args: { type: 'vm-detect-proxy', preferredPort: 7890 } });
  assert.deepEqual(await send({ type: 'vm-test-proxy', port: 7890 }), { success: true, args: { type: 'vm-test-proxy', port: 7890 } });
});

test('proxy probes preserve existing routes for unrelated sites', async () => {
  const env = setup({ overrides: {
    globalEnabled: true, matchMode: 'whitelist', domainList: ['private.example'],
    proxy: { enabled: true, host: 'saved.proxy', port: 9443, scope: 'rules' }
  }, fetchImpl: async (_url, _options, settings) => {
    const pac = settings?.value?.pacScript?.data || '';
    assert.equal(evaluatePac(pac, 'ipwhois.app'), 'PROXY 127.0.0.1:8081');
    assert.equal(evaluatePac(pac, 'private.example'), 'PROXY saved.proxy:9443');
    assert.equal(evaluatePac(pac, 'ordinary.example'), 'DIRECT');
    return { ok: true, json: async () => clone(location) };
  } });
  const proxy = env.load(resolve(root, 'src/background/proxy.ts'));
  const result = await proxy.testConfiguredProxy({ protocol: 'http', host: '127.0.0.1', port: 8081 });
  assert.equal(result.success, true);
});

test('proxy probes route only lookup hosts when the saved proxy is disabled', async () => {
  const env = setup({ overrides: { globalEnabled: false, proxy: { enabled: false, host: 'saved.proxy', port: 9443, scope: 'global' } },
    fetchImpl: async (_url, _options, settings) => {
      const pac = settings?.value?.pacScript?.data || '';
      assert.equal(evaluatePac(pac, 'ipwhois.app'), 'PROXY 127.0.0.1:8081');
      assert.equal(evaluatePac(pac, 'ordinary.example'), 'DIRECT');
      return { ok: true, json: async () => clone(location) };
    } });
  const proxy = env.load(resolve(root, 'src/background/proxy.ts'));
  const result = await proxy.testConfiguredProxy({ protocol: 'http', host: '127.0.0.1', port: 8081 });
  assert.equal(result.success, true);
});

test('a rate-limited proxy check stops immediately and restores the existing route', async () => {
  const env = setup({ overrides: { ipProvider: 'ipwho.is', proxy: { enabled: true, port: 8080, scope: 'global' } },
    fetchImpl: async () => new Response('', { status: 429, headers: { 'Retry-After': '120' } }) });
  const proxy = env.load(resolve(root, 'src/background/proxy.ts'));
  const before = env.stored;
  const result = await proxy.detectAndSyncLocalProxy();
  assert.equal(result.success, false);
  assert.match(result.error, /限流.*120 秒/);
  assert.deepEqual(env.requests, ['https://ipwho.is/']);
  assert.deepEqual(env.stored, before);
  assert.equal(env.settingsValue.value.rules.singleProxy.port, 8080);
});

test('Chrome settings callbacks with zero declared arguments still wait for the control check', async () => {
  const env = setup();
  const proxy = env.load(resolve(root, 'src/background/proxy.ts'));
  env.chrome.proxy.settings.get = (...args) => {
    setImmediate(() => args[1]({ levelOfControl: 'controlled_by_other_extensions' }));
  };
  const result = await proxy.testConfiguredProxy({ protocol: 'http', host: 'localhost', port: 8080 });
  assert.equal(result.success, false);
  assert.match(result.error, /其他扩展/);
  assert.equal(env.settingsCalls.length, 0);
  assert.equal(env.requests.length, 0);
});

test('a delayed Chrome settings error blocks the IP request and cannot report success', async () => {
  const env = setup();
  const proxy = env.load(resolve(root, 'src/background/proxy.ts'));
  env.chrome.proxy.settings.set = (...args) => {
    setImmediate(() => {
      env.chrome.runtime.lastError = { message: 'PAC rejected' };
      args[1]();
      delete env.chrome.runtime.lastError;
    });
  };
  const before = env.stored;
  const result = await proxy.testConfiguredProxy({ protocol: 'http', host: 'localhost', port: 8080, syncGeo: true });
  assert.equal(result.success, false);
  assert.equal(result.error, 'PAC rejected');
  assert.equal(env.requests.length, 0);
  assert.deepEqual(env.stored, before);
});

test('failed application of the final route leaves the saved proxy and region unchanged', async () => {
  const env = setup();
  const proxy = env.load(resolve(root, 'src/background/proxy.ts'));
  const before = env.stored;
  const original = env.chrome.proxy.settings.set;
  env.chrome.proxy.settings.set = async details => {
    if (details.value.mode === 'fixed_servers') throw new Error('route rejected');
    return original(details);
  };
  const result = await proxy.detectAndSyncLocalProxy({ scope: 'global' });
  assert.equal(result.success, false);
  assert.equal(result.error, 'route rejected');
  assert.equal(env.requests.length, 1);
  assert.deepEqual(env.stored, before);
  assert.equal(env.settingsValue, undefined);
});

test('a storage failure restores the previous proxy without trying another port', async () => {
  const env = setup({ overrides: { proxy: { enabled: true, port: 8181, scope: 'global' } } });
  const proxy = env.load(resolve(root, 'src/background/proxy.ts'));
  env.chrome.storage.local.set = async () => { throw new Error('storage full'); };
  const before = env.stored;
  const result = await proxy.detectAndSyncLocalProxy();
  assert.equal(result.success, false);
  assert.equal(result.error, 'storage full');
  assert.equal(env.requests.length, 1);
  assert.deepEqual(env.stored, before);
  assert.equal(env.settingsValue.value.rules.singleProxy.port, 8181);
});

test('switching provider during proxy detection rejects the old result', async () => {
  const env = setup({ fetchImpl: async () => {
    await env.chrome.storage.local.set({ bpg_config: { ...env.stored, ipProvider: 'ipwho.is' } });
    return Response.json(location);
  } });
  const proxy = env.load(resolve(root, 'src/background/proxy.ts'));
  const before = env.stored;
  const result = await proxy.detectAndSyncLocalProxy();
  assert.equal(result.success, false);
  assert.match(result.error, /已切换/);
  assert.deepEqual(env.stored, { ...before, ipProvider: 'ipwho.is' });
  assert.equal(env.requests.length, 1);
});
