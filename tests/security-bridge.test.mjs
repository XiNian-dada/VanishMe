import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';

const root = resolve(import.meta.dirname, '..');
const source = path => readFileSync(resolve(root, path), 'utf8');
const transpile = text => ts.transpileModule(text, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
}).outputText;

function load(path, context, cache = new Map()) {
  path = resolve(root, path.endsWith('.ts') ? path : `${path}.ts`);
  if (cache.has(path)) return cache.get(path).exports;
  const module = { exports: {} };
  cache.set(path, module);
  const code = transpile(source(path.slice(root.length + 1)));
  vm.runInContext(`(function(require,module,exports){${code}\n})`, context)((specifier) => {
    if (!specifier.startsWith('.')) throw new Error(`Unexpected import ${specifier}`);
    return load(resolve(dirname(path).slice(root.length + 1), specifier), context, cache);
  }, module, module.exports);
  return module.exports;
}

test('site keys share registrable domain seeds and separate unrelated sites', () => {
  const context = vm.createContext({ URL, Intl, Math, Set });
  const matcher = load('src/shared/domain-matcher', context);
  assert.equal(matcher.getSiteKey('chatgpt.com'), matcher.getSiteKey('auth.chatgpt.com'));
  assert.equal(matcher.getSiteKey('bbc.co.uk'), matcher.getSiteKey('news.bbc.co.uk'));
  assert.equal(matcher.deriveSiteSeed('secret', 'chatgpt.com'), matcher.deriveSiteSeed('secret', 'auth.chatgpt.com'));
  assert.notEqual(matcher.deriveSiteSeed('secret', 'chatgpt.com'), matcher.deriveSiteSeed('secret', 'claude.ai'));
});

test('manifest exposes proxy permission and no injected web resource', () => {
  const manifest = JSON.parse(source('manifest.json'));
  assert.ok(manifest.permissions.includes('proxy'));
  assert.equal('web_accessible_resources' in manifest, false);
});

test('content script ignores legacy requests and rejects empty nonce', async () => {
  let listener;
  const messages = [];
  const context = vm.createContext({
    window: {
      location: { href: 'https://example.com' },
      addEventListener(_name, fn) { listener = fn; },
      postMessage(message) { messages.push(message); }
    },
    chrome: { storage: { onChanged: { addListener() {} } } },
    require: undefined
  });
  const code = transpile(source('src/content/content.ts'));
  const sensitive = ['12', '34', 'Asia/Tokyo', 'ja-JP', 'font', 'master-secret'];
  const storage = { getEffectiveConfigForUrl: async () => ({ enabled: false, debugMode: false }) };
  vm.runInContext(`(function(require,exports){${code}\n})`, context)(() => storage, {});
  listener({ source: context.window, data: { type: '__BPG_REQUEST_CONFIG__' } });
  listener({ source: context.window, data: { type: '__VM_REQ__', nonce: '' } });
  listener({ source: context.window, data: { type: '__VM_REQ__', nonce: 'nonce' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(messages.length, 1);
  assert.deepEqual(Object.keys(messages[0].config).sort(), ['debugMode', 'enabled']);
  for (const value of Object.values(sensitive)) assert.equal(JSON.stringify(messages[0]).includes(JSON.stringify(value)), false);
});

test('disabled-site config contains no sensitive properties; enabled config strips history and seed', async () => {
  const config = {
    globalEnabled: true, matchMode: 'whitelist', domainList: ['enabled.test'], siteRules: {}, debugMode: true,
    proxy: {}, fingerprint: { enabled: true, seed: 'master-secret', canvasNoise: true, webglNoise: true, audioNoise: true, hardwareSpoof: true },
    geolocation: { enabled: true, latitude: 12, longitude: 34, accuracy: 5, randomize: false, randomRadiusMeters: 1, spoofPermission: true, history: [{ latitude: 1 }] },
    timezone: { enabled: true, timezone: 'Asia/Tokyo', offsetMinutes: -540 },
    language: { enabled: true, language: 'ja-JP', languages: ['ja-JP'], acceptLanguage: 'ja-JP' },
    canvas: { enabled: true, spoofFonts: true, targetFonts: ['secret-font'] }, webrtc: { enabled: true, policy: 'default' },
    autoIPSync: false, profile: { activeProfileId: null, profiles: [] }
  };
  const chrome = { storage: { local: { get: async () => ({ bpg_config: config }) } } };
  const context = vm.createContext({ URL, Intl, Math, Set, crypto: undefined, chrome, console });
  const storage = load('src/shared/storage', context);
  const disabled = await storage.getEffectiveConfigForUrl('https://other.test');
  assert.deepEqual(Object.keys(disabled).sort(), ['debugMode', 'enabled']);
  const enabled = await storage.getEffectiveConfigForUrl('https://enabled.test');
  assert.equal('history' in enabled.geolocation, false);
  assert.equal('seed' in enabled.fingerprint, false);
  assert.equal(typeof enabled.fingerprint.siteSeed, 'number');
  assert.equal(enabled.canvas.targetFonts[0], 'secret-font');
});

test('Worker bootstrap spoofs hardware getters and local Date setters', () => {
  const context = vm.createContext({ URL, Intl, Math, Set, WeakSet, WeakMap, Proxy, Reflect, Object, Function, Date, TypeError, Number, String, Array, JSON, RegExp, Error, isNaN, parseInt, parseFloat, console });
  const worker = load('src/injected/worker', context);
  const bootstrap = worker.buildWorkerBootstrap({
    enabled: true, debugMode: false,
    fingerprint: { enabled: true, siteSeed: 2, canvasNoise: true, webglNoise: true, audioNoise: true, hardwareSpoof: true },
    timezone: { enabled: true, timezone: 'Asia/Tokyo', offsetMinutes: -540 }
  });
  const workerRealm = vm.createContext({ Intl, Date, TypeError, WeakSet, WeakMap, Proxy, Reflect, Object, Function, Number, String, Array, JSON, RegExp, Error, Math, isNaN, parseInt, parseFloat });
  vm.runInContext(`class WorkerNavigator {
    get hardwareConcurrency() { if (!(this instanceof WorkerNavigator)) throw new TypeError('Illegal invocation'); return 2; }
    get deviceMemory() { if (!(this instanceof WorkerNavigator)) throw new TypeError('Illegal invocation'); return 2; }
  }
  globalThis.WorkerNavigator = WorkerNavigator;
  globalThis.navigator = new WorkerNavigator();`, workerRealm);
  vm.runInContext(bootstrap, workerRealm);
  assert.equal(vm.runInContext('navigator.hardwareConcurrency', workerRealm), 12);
  assert.equal(vm.runInContext('navigator.deviceMemory', workerRealm), 4);
  assert.throws(() => vm.runInContext("Object.getOwnPropertyDescriptor(WorkerNavigator.prototype, 'hardwareConcurrency').get.call({})", workerRealm), /Illegal invocation/);
  assert.equal(vm.runInContext("new Date('2024-01-01T00:00:00Z').setHours(0)", workerRealm), Date.UTC(2023, 11, 31, 15));
  assert.throws(() => vm.runInContext("Date.prototype.setHours.call({ getTime() { return 0; } }, 0)", workerRealm), /Date|date/i);
});
