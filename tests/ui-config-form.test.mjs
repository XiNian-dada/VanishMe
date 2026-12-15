import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';

const root = resolve(import.meta.dirname, '..');
const transpile = source => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
}).outputText;

function formHarness() {
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, { value: '', checked: false, textContent: '' });
    return nodes.get(id);
  };
  const config = {
    proxy: { enabled: false, scope: 'rules', protocol: 'http', host: '127.0.0.1', port: 7890 },
    fingerprint: { enabled: false, seed: 'abcdef0123456789', canvasNoise: false, webglNoise: false, audioNoise: false, hardwareSpoof: false },
    canvas: { enabled: false, spoofFonts: true, targetFonts: ['Arial'] }
  };
  const document = { getElementById: node };
  const context = vm.createContext({ document, URL, structuredClone, AbortController, fetch: async () => ({ ok: true, json: async () => ({ success: true, latitude: 35.6, longitude: 139.7, timezone: 'Asia/Tokyo', timezone_gmtOffset: 32400, country_code: 'JP', city: 'Tokyo', country: 'Japan' }) }), setTimeout, clearTimeout });
  const module = { exports: {} };
  const source = readFileSync(resolve(root, 'src/shared/config-form.ts'), 'utf8');
  vm.runInContext(`(function(require,module,exports){${transpile(source)}\n})`, context)((name) => {
    if (name === './domain-matcher') return { normalizeDomainList: values => values };
    if (name === './geo-ip') return { countryToLanguageConfig: () => ({ language: 'ja-JP', languages: ['ja-JP', 'ja'], acceptLanguage: 'ja-JP,ja;q=0.9' }), fetchGeoIPFromIpwhois: async () => ({ latitude: 35.6, longitude: 139.7, timezone: 'Asia/Tokyo', timezone_gmtOffset: 32400, country_code: 'JP', city: 'Tokyo', country: 'Japan' }) };
    throw new Error(name);
  }, module, module.exports);
  return { api: module.exports, node, config };
}

test('shared form populates and reads proxy, fingerprint, and canvas controls', () => {
  const { api, node, config } = formHarness();
  api.populateSharedConfig(config);
  assert.equal(node('proxyPort').value, '7890');
  assert.equal(node('fpSeedPreview').textContent, '当前种子: abcd...6789');
  node('proxyEnabled').checked = true;
  node('proxyProtocol').value = 'socks5';
  node('proxyHost').value = 'localhost';
  node('proxyPort').value = '1080';
  node('fingerprintEnabled').checked = true;
  node('fpAudioNoise').checked = true;
  node('canvasEnabled').checked = true;
  const updated = api.readSharedConfig(config);
  assert.deepEqual({ ...updated.proxy }, { enabled: true, scope: 'rules', protocol: 'socks5', host: 'localhost', port: 1080 });
  assert.equal(updated.fingerprint.enabled, true);
  assert.equal(updated.fingerprint.audioNoise, true);
  assert.equal(updated.canvas.enabled, true);
  assert.deepEqual(updated.canvas.targetFonts, ['Arial']);
});

test('invalid proxy host and port are rejected without mutating config', () => {
  const { api, node, config } = formHarness();
  node('proxyPort').value = '65536';
  assert.throws(() => api.readSharedConfig(config), /端口/);
  node('proxyPort').value = '7890'; node('proxyHost').value = 'bad host';
  assert.throws(() => api.readSharedConfig(config), /主机名/);
  assert.equal(config.proxy.port, 7890);
  assert.equal(config.proxy.host, '127.0.0.1');
});

test('popup and options share IP form filling and proxy detection handlers', () => {
  for (const path of ['src/popup/popup.ts', 'src/options/options.ts']) {
    const source = readFileSync(resolve(root, path), 'utf8');
    assert.match(source, /applyGeoIPToForm\(\)/);
    assert.match(source, /handleProxyMessage\('vm-detect-proxy'\)/);
    assert.match(source, /await loadConfig\(\)/);
    assert.match(source, /rotateFingerprintSeed\(\)/);
  }
});

test('proxy form validates coordinates before storage mutation', () => {
  for (const path of ['src/popup/popup.ts', 'src/options/options.ts']) {
    const source = readFileSync(resolve(root, path), 'utf8');
    assert.match(source, /Number\.isFinite\(lat\)/);
    assert.match(source, /Number\.isFinite\(lon\)/);
  }
});
