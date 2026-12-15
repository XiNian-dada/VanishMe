import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';

const root = resolve(import.meta.dirname, '..');
const plain = value => JSON.parse(JSON.stringify(value));
const geo = { success: true, ip: '203.0.113.7', latitude: 35.6, longitude: 139.6, timezone: 'Asia/Tokyo', timezone_gmtOffset: 32400, country_code: 'JP' };
function setup() {
  let stored, listener;
  const registrations = [];
  const chrome = { storage: { local: {
    get: async key => ({ [key]: structuredClone(stored) }),
    set: async values => { stored = structuredClone(values.bpg_config); }
  } }, scripting: {
    getRegisteredContentScripts: async () => [], unregisterContentScripts: async () => {},
    registerContentScripts: async scripts => {
      registrations.push(structuredClone(scripts));
      if ('matchOriginAsFallback' in scripts[0]) throw new Error('Unsupported property matchOriginAsFallback');
    }
  } };
  const browser = { proxy: { onRequest: {
    addListener(fn, filter) { assert.deepEqual(plain(filter), { urls: ['<all_urls>'] }); assert.equal(listener, undefined); listener = fn; },
    removeListener(fn) { assert.equal(listener, fn); listener = undefined; }
  } } };
  const context = vm.createContext({ chrome, browser, console, URL, Intl, AbortController, structuredClone, setTimeout, clearTimeout,
    fetch: (...args) => env.fetch(...args) });
  const cache = new Map();
  function load(path) {
    path = resolve(root, path.endsWith('.ts') ? path : `${path}.ts`);
    if (cache.has(path)) return cache.get(path).exports;
    const module = { exports: {} }; cache.set(path, module);
    const code = ts.transpileModule(readFileSync(path, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
    vm.runInContext(`(function(require,module,exports){${code}\n})`, context)(name => load(resolve(dirname(path), name)), module, module.exports);
    return module.exports;
  }
  stored = structuredClone(load('src/shared/defaults').DEFAULT_CONFIG);
  const env = { load, chrome, browser, context, registrations,
    get config() { return structuredClone(stored); },
    get listener() { return listener; },
    fetch: async () => ({ ok: true, json: async () => geo }) };
  return env;
}

test('Firefox routing matches Chromium PAC across modes, scopes, overrides and host boundaries', () => {
  const env = setup(); const proxy = env.load('src/background/proxy');
  const hosts = ['localhost', '::1', '[::1]', '127.4.5.6', 'printer.local', '10.2.3.4', '192.168.1.1', '172.16.1.1', '172.31.1.1', '172.32.1.1', 'intranet', '2001:db8::1', 'EXAMPLE.COM.', 'example.com', 'sub.example.com', 'other.test', 'forced.test', 'blocked.test', ...proxy.IP_PROBE_HOSTS, ...proxy.IP_PROBE_HOSTS.map(host => `sub.${host}`), 'challenges.cloudflare.com', 'sub.hcaptcha.com'];
  for (const matchMode of ['global', 'whitelist', 'blacklist']) for (const scope of ['global', 'rules']) {
    const config = { ...env.config, matchMode, domainList: ['example.com', '*.hcaptcha.com'], siteRules: { 'forced.test': { enabled: true }, 'blocked.test': { enabled: false } }, proxy: { ...env.config.proxy, scope } };
    const sandbox = vm.createContext({ isPlainHostName: host => !host.includes('.') && !host.includes(':') });
    vm.runInContext(proxy.buildProxyPacScript(config), sandbox);
    for (const host of hosts) assert.equal(proxy.shouldRouteHostThroughProxy(host, config), sandbox.FindProxyForURL(`https://${host}`, host) === 'DIRECT' ? 'DIRECT' : 'PROXY', `${matchMode}/${scope}/${host}`);
  }
});

for (const [protocol, port] of [['socks5', 10808], ['http', 7890]]) test(`Firefox scans to ${protocol}:${port} without interrupting regular requests`, async () => {
  const env = setup(); const proxy = env.load('src/background/proxy');
  const config = { ...env.config, globalEnabled: true, proxy: { enabled: true, protocol: 'http', host: 'old.proxy', port: 8080, scope: 'global' } };
  await proxy.applyProxyConfig(config);
  let probes = 0;
  env.fetch = async () => {
    probes++;
    assert.deepEqual(plain(env.listener({ url: 'https://regular.test/' })), { type: 'http', host: 'old.proxy', port: 8080 });
    const candidate = plain(env.listener({ url: 'https://ipwhois.app/json/' }));
    if (candidate.port !== port || candidate.type !== (protocol === 'http' ? 'http' : 'socks')) throw new Error('closed port');
    assert.deepEqual(candidate, protocol === 'http' ? { type: 'http', host: '127.0.0.1', port } : { type: 'socks', host: '127.0.0.1', port, proxyDNS: true });
    return { ok: true, json: async () => geo };
  };
  assert.equal((await proxy.detectAndSyncLocalProxy()).success, true);
  assert.ok(probes > 0);
  assert.deepEqual(plain(proxy.toFirefoxProxyInfo('socks5', '[::1]', 10808)), { type: 'socks', host: '::1', port: 10808, proxyDNS: true });
  await proxy.applyProxyConfig({ ...env.config, globalEnabled: false });
  assert.equal(env.listener, undefined);
});

test('Firefox failed scans clean up listeners and reject invalid endpoints', async () => {
  const env = setup(); const proxy = env.load('src/background/proxy');
  env.fetch = async () => { assert.deepEqual(plain(env.listener({ url: 'https://regular.test/' })), { type: 'direct' }); throw new Error('offline'); };
  assert.equal((await proxy.detectAndSyncLocalProxy()).success, false);
  assert.equal(env.listener, undefined);
  for (const port of [0, 65536, NaN, 1.5]) assert.throws(() => proxy.toFirefoxProxyInfo('http', 'localhost', port));
  assert.throws(() => proxy.toFirefoxProxyInfo('http', 'bad/host', 80));
});

test('Firefox synchronous boot clones into MAIN world, retries scripting and replaces registrations', async () => {
  const env = setup(); const boots = []; let removed = 0;
  env.browser.contentScripts = { register: async script => { boots.push(script); return { unregister: async () => { removed++; } }; } };
  const injection = env.load('src/background/injection');
  assert.equal(await injection.syncInjection(), true);
  assert.equal(env.registrations.length, 2);
  assert.equal('matchOriginAsFallback' in env.registrations[1][0], false);
  assert.equal(env.registrations[1][0].world, 'MAIN');
  const mainWindow = {}; let cloned = false;
  vm.runInNewContext(boots[0].js[0].code, { window: { wrappedJSObject: mainWindow }, cloneInto: value => { cloned = true; return structuredClone(value); } });
  assert.equal(cloned, true);
  assert.equal('history' in mainWindow.__vm_boot__.geolocation, false);
  assert.equal('proxy' in mainWindow.__vm_boot__, false);
  assert.equal(mainWindow.__vm_boot__.globalEnabled, env.config.globalEnabled);
  delete mainWindow.__vm_boot__;
  assert.equal(await injection.syncInjection(), true);
  assert.equal(removed, 1); assert.equal(boots.length, 2);
});

test('Firefox privacy policy works without chrome.privacy and DNR imports without ResourceType', async () => {
  const env = setup(); const policies = [];
  env.browser.privacy = { network: { webRTCIPHandlingPolicy: { set: async value => policies.push(value.value) } } };
  const webrtc = env.load('src/background/webrtc');
  await webrtc.applyWebRTCPolicy({ ...env.config, webrtc: { enabled: true, policy: 'disable_non_proxied_udp' } });
  await webrtc.resetWebRTCPolicy();
  assert.deepEqual(policies, ['disable_non_proxied_udp', 'default']);
  assert.doesNotThrow(() => env.load('src/background/dnr'));
});

test('Firefox Navigator keeps deviceMemory absent and preserves native receiver errors', () => {
  const env = setup();
  class Navigator { get hardwareConcurrency() { if (!(this instanceof Navigator)) throw new TypeError("'get hardwareConcurrency' called on an object that does not implement interface Navigator."); return 2; } }
  const win = { Navigator, navigator: new Navigator() };
  env.load('src/injected/fingerprint').installFingerprintSpoof({ enabled: true, hardwareSpoof: true, siteSeed: 1 }, win);
  assert.equal('deviceMemory' in win.navigator, false);
  assert.equal(win.navigator.hardwareConcurrency, 8);
  assert.throws(() => Object.getOwnPropertyDescriptor(Navigator.prototype, 'hardwareConcurrency').get.call({}), /does not implement interface Navigator/);
});

test('SpiderMonkey stack getter strips extension URLs without hiding page frames', () => {
  const env = setup();
  class FirefoxError { get stack() { return 'get language@moz-extension://9f8e-1234/injected/injected.js:18:9\nprobe@https://claude.ai/app.js:1:1\nfn@safari-web-extension://uuid/injected.js:1:2'; } }
  env.load('src/injected/anti-detection').installAntiDetection({ Error: FirefoxError, Function, Object });
  const stack = new FirefoxError().stack;
  assert.doesNotMatch(stack, /moz-extension:|safari-web-extension:|injected\.js/);
  assert.match(stack, /https:\/\/claude.ai/);
});
