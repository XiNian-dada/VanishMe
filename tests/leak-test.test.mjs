import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));

function createModuleLoader(contextOverrides = {}) {
  const context = vm.createContext({
    console,
    Function,
    Date,
    Intl,
    Math,
    Set,
    Map,
    WeakMap,
    WeakSet,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    TypeError,
    Promise,
    setTimeout,
    clearTimeout,
    ...contextOverrides
  });

  const modules = new Map();
  function load(specifier, fromPath = resolve(root, 'tests/leak-test.test.mjs')) {
    let absPath = specifier.startsWith('.')
      ? resolve(dirname(fromPath), specifier)
      : resolve(root, specifier);
    if (!absPath.endsWith('.ts') && !absPath.endsWith('.js')) {
      absPath += '.ts';
    }

    if (modules.has(absPath)) {
      return modules.get(absPath).exports;
    }

    const module = { exports: {} };
    modules.set(absPath, module);

    const source = readFileSync(absPath, 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        esModuleInterop: true
      }
    });

    const localRequire = (reqSpec) => load(reqSpec, absPath);
    const fn = vm.runInContext(
      `(function(exports, require, module, __filename, __dirname) { ${outputText}\n})`,
      context
    );
    fn(module.exports, localRequire, module, absPath, dirname(absPath));
    return module.exports;
  }

  return { load, context };
}

test('Claude detector flags Chinese environment indicators', () => {
  const { load } = createModuleLoader();
  const { evaluateChineseRisk } = load('../src/leak-test/claude-detector');

  const mockChinaWin = {
    Intl: {
      DateTimeFormat: class {
        resolvedOptions() {
          return { timeZone: 'Asia/Shanghai', locale: 'zh-CN' };
        }
        format() {
          return '2026年10月29日 上午10:00';
        }
      }
    },
    Date: class {
      getTimezoneOffset() {
        return -480;
      }
      toString() {
        return 'Thu Oct 29 2026 10:00:00 GMT+0800 (中国标准时间)';
      }
    },
    navigator: {
      language: 'zh-CN',
      languages: ['zh-CN', 'zh', 'en-US'],
      platform: 'MacIntel'
    }
  };

  const audit = evaluateChineseRisk(mockChinaWin, {
    ip: '104.28.19.4',
    countryCode: 'US',
    timezone: 'America/Los_Angeles'
  }, { latitude: 31.2304, longitude: 121.4737 });

  assert.ok(audit.result.totalRiskPoints >= 80, 'Chinese environment should have high risk score');
  assert.equal(audit.result.timezoneLeaked, true);
  assert.equal(audit.result.offsetLeaked, true);
  assert.equal(audit.result.dateStringLeaked, true);
  assert.equal(audit.result.languageLeaked, true);
  assert.equal(audit.result.languagesLeaked, true);
  assert.equal(audit.result.geoInChina, true);

  const mismatchCheck = audit.checks.find(c => c.id === 'claude-mismatch');
  assert.ok(mismatchCheck, 'Should have flagged IP vs Timezone fatal cross mismatch');
  assert.equal(mismatchCheck.status, 'fail');
});

test('Claude detector passes pure overseas environment', () => {
  const { load } = createModuleLoader();
  const { evaluateChineseRisk } = load('../src/leak-test/claude-detector');

  const mockUSWin = {
    Intl: {
      DateTimeFormat: class {
        resolvedOptions() {
          return { timeZone: 'America/Los_Angeles', locale: 'en-US' };
        }
        format() {
          return '10/29/2026, 10:00 AM';
        }
      }
    },
    Date: class {
      getTimezoneOffset() {
        return 420;
      }
      toString() {
        return 'Thu Oct 29 2026 10:00:00 GMT-0700 (Pacific Daylight Time)';
      }
    },
    navigator: {
      language: 'en-US',
      languages: ['en-US', 'en'],
      platform: 'MacIntel'
    }
  };

  const audit = evaluateChineseRisk(mockUSWin, {
    ip: '104.28.19.4',
    countryCode: 'US',
    timezone: 'America/Los_Angeles'
  }, { latitude: 34.0522, longitude: -118.2437 });

  assert.equal(audit.result.totalRiskPoints, 0, 'Clean US environment should have 0 risk points');
  assert.equal(audit.result.timezoneLeaked, false);
  assert.equal(audit.result.offsetLeaked, false);
  assert.equal(audit.result.languageLeaked, false);
  assert.equal(audit.result.geoInChina, false);
  assert.match(audit.result.summary, /纯净海外环境/);
});

test('WebRTC protection intercepts and blocks STUN private/physical IP leaks', () => {
  class MockOriginalRTCPeerConnection {
    constructor() {
      this.listeners = new Map();
      this.onicecandidate = null;
    }
    addEventListener(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(listener);
    }
    removeEventListener(type, listener) {
      if (this.listeners.has(type)) this.listeners.get(type).delete(listener);
    }
    dispatchCandidate(candidateStr) {
      const event = { candidate: candidateStr ? { candidate: candidateStr } : null };
      if (typeof this.onicecandidate === 'function') {
        this.onicecandidate(event);
      }
      const set = this.listeners.get('icecandidate');
      if (set) {
        for (const fn of set) fn(event);
      }
    }
  }

  const { load, context } = createModuleLoader();
  const mockWindow = {
    RTCPeerConnection: MockOriginalRTCPeerConnection
  };

  const { installWebRTCSpoof } = load('../src/injected/webrtc');
  installWebRTCSpoof({ enabled: true, policy: 'disable_non_proxied_udp' }, mockWindow);

  const pc = new mockWindow.RTCPeerConnection();
  const receivedCandidates = [];

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      receivedCandidates.push(event.candidate.candidate);
    }
  };

  // 模拟 Edge 真实暴露的 candidates（内网 10.x, TUN 198.18.x, 物理公网 211.83.x, 代理 38.34.x）
  pc.dispatchCandidate('candidate:2205945624 1 udp 2122260223 10.135.174.91 64943 typ host generation 0 ufrag cDh2');
  pc.dispatchCandidate('candidate:1144451645 1 udp 2122194687 198.18.0.1 54833 typ host generation 0 ufrag cDh2');
  pc.dispatchCandidate('candidate:1118984274 1 udp 1686052607 211.83.126.146 64943 typ srflx raddr 10.135.174.91 rport 64943 generation 0 ufrag cDh2');
  pc.dispatchCandidate('candidate:1632583127 1 udp 1685987071 38.34.12.42 44333 typ srflx raddr 38.34.12.42 rport 44333 generation 0 ufrag cDh2');

  // 断言内网和旁路物理 IP 均被拦截
  assert.equal(receivedCandidates.some(c => c.includes('10.135.174.91')), false, 'Host LAN IP must be blocked');
  assert.equal(receivedCandidates.some(c => c.includes('198.18.0.1')), false, 'TUN interface IP must be blocked');
  assert.equal(receivedCandidates.some(c => c.includes('211.83.126.146')), false, 'Physical adapter public IP leak must be blocked');
  assert.equal(receivedCandidates.some(c => c.includes('38.34.12.42')), true, 'Proxy candidate should be allowed');
});

test('SpeechSynthesis protection filters out all Chinese voices', () => {
  const rawSystemVoices = [
    { name: 'Samantha', lang: 'en-US' },
    { name: 'Alex', lang: 'en-US' },
    { name: 'Daniel', lang: 'en-GB' },
    { name: '婷婷', lang: 'zh-CN' },
    { name: 'Eddy (中文（中国大陆）)', lang: 'zh-CN' },
    { name: 'Sin-Ji', lang: 'zh-HK' },
    { name: 'Mei-Jia', lang: 'zh-TW' },
    { name: 'Xiaoxiao', lang: 'zh-CN' }
  ];

  class MockSpeechSynthesis {
    getVoices() {
      return [...rawSystemVoices];
    }
  }

  const { load } = createModuleLoader();
  const mockWin = {
    SpeechSynthesis: MockSpeechSynthesis
  };

  const { installSpeechSpoof } = load('../src/injected/speech');
  installSpeechSpoof(mockWin);

  const synth = new mockWin.SpeechSynthesis();
  const filtered = synth.getVoices();

  assert.equal(filtered.length, 3, 'Should only contain the 3 English voices');
  assert.equal(filtered.some(v => v.lang.startsWith('zh')), false, 'No zh voices allowed');
  assert.equal(filtered.some(v => v.name.includes('婷婷') || v.name.includes('Eddy')), false, 'No Chinese names allowed');
  assert.equal(filtered.map(v => v.name).join(','), 'Samantha,Alex,Daniel');
});

test('Error.stack sanitization cleans extension URLs and script paths', () => {
  const { load, context } = createModuleLoader();
  const { installAntiDetection } = load('../src/injected/anti-detection');

  installAntiDetection();

  const err = new context.Error('Test Stack Probe');
  const stack = err.stack || '';

  assert.equal(stack.includes('chrome-extension://'), false, 'Stack must not leak chrome-extension://');
  assert.equal(stack.includes('injected.js'), false, 'Stack must not leak injected.js');
  assert.equal(stack.includes('VanishMe'), false, 'Stack must not leak VanishMe namespace');
});

test('DEFAULT_CONFIG enables canvas font masking and covers all Chinese fonts', () => {
  const { load } = createModuleLoader();
  const { DEFAULT_CONFIG } = load('../src/shared/defaults');

  assert.equal(DEFAULT_CONFIG.canvas.enabled, true, 'Canvas font spoofing must be enabled by default');
  assert.equal(DEFAULT_CONFIG.canvas.spoofFonts, true);

  const fonts = DEFAULT_CONFIG.canvas.targetFonts;
  assert.ok(fonts.includes('Kaiti SC'), 'Must include Kaiti SC');
  assert.ok(fonts.includes('Yuanti SC'), 'Must include Yuanti SC');
  assert.ok(fonts.includes('PingFang SC'), 'Must include PingFang SC');
  assert.ok(fonts.includes('Hiragino Sans GB'), 'Must include Hiragino Sans GB');
  assert.ok(fonts.includes('Microsoft YaHei'), 'Must include Microsoft YaHei');
  assert.ok(fonts.includes('SimSun'), 'Must include SimSun');
  assert.ok(fonts.length >= 25, 'Should cover 25+ Chinese fonts');
});

test('calculateGeoDistanceKm computes spherical distances correctly', () => {
  const { load } = createModuleLoader();
  const { calculateGeoDistanceKm } = load('../src/leak-test/network');

  const dist = calculateGeoDistanceKm(31.2304, 121.4737, 34.0522, -118.2437);
  assert.ok(dist > 10000 && dist < 11000, `Distance should be ~10400km, got ${dist}`);

  const distSame = calculateGeoDistanceKm(34.0522, -118.2437, 34.0500, -118.2500);
  assert.ok(distSame < 10, 'Nearby coordinates should have distance < 10km');
});

test('hashString produces stable 32-bit hex hash', () => {
  const { load } = createModuleLoader();
  const { hashString } = load('../src/leak-test/fingerprint');

  const h1 = hashString('VanishMe Fingerprint Probe');
  const h2 = hashString('VanishMe Fingerprint Probe');
  const h3 = hashString('Different Value');

  assert.equal(h1, h2, 'Identical inputs must yield identical hash');
  assert.notEqual(h1, h3, 'Different inputs must yield different hash');
  assert.equal(typeof h1, 'string');
  assert.equal(h1.length, 8, 'Hash must be 8-char hex string');
});

test('CHINESE_FONTS_DATABASE covers major Windows and macOS Chinese fonts', () => {
  const { load } = createModuleLoader();
  const { CHINESE_FONTS_DATABASE } = load('../src/leak-test/claude-detector');

  assert.ok(CHINESE_FONTS_DATABASE.includes('Microsoft YaHei'));
  assert.ok(CHINESE_FONTS_DATABASE.includes('SimSun'));
  assert.ok(CHINESE_FONTS_DATABASE.includes('PingFang SC'));
  assert.ok(CHINESE_FONTS_DATABASE.includes('Hiragino Sans GB'));
  assert.ok(CHINESE_FONTS_DATABASE.includes('Source Han Sans CN'));
  assert.ok(CHINESE_FONTS_DATABASE.length >= 30, 'Should cover 30+ Chinese fonts');
});

test('CreepJS-grade anti-detection: illegal invocation and prototype purity', () => {
  const { load, context } = createModuleLoader();
  const { installLanguageSpoof } = load('../src/injected/language');
  const { installAntiDetection } = load('../src/injected/anti-detection');

  class MockNavigator {}
  const mockNavInstance = new MockNavigator();
  const mockWin = {
    Navigator: MockNavigator,
    navigator: mockNavInstance
  };

  installAntiDetection();
  installLanguageSpoof({
    enabled: true,
    language: 'en-US',
    languages: ['en-US', 'en'],
    acceptLanguage: 'en-US,en;q=0.9'
  }, mockWin);

  const desc = Object.getOwnPropertyDescriptor(MockNavigator.prototype, 'language');
  assert.ok(desc && typeof desc.get === 'function', 'Getter must exist on prototype');

  // 1. Illegal invocation check (calling with {} must throw TypeError)
  assert.throws(() => {
    desc.get.call({});
  }, TypeError, 'Calling native getter with {} must throw TypeError: Illegal invocation');

  // 2. Calling with valid navigator instance must succeed
  assert.equal(desc.get.call(mockNavInstance), 'en-US');

  // 3. Native getter is NOT a constructor
  assert.throws(() => {
    new (desc.get)();
  }, TypeError, 'Getter must not be constructible with new');

  // 4. Getter has no .prototype property
  assert.equal('prototype' in desc.get, false, 'Getter must have no prototype property');

  // 5. Getter inherits Function.prototype.toString (no own toString)
  assert.equal(desc.get.toString === desc.get.constructor.prototype.toString, true);
  assert.equal(Object.prototype.hasOwnProperty.call(desc.get, 'toString'), false);

  // 6. Reflect.ownKeys(navigator) does not leak language or languages
  const ownKeys = Reflect.ownKeys(mockNavInstance);
  assert.equal(ownKeys.includes('language'), false, 'language must not be own key of navigator instance');
  assert.equal(ownKeys.includes('languages'), false, 'languages must not be own key of navigator instance');
});

test('WebRTC network evaluation detects and blocks Chinese ISP IPv6 leaks', () => {
  const { load } = createModuleLoader();
  const { evaluateNetworkRisks } = load('../src/leak-test/network');

  const ipInfo = {
    ip: '38.34.12.42',
    countryCode: 'US',
    timezone: 'America/Los_Angeles'
  };

  // 模拟穿透暴露了中国电信 IPv6 (240e:...)
  const webrtcWithChineseIpv6 = {
    supported: true,
    localIps: [],
    publicIps: ['38.34.12.42', '240e:390:800:1234::1'],
    candidates: ['candidate:123 1 udp 12345 240e:390:800:1234::1 54321 typ srflx'],
    hasLeak: true,
    hasLocalLeak: false,
    statusMessage: 'Leaking'
  };

  const checks = evaluateNetworkRisks(ipInfo, webrtcWithChineseIpv6);
  const webrtcCheck = checks.find(c => c.id === 'net-webrtc');

  assert.ok(webrtcCheck, 'WebRTC check must be present');
  assert.equal(webrtcCheck.status, 'fail');
  assert.match(webrtcCheck.actualValue, /中国大陆.*IPv6/);
  assert.match(webrtcCheck.riskDescription, /中国大陆运营商 IPv6/);
});

test('Intl deep multi-dimension scan catches Chinese Intl locales', () => {
  const { load } = createModuleLoader();
  const { evaluateChineseRisk } = load('../src/leak-test/claude-detector');

  const mockWinWithChineseListFormat = {
    Intl: {
      DateTimeFormat: class {
        resolvedOptions() { return { timeZone: 'America/Los_Angeles', locale: 'en-US' }; }
        format() { return '10/29/2026'; }
      },
      RelativeTimeFormat: class {
        resolvedOptions() { return { locale: 'zh-CN' }; }
        format() { return '1天前'; }
      },
      ListFormat: class {
        resolvedOptions() { return { locale: 'zh-CN' }; }
        format(arr) { return arr.join('、'); }
      }
    },
    Date: class {
      getTimezoneOffset() { return 420; }
      toString() { return 'Thu Oct 29 2026 10:00:00 GMT-0700 (PDT)'; }
    },
    navigator: {
      language: 'en-US',
      languages: ['en-US', 'en'],
      platform: 'MacIntel'
    }
  };

  const audit = evaluateChineseRisk(mockWinWithChineseListFormat);
  const intlCheck = audit.checks.find(c => c.id === 'claude-intl');

  assert.ok(intlCheck, 'Intl check must be present');
  assert.equal(intlCheck.status, 'fail');
  assert.ok(audit.result.totalRiskPoints > 0, 'Risk points must be added for Chinese Intl leakage');
});

// 模拟浏览器的真实默认区域：不传 locale 时，Intl 服务与 Date 本地化方法都使用 defaultLocale
function createLocaleRealm(defaultLocale) {
  const realm = vm.runInNewContext(`(() => {
    const locale = ${JSON.stringify(defaultLocale)};
    const Intl = {};
    for (const name of ['DateTimeFormat', 'RelativeTimeFormat', 'ListFormat', 'Collator', 'NumberFormat', 'PluralRules']) {
      Intl[name] = class extends globalThis.Intl[name] {
        constructor(locales = locale, options) { super(locales, options); }
      };
    }
    for (const name of ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']) {
      const original = Date.prototype[name];
      Date.prototype[name] = function (locales = locale, options) { return original.call(this, locales, options); };
    }
    return { Date, Intl };
  })()`);
  class Navigator {}
  return { ...realm, Navigator, navigator: new Navigator() };
}

// 真实环境为 zh-CN 的浏览器，装上内置日本预设的时区与语言伪装
function createJapanProtectedWindow(load) {
  const { installTimezoneSpoof } = load('../src/injected/timezone');
  const { installLanguageSpoof } = load('../src/injected/language');
  const win = createLocaleRealm('zh-CN');
  const language = {
    enabled: true,
    language: 'ja-JP',
    languages: ['ja-JP', 'ja', 'en-US', 'en'],
    acceptLanguage: 'ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7'
  };
  installTimezoneSpoof({ enabled: true, timezone: 'Asia/Tokyo', offsetMinutes: -540 }, win, language.language);
  installLanguageSpoof(language, win);
  return win;
}

test('Intl scan does not flag Japanese output that uses kanji (issue #12)', () => {
  const { load } = createModuleLoader();
  const { evaluateChineseRisk } = load('../src/leak-test/claude-detector');

  const audit = evaluateChineseRisk(createJapanProtectedWindow(load));
  const intlCheck = audit.checks.find(c => c.id === 'claude-intl');

  assert.equal(intlCheck.status, 'pass', intlCheck.actualValue);
  assert.match(intlCheck.actualValue, /ja-JP/);
  assert.equal(audit.result.intlLocaleLeaked, false);
  assert.equal(audit.result.intlFormatLeaked, false);
  assert.equal(audit.result.totalRiskPoints, 0);
});

test('Intl scan flags Intl services and Date methods that still expose the real locale', () => {
  const { load } = createModuleLoader();
  const { evaluateChineseRisk } = load('../src/leak-test/claude-detector');
  const intlCheckOf = win => evaluateChineseRisk(win).checks.find(c => c.id === 'claude-intl');

  const unprotectedCheck = intlCheckOf(createLocaleRealm('zh-CN'));
  assert.equal(unprotectedCheck.status, 'fail');
  assert.match(unprotectedCheck.actualValue, /DateTimeFormat=zh-CN/);

  const serviceLeak = createJapanProtectedWindow(load);
  serviceLeak.Intl.RelativeTimeFormat = createLocaleRealm('zh-CN').Intl.RelativeTimeFormat;
  const serviceCheck = intlCheckOf(serviceLeak);
  assert.equal(serviceCheck.status, 'fail');
  assert.match(serviceCheck.actualValue, /RelativeTimeFormat=zh-CN/);

  // 真实时区与目标时区不同，未接管的方法连同真实时区一起暴露
  const previousTZ = process.env.TZ;
  process.env.TZ = 'Asia/Shanghai';
  try {
    const dateLeak = createJapanProtectedWindow(load);
    dateLeak.Date.prototype.toLocaleTimeString = createLocaleRealm('zh-CN').Date.prototype.toLocaleTimeString;
    const dateCheck = intlCheckOf(dateLeak);
    assert.equal(dateCheck.status, 'fail');
    assert.match(dateCheck.actualValue, /toLocaleTimeString/);
    assert.doesNotMatch(dateCheck.actualValue, /toLocaleDateString/);
  } finally {
    if (previousTZ === undefined) delete process.env.TZ;
    else process.env.TZ = previousTZ;
  }
});

test('WebRTC createOffer and createAnswer support both Promise and legacy callback styles', async () => {
  class MockRTCPeerConnection {
    async createOffer(...args) {
      const desc = { type: 'offer', sdp: 'v=0\na=candidate:1 1 udp 1 10.0.0.1 1234 typ host\na=candidate:2 1 udp 2 38.34.12.42 1234 typ srflx raddr 38.34.12.42\n' };
      if (typeof args[0] === 'function') {
        args[0](desc);
        return;
      }
      return desc;
    }
    async createAnswer(...args) {
      const desc = { type: 'answer', sdp: 'v=0\na=candidate:1 1 udp 1 192.168.1.1 1234 typ host\na=candidate:2 1 udp 2 38.34.12.42 1234 typ srflx raddr 38.34.12.42\n' };
      if (typeof args[0] === 'function') {
        args[0](desc);
        return;
      }
      return desc;
    }
    addEventListener() {}
    removeEventListener() {}
  }

  const { load } = createModuleLoader();
  const { installAntiDetection } = load('../src/injected/anti-detection');
  const { installWebRTCSpoof } = load('../src/injected/webrtc');

  installAntiDetection();
  const mockWin = { RTCPeerConnection: MockRTCPeerConnection };
  installWebRTCSpoof({ enabled: true, policy: 'disable_non_proxied_udp' }, mockWin);

  const pc = new mockWin.RTCPeerConnection();

  // 1. Promise style
  const offerPromiseResult = await pc.createOffer();
  assert.equal(offerPromiseResult.sdp.includes('10.0.0.1'), false, 'Promise offer must sanitize private IP');
  assert.equal(offerPromiseResult.sdp.includes('38.34.12.42'), true, 'Promise offer must preserve public proxy IP');

  // 2. Legacy callback style
  let callbackOfferResult = null;
  await new Promise((resolve) => {
    pc.createOffer((offer) => {
      callbackOfferResult = offer;
      resolve();
    });
  });
  assert.ok(callbackOfferResult, 'Callback should have been called');
  assert.equal(callbackOfferResult.sdp.includes('10.0.0.1'), false, 'Callback offer must sanitize private IP');
  assert.equal(callbackOfferResult.sdp.includes('38.34.12.42'), true, 'Callback offer must preserve public proxy IP');

  // 3. Native function disguise checks
  assert.equal(Function.prototype.toString.call(pc.createOffer), 'function createOffer() { [native code] }');
  assert.equal(Function.prototype.toString.call(pc.createAnswer), 'function createAnswer() { [native code] }');
  assert.equal(Function.prototype.toString.call(pc.addEventListener), 'function addEventListener() { [native code] }');
  assert.equal(Function.prototype.toString.call(pc.removeEventListener), 'function removeEventListener() { [native code] }');
});

test('Cross-origin iframe contentWindow access must not throw SecurityError (Cloudflare & OpenAI login fix)', () => {
  // 模拟跨域 WindowProxy: 访问非白名单属性（如 document 或自定义属性）会抛出 DOMException SecurityError
  const crossOriginWindow = new Proxy({}, {
    get(_target, prop) {
      if (['postMessage', 'blur', 'focus', 'close', 'closed', 'frames', 'length', 'opener', 'parent', 'self', 'top', 'window'].includes(String(prop))) {
        return () => {};
      }
      const err = new Error(`Blocked a frame with origin "https://target.com" from accessing a cross-origin frame.`);
      err.name = 'SecurityError';
      throw err;
    }
  });

  class MockHTMLIFrameElement {
    constructor(win = crossOriginWindow) {
      this._win = win;
    }
  }
  Object.defineProperty(MockHTMLIFrameElement.prototype, 'contentWindow', {
    get() {
      return this._win;
    },
    configurable: true,
    enumerable: true
  });

  let configListener;
  let configRequest;
  const mockWin = {
    location: { hostname: 'example.com' },
    addEventListener: (_type, listener) => { configListener = listener; },
    postMessage: data => { configRequest = data; },
    Intl,
    Date
  };

  const { load, context } = createModuleLoader({
    window: mockWin,
    navigator: { language: 'en-US', languages: ['en-US', 'en'], userAgent: '' },
    HTMLIFrameElement: MockHTMLIFrameElement,
    Document: class MockDocument { createElement() { return new MockHTMLIFrameElement(); } },
    document: { createElement: () => new MockHTMLIFrameElement() },
    sessionStorage: { getItem: () => null, setItem: () => {} }
  });

  const { installAntiDetection } = load('../src/injected/anti-detection');
  installAntiDetection();

  // 运行 injected 脚本
  load('../src/injected/injected');
  configListener({ source: mockWin, data: { type: '__VM_RES__', nonce: configRequest.nonce, config: { enabled: true } } });

  // 1. 跨域 iframe (如 Cloudflare Turnstile / OpenAI Auth0): 访问 contentWindow 绝对不能抛出 SecurityError
  const crossFrame = new MockHTMLIFrameElement(crossOriginWindow);
  assert.doesNotThrow(() => {
    const win = crossFrame.contentWindow;
    assert.equal(typeof win.postMessage, 'function');
  });

  // 2. 同域 iframe: 能够正常访问
  const sameOriginWindow = {
    document: {},
    location: { href: 'https://example.com' },
    postMessage: () => {}
  };
  const sameFrame = new MockHTMLIFrameElement(sameOriginWindow);
  assert.doesNotThrow(() => {
    const win = sameFrame.contentWindow;
    assert.ok(win);
  });
});

test('Intl and RTCPeerConnection constructors must preserve static methods (e.g. supportedLocalesOf, generateCertificate)', () => {
  const { load, context } = createModuleLoader();
  const mockWin = {
    Intl: {
      DateTimeFormat: Intl.DateTimeFormat,
      NumberFormat: Intl.NumberFormat,
      Collator: Intl.Collator,
      PluralRules: Intl.PluralRules,
      RelativeTimeFormat: Intl.RelativeTimeFormat,
      ListFormat: Intl.ListFormat
    },
    navigator: {
      language: 'en-US',
      languages: ['en-US', 'en']
    },
    Navigator: class {},
    Date: class MockDate {
      getTime() { return Date.now(); }
      getTimezoneOffset() { return 0; }
    },
    RTCPeerConnection: class MockPC {
      static defaultIceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
      static generateCertificate() { return Promise.resolve({}); }
      addEventListener() {}
      removeEventListener() {}
      createOffer() { return Promise.resolve({ type: 'offer', sdp: '' }); }
      createAnswer() { return Promise.resolve({ type: 'answer', sdp: '' }); }
    }
  };

  const { installLanguageSpoof } = load('../src/injected/language');
  const { installTimezoneSpoof } = load('../src/injected/timezone');
  const { installWebRTCSpoof } = load('../src/injected/webrtc');

  installLanguageSpoof({
    enabled: true,
    language: 'en-US',
    languages: ['en-US', 'en'],
    acceptLanguage: 'en-US,en;q=0.9'
  }, mockWin);

  installTimezoneSpoof({
    enabled: true,
    timezone: 'America/Los_Angeles',
    offsetMinutes: 420
  }, mockWin, 'en-US');

  installWebRTCSpoof({
    enabled: true,
    policy: 'disable_non_proxied_udp'
  }, mockWin);

  // 1. Intl.NumberFormat.supportedLocalesOf must be a function and callable (OpenAI Auth fix)
  assert.equal(typeof mockWin.Intl.NumberFormat.supportedLocalesOf, 'function');
  const nfLocales = mockWin.Intl.NumberFormat.supportedLocalesOf(['en-US', 'zh-CN']);
  assert.ok(Array.isArray(nfLocales));
  assert.ok(nfLocales.includes('en-US'));

  // 2. Intl.DateTimeFormat.supportedLocalesOf
  assert.equal(typeof mockWin.Intl.DateTimeFormat.supportedLocalesOf, 'function');
  const dtfLocales = mockWin.Intl.DateTimeFormat.supportedLocalesOf(['en-US']);
  assert.ok(Array.isArray(dtfLocales));
  assert.ok(dtfLocales.includes('en-US'));

  // 3. Intl.Collator.supportedLocalesOf
  assert.equal(typeof mockWin.Intl.Collator.supportedLocalesOf, 'function');

  // 4. Intl.PluralRules.supportedLocalesOf
  assert.equal(typeof mockWin.Intl.PluralRules.supportedLocalesOf, 'function');

  // 5. Intl.RelativeTimeFormat.supportedLocalesOf
  assert.equal(typeof mockWin.Intl.RelativeTimeFormat.supportedLocalesOf, 'function');

  // 6. Intl.ListFormat.supportedLocalesOf
  assert.equal(typeof mockWin.Intl.ListFormat.supportedLocalesOf, 'function');

  // 7. RTCPeerConnection static methods
  assert.equal(typeof mockWin.RTCPeerConnection.generateCertificate, 'function');
  assert.ok(Array.isArray(mockWin.RTCPeerConnection.defaultIceServers));
});

test('Native method stealth: getCurrentPosition, getTimezoneOffset, and Date.toString have no .prototype and are non-constructors', () => {
  const { load, context } = createModuleLoader();
  const { installAntiDetection } = load('../src/injected/anti-detection');
  const { installTimezoneSpoof } = load('../src/injected/timezone');
  const { installGeolocationSpoof } = load('../src/injected/geolocation');

  installAntiDetection();

  // Create a mock Geolocation prototype where native method has no prototype
  const mockGeoMethod = { ['getCurrentPosition']() {} }.getCurrentPosition;
  const mockWatchMethod = { ['watchPosition']() {} }.watchPosition;
  const mockClearWatchMethod = { ['clearWatch']() {} }.clearWatch;

  class MockGeolocation {}
  MockGeolocation.prototype.getCurrentPosition = mockGeoMethod;
  MockGeolocation.prototype.watchPosition = mockWatchMethod;
  MockGeolocation.prototype.clearWatch = mockClearWatchMethod;

  const mockDateToString = { ['toString']() {} }.toString;
  const mockDateOffset = { ['getTimezoneOffset']() {} }.getTimezoneOffset;

  class MockDate {
    getTime() { return 1000000; }
  }
  MockDate.prototype.toString = mockDateToString;
  MockDate.prototype.getTimezoneOffset = mockDateOffset;

  const mockWin = {
    navigator: {
      geolocation: new MockGeolocation()
    },
    Geolocation: MockGeolocation,
    Date: MockDate,
    Intl: { DateTimeFormat: class {} }
  };

  installGeolocationSpoof({
    enabled: true,
    latitude: 37.7749,
    longitude: -122.4194,
    accuracy: 50,
    randomRadiusMeters: 0,
    spoofPermission: true,
    history: []
  }, mockWin);

  installTimezoneSpoof({
    enabled: true,
    timezone: 'America/Los_Angeles',
    offsetMinutes: 420
  }, mockWin, 'en-US');

  const fnList = [
    { fn: mockWin.navigator.geolocation.getCurrentPosition, name: 'getCurrentPosition' },
    { fn: mockWin.Date.prototype.getTimezoneOffset, name: 'getTimezoneOffset' },
    { fn: mockWin.Date.prototype.toString, name: 'toString' }
  ];

  for (const { fn, name } of fnList) {
    // 1. Must output [native code]
    assert.equal(fn.toString(), `function ${name}() { [native code] }`);
    assert.equal(context.Function.prototype.toString.call(fn), `function ${name}() { [native code] }`);

    // 2. Must NOT have .prototype property (noProto = true)
    assert.equal('prototype' in fn, false, `${name} must have no .prototype`);

    // 3. Must NOT be constructible with new (notConstructor = true)
    assert.throws(() => {
      new fn();
    }, TypeError, `${name} must throw TypeError on new`);

    // 4. Must inherit Function.prototype.toString
    assert.equal(fn.toString === context.Function.prototype.toString, true);
    assert.equal(Object.prototype.hasOwnProperty.call(fn, 'toString'), false);
  }
});

test('Intl classes and Language getters: 100% prototype purity and Illegal invocation checks', () => {
  const { load, context } = createModuleLoader();
  const { installLanguageSpoof } = load('../src/injected/language');
  const { installTimezoneSpoof } = load('../src/injected/timezone');
  const { installSpeechSpoof } = load('../src/injected/speech');

  class MockNavigator {}
  const navProto = MockNavigator.prototype;
  Object.defineProperty(navProto, 'language', {
    get() {
      if (!(this instanceof MockNavigator)) throw new TypeError('Illegal invocation');
      return 'zh-CN';
    },
    configurable: true,
    enumerable: true
  });
  Object.defineProperty(navProto, 'languages', {
    get() {
      if (!(this instanceof MockNavigator)) throw new TypeError('Illegal invocation');
      return Object.freeze(['zh-CN', 'zh']);
    },
    configurable: true,
    enumerable: true
  });

  const mockNavInstance = new MockNavigator();

  class MockSpeechSynthesis {
    getVoices() {
      return [{ name: 'Alex', lang: 'en-US' }];
    }
  }

  const mockWin = {
    Navigator: MockNavigator,
    navigator: mockNavInstance,
    Intl: {
      ...context.Intl,
      NumberFormat: context.Intl.NumberFormat,
      DateTimeFormat: context.Intl.DateTimeFormat,
      Collator: context.Intl.Collator,
      PluralRules: context.Intl.PluralRules
    },
    Date: context.Date,
    SpeechSynthesis: MockSpeechSynthesis,
    speechSynthesis: new MockSpeechSynthesis()
  };

  // Install Timezone and Language
  installTimezoneSpoof({
    enabled: true,
    timezone: 'America/New_York',
    offsetMinutes: 300
  }, mockWin, 'en-US');

  installLanguageSpoof({
    enabled: true,
    language: 'en-US',
    languages: ['en-US', 'en'],
    acceptLanguage: 'en-US,en;q=0.9'
  }, mockWin);

  installSpeechSpoof(mockWin);

  // 1. Illegal invocation checks on Navigator getters
  const langDesc = Object.getOwnPropertyDescriptor(navProto, 'language');
  assert.equal(langDesc.get.call(mockNavInstance), 'en-US', 'Calling on navigator returns spoofed language');
  assert.throws(() => {
    langDesc.get.call(navProto);
  }, TypeError, 'Calling on Navigator.prototype must throw TypeError: Illegal invocation');
  assert.throws(() => {
    langDesc.get.call({});
  }, TypeError, 'Calling on {} must throw TypeError: Illegal invocation');

  const langsDesc = Object.getOwnPropertyDescriptor(navProto, 'languages');
  assert.deepEqual(Array.from(langsDesc.get.call(mockNavInstance)), ['en-US', 'en']);
  assert.throws(() => {
    langsDesc.get.call(navProto);
  }, TypeError, 'Calling languages on Navigator.prototype must throw TypeError: Illegal invocation');

  // 2. Intl.NumberFormat purity
  const nf = new mockWin.Intl.NumberFormat();
  assert.equal(nf.hasOwnProperty('resolvedOptions'), false, 'Intl.NumberFormat instance must NOT have own resolvedOptions');
  assert.equal(nf.resolvedOptions === mockWin.Intl.NumberFormat.prototype.resolvedOptions, true, 'resolvedOptions must be inherited from prototype');
  assert.equal(nf.constructor === mockWin.Intl.NumberFormat, true, 'Instance constructor must match Intl.NumberFormat');
  assert.equal(nf.resolvedOptions().locale, 'en-US', 'Resolved locale must be en-US');

  // ECMA-402 calling without new
  const nfNoNew = mockWin.Intl.NumberFormat();
  assert.equal(nfNoNew.constructor === mockWin.Intl.NumberFormat, true);
  assert.equal(mockWin.Intl.NumberFormat.supportedLocalesOf(['en-US', 'zh-CN']).length > 0, true);

  // 3. Intl.DateTimeFormat purity
  const dtf = new mockWin.Intl.DateTimeFormat();
  assert.equal(dtf.hasOwnProperty('resolvedOptions'), false, 'Intl.DateTimeFormat instance must NOT have own resolvedOptions');
  assert.equal(dtf.resolvedOptions === mockWin.Intl.DateTimeFormat.prototype.resolvedOptions, true, 'DateTimeFormat resolvedOptions must be inherited');
  assert.equal(dtf.constructor === mockWin.Intl.DateTimeFormat, true, 'Instance constructor must match Intl.DateTimeFormat');
  assert.equal(dtf.resolvedOptions().timeZone, 'America/New_York', 'Resolved timeZone must be America/New_York');

  const dtfNoNew = mockWin.Intl.DateTimeFormat();
  assert.equal(dtfNoNew.constructor === mockWin.Intl.DateTimeFormat, true);

  // 4. SpeechSynthesis instance has no own getVoices property
  assert.equal(Object.prototype.hasOwnProperty.call(mockWin.speechSynthesis, 'getVoices'), false, 'speechSynthesis must not have own getVoices property');
});

function createFreshRealmOverrides() {
  const esBuiltins = vm.runInNewContext(
    '({ Function, Date, Intl, Error, TypeError, Number, String, Array, Object, Proxy, Reflect, Set, Map, WeakMap, WeakSet, Math, RegExp, Promise, JSON, encodeURIComponent, decodeURIComponent })'
  );
  return {
    ...esBuiltins,
    URL,
    setTimeout,
    clearTimeout,
    atob
  };
}

test('Cross-realm lies() audit passes for Function.prototype.toString and Canvas measureText/FontFaceSet', () => {
  const realm = createFreshRealmOverrides();
  const iframeRealm = vm.runInNewContext('({ Function, TypeError })');
  const crossToString = iframeRealm.Function.prototype.toString;
  const isCrossNative = (fn) => /\{\s*\[native code\]\s*\}\s*$/.test(crossToString.call(fn));

  const getContextCalls = [];
  class MockCanvasContext2D {
    constructor() {
      this.font = '10px sans-serif';
    }
  }
  const origMeasureText = {
    measureText(text) {
      return { width: this.font.includes('PingFang SC') ? 123 : 50 + String(text).length };
    }
  }.measureText;
  MockCanvasContext2D.prototype.measureText = origMeasureText;

  class MockHTMLCanvasElement {
    getContext(type) {
      getContextCalls.push(type);
      return new MockCanvasContext2D();
    }
  }
  const origGetContext = MockHTMLCanvasElement.prototype.getContext;

  const fontCheckArgs = [];
  class MockFontFaceSet {
    check(...args) {
      fontCheckArgs.push(args);
      return args[0].includes('Arial');
    }
    forEach(cb, thisArg) {
      cb.call(thisArg, { family: 'PingFang SC' });
      cb.call(thisArg, { family: 'Arial' });
    }
  }
  const docFonts = new MockFontFaceSet();

  const mockWin = {
    ...realm,
    location: { protocol: 'https:', hostname: 'who.1ms.dog' },
    CanvasRenderingContext2D: MockCanvasContext2D,
    HTMLCanvasElement: MockHTMLCanvasElement,
    FontFaceSet: MockFontFaceSet,
    document: { fonts: docFonts }
  };

  const { load } = createModuleLoader({ ...realm, window: mockWin });
  const { installAntiDetection } = load('../src/injected/anti-detection');
  const { setupCanvasSpoofing } = load('../src/injected/canvas-spoofing');

  installAntiDetection(mockWin);
  setupCanvasSpoofing({
    enabled: true,
    spoofFonts: true,
    targetFonts: ['PingFang SC', 'Microsoft YaHei']
  }, mockWin);

  // 1. Function.prototype.toString stealth (including cross-realm)
  assert.equal(isCrossNative(mockWin.Function.prototype.toString), true);
  assert.equal(mockWin.Function.prototype.toString.call(mockWin.Function.prototype.toString), 'function toString() { [native code] }');
  assert.equal(Object.prototype.hasOwnProperty.call(mockWin.Function.prototype.toString, 'prototype'), false);
  assert.throws(() => new mockWin.Function.prototype.toString(), { name: 'TypeError' });
  assert.throws(() => mockWin.Function.prototype.toString.call({}), { name: 'TypeError' });

  // 2. CanvasRenderingContext2D.prototype.measureText stealth & functionality
  const mt = MockCanvasContext2D.prototype.measureText;
  assert.equal(isCrossNative(mt), true, 'measureText must pass fresh iframe Function.prototype.toString');
  assert.equal(mockWin.Function.prototype.toString.call(mt), 'function measureText() { [native code] }');
  assert.equal(Object.prototype.hasOwnProperty.call(mt, 'prototype'), false, 'measureText must have no .prototype');
  assert.equal(Object.prototype.hasOwnProperty.call(mt, 'toString'), false, 'measureText must not have own toString');
  assert.throws(() => new mt(), { name: 'TypeError' });

  // HTMLCanvasElement.prototype.getContext must not be hijacked or stamp own measureText on contexts
  assert.equal(MockHTMLCanvasElement.prototype.getContext, origGetContext);
  const ctx = new MockHTMLCanvasElement().getContext('2d');
  assert.equal(Object.prototype.hasOwnProperty.call(ctx, 'measureText'), false);
  assert.equal(getContextCalls.length, 1);

  // PingFang SC is masked to fallback sans-serif; Arial is untouched
  ctx.font = '72px "PingFang SC", sans-serif';
  const maskedRes = ctx.measureText('Who');
  assert.equal(maskedRes.width, 53);
  assert.equal(ctx.font, '72px "PingFang SC", sans-serif', 'ctx.font must be restored after measurement');

  ctx.font = '72px Arial, sans-serif';
  assert.equal(ctx.measureText('Who').width, 53);

  // 3. __vm_masked_fonts is hidden on web pages, visible on extension diagnostic pages
  assert.equal('__vm_masked_fonts' in mockWin, false, 'Web pages must not expose __vm_masked_fonts');

  const extWin = { ...mockWin, location: { protocol: 'chrome-extension:', hostname: 'ext' } };
  setupCanvasSpoofing({
    enabled: true,
    spoofFonts: true,
    targetFonts: ['PingFang SC']
  }, extWin);
  assert.equal(extWin.__vm_masked_fonts instanceof realm.Set, true);
  assert.equal(extWin.__vm_masked_fonts.has('pingfangsc'), true);

  // 4. FontFaceSet.prototype.check & forEach
  assert.equal(docFonts.check('16px "PingFang SC"'), false);
  assert.equal(docFonts.check('16px Arial'), true);
  assert.equal(fontCheckArgs[0].length, 1, 'check() must not pass trailing undefined text arg');

  const seenFonts = [];
  docFonts.forEach((f) => seenFonts.push(f.family));
  assert.deepEqual(seenFonts, ['Arial']);
});

test('Dynamic DST timezone calculation and Date constructor alignment', () => {
  const realm = createFreshRealmOverrides();
  const iframeRealm = vm.runInNewContext('({ Function })');
  const crossToString = iframeRealm.Function.prototype.toString;

  const mockWin = {
    ...realm,
    Intl: realm.Intl,
    Date: realm.Date
  };

  const { load } = createModuleLoader({ ...realm, window: mockWin });
  const { installAntiDetection } = load('../src/injected/anti-detection');
  const { installTimezoneSpoof } = load('../src/injected/timezone');

  installAntiDetection(mockWin);
  // Intentionally pass stale summer offset (420) for America/Los_Angeles
  installTimezoneSpoof({
    enabled: true,
    timezone: 'America/Los_Angeles',
    offsetMinutes: 420
  }, mockWin, 'en-US');

  // 1. Winter date (PST = UTC-8 = 480 minutes), despite stale config.offsetMinutes = 420
  const winter = new mockWin.Date('2026-11-25T12:00:00Z');
  assert.equal(winter.getTimezoneOffset(), 480);
  assert.match(winter.toString(), /GMT-0800 \(Pacific Standard Time\)/);
  assert.equal(winter.toDateString(), 'Wed Nov 25 2026');

  const winterRollover = new mockWin.Date('2026-11-25T06:00:00Z');
  assert.equal(winterRollover.toDateString(), 'Tue Nov 24 2026');

  // 2. Summer date (PDT = UTC-7 = 420 minutes)
  const summer = new mockWin.Date('2026-07-15T12:00:00Z');
  assert.equal(summer.getTimezoneOffset(), 420);
  assert.match(summer.toString(), /GMT-0700 \(Pacific Daylight Time\)/);

  // 3. who.1ms.dog weekInfo probe: new Date(2024, 0, 7) must align with America/Los_Angeles Sunday
  const jan7 = new mockWin.Date(2024, 0, 7);
  assert.equal(jan7.toISOString(), '2024-01-07T08:00:00.000Z');
  assert.equal(jan7.getDay(), 0);
  assert.equal(new mockWin.Intl.DateTimeFormat('en-US', { weekday: 'long' }).format(jan7), 'Sunday');

  // 4. Local datetime string vs explicit UTC / date-only ISO strings
  const localIso = new mockWin.Date('2024-01-07T00:00:00');
  assert.equal(localIso.toISOString(), '2024-01-07T08:00:00.000Z');
  assert.equal(mockWin.Date.parse('2024-01-07T00:00:00'), Date.parse('2024-01-07T08:00:00Z'));

  const dateOnly = new mockWin.Date('2024-01-07');
  assert.equal(dateOnly.toISOString(), '2024-01-07T00:00:00.000Z');

  const explicitUtc = new mockWin.Date('2024-01-07T00:00:00Z');
  assert.equal(explicitUtc.toISOString(), '2024-01-07T00:00:00.000Z');

  // 5. Date() called without new + instanceof + constructor stealth
  const calledAsFn = mockWin.Date();
  assert.equal(typeof calledAsFn, 'string');
  assert.match(calledAsFn, /GMT-0[78]00/);
  assert.equal(winter instanceof mockWin.Date, true);
  assert.equal(mockWin.Date.prototype.constructor, mockWin.Date);
  assert.equal(/\{\s*\[native code\]\s*\}\s*$/.test(crossToString.call(mockWin.Date)), true);
  assert.equal(/\{\s*\[native code\]\s*\}\s*$/.test(crossToString.call(mockWin.Date.prototype.toDateString)), true);
});

test('Worker spoofing keeps WorkerNavigator languages, Intl timeZone, and Date consistent and intercepts Blob/Data Workers', () => {
  const realm = createFreshRealmOverrides();
  const iframeRealm = vm.runInNewContext('({ Function })');
  const crossToString = iframeRealm.Function.prototype.toString;

  const { load } = createModuleLoader(realm);
  const { buildWorkerBootstrap, installWorkerSpoof } = load('../src/injected/worker');

  const config = {
    enabled: true,
    debugMode: false,
    geolocation: { enabled: false, latitude: 0, longitude: 0, accuracy: 50, randomize: false, randomRadiusMeters: 0, spoofPermission: false },
    timezone: { enabled: true, timezone: 'America/Los_Angeles', offsetMinutes: 420 },
    language: { enabled: true, language: 'en-US', languages: ['en-US', 'en'], acceptLanguage: 'en-US,en;q=0.9' },
    canvas: { enabled: false, spoofFonts: false, targetFonts: [] },
    webrtc: { enabled: false, policy: 'disable_non_proxied_udp' }
  };

  const bootstrap = buildWorkerBootstrap(config);
  assert.ok(bootstrap.length > 0);

  // 1. Execute bootstrap inside an isolated DedicatedWorkerGlobalScope simulation
  const workerRealm = vm.createContext(createFreshRealmOverrides());
  workerRealm.self = workerRealm;
  workerRealm.globalThis = workerRealm;
  vm.runInContext(`
    class WorkerNavigator {}
    Object.defineProperty(WorkerNavigator.prototype, 'language', {
      get() {
        if (!(this instanceof WorkerNavigator)) throw new TypeError('Illegal invocation');
        return 'zh-CN';
      },
      configurable: true,
      enumerable: true
    });
    Object.defineProperty(WorkerNavigator.prototype, 'languages', {
      get() {
        if (!(this instanceof WorkerNavigator)) throw new TypeError('Illegal invocation');
        return Object.freeze(['zh-CN', 'zh']);
      },
      configurable: true,
      enumerable: true
    });
    globalThis.WorkerNavigator = WorkerNavigator;
    globalThis.navigator = new WorkerNavigator();
  `, workerRealm);

  vm.runInContext(bootstrap, workerRealm);

  const workerProbe = vm.runInContext(`({
    lang: navigator.language,
    langs: [...(navigator.languages || [])].join(),
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    locale: Intl.DateTimeFormat().resolvedOptions().locale,
    nfLocale: new Intl.NumberFormat().resolvedOptions().locale,
    winterOffset: new Date('2026-11-25T12:00:00Z').getTimezoneOffset(),
    summerOffset: new Date('2026-07-15T12:00:00Z').getTimezoneOffset(),
    sunday: new Intl.DateTimeFormat('en-US', { weekday: 'long' }).format(new Date(2024, 0, 7)),
    fnToStr: Function.prototype.toString.call(Object.getOwnPropertyDescriptor(WorkerNavigator.prototype, 'languages').get),
    dateToStr: Function.prototype.toString.call(Date.prototype.getTimezoneOffset),
    hasProto: 'prototype' in Object.getOwnPropertyDescriptor(WorkerNavigator.prototype, 'languages').get
  })`, workerRealm);

  assert.equal(workerProbe.lang, 'en-US');
  assert.equal(workerProbe.langs, 'en-US,en');
  assert.equal(workerProbe.tz, 'America/Los_Angeles');
  assert.equal(workerProbe.locale, 'en-US');
  assert.equal(workerProbe.nfLocale, 'en-US');
  assert.equal(workerProbe.winterOffset, 480);
  assert.equal(workerProbe.summerOffset, 420);
  assert.equal(workerProbe.sunday, 'Sunday');
  assert.equal(workerProbe.fnToStr, 'function get languages() { [native code] }');
  assert.equal(workerProbe.dateToStr, 'function getTimezoneOffset() { [native code] }');
  assert.equal(workerProbe.hasProto, false);
  assert.throws(
    () => vm.runInContext("Object.getOwnPropertyDescriptor(WorkerNavigator.prototype, 'language').get.call({})", workerRealm),
    { name: 'TypeError' }
  );

  // 2. Verify installWorkerSpoof intercepts classic Blob, module Blob, Data URL, and passes through remote URLs
  let blobId = 0;
  const storedBlobs = new Map();
  const revokedUrls = [];

  class MockBlob {
    constructor(parts, opts = {}) {
      this.parts = parts;
      this.type = opts.type || '';
      this.size = parts.length;
    }
    slice() { return this; }
  }
  const MockURL = {
    createObjectURL(blob) {
      const id = `blob:https://who.1ms.dog/${++blobId}`;
      storedBlobs.set(id, blob);
      return id;
    },
    revokeObjectURL(url) {
      revokedUrls.push(url);
      storedBlobs.delete(url);
    }
  };
  class MockWorker {
    constructor(url, options) {
      this.url = url;
      this.options = options;
    }
  }

  const hostWin = {
    ...realm,
    Blob: MockBlob,
    URL: MockURL,
    Worker: MockWorker
  };
  installWorkerSpoof(() => config, hostWin);

  // Classic Blob Worker
  const origBlob = new hostWin.Blob(['postMessage(1);'], { type: 'text/javascript' });
  const origUrl = hostWin.URL.createObjectURL(origBlob);
  const classicWorker = new hostWin.Worker(origUrl);
  assert.notEqual(classicWorker.url, origUrl);
  assert.equal(classicWorker instanceof hostWin.Worker, true);
  assert.equal(hostWin.Worker.prototype.constructor, hostWin.Worker);
  assert.equal(/\{\s*\[native code\]\s*\}\s*$/.test(crossToString.call(hostWin.Worker)), true);
  const wrappedClassicBlob = storedBlobs.get(classicWorker.url);
  assert.equal(wrappedClassicBlob.parts[0], bootstrap);
  assert.equal(wrappedClassicBlob.parts[2], origBlob);

  // Module Blob Worker
  const modWorker = new hostWin.Worker(origUrl, { type: 'module' });
  const wrappedModBlob = storedBlobs.get(modWorker.url);
  assert.match(wrappedModBlob.parts[0], /^import "blob:https:\/\/who\.1ms\.dog\/\d+";\n$/);
  assert.equal(wrappedModBlob.parts[1], origBlob);

  // Same-origin file URL untouched
  const fileWorker = new hostWin.Worker('/assets/app.js');
  assert.equal(fileWorker.url, '/assets/app.js');

  // Data URL Worker wrapped
  const dataWorker = new hostWin.Worker('data:text/javascript,postMessage(2)');
  assert.ok(dataWorker.url.startsWith('data:text/javascript;charset=utf-8,'));
  const decodedData = decodeURIComponent(dataWorker.url.slice('data:text/javascript;charset=utf-8,'.length));
  assert.ok(decodedData.startsWith(bootstrap));
  assert.ok(decodedData.endsWith('postMessage(2)'));
});

test('DEFAULT_CONFIG includes 1ms.dog detection domain out of the box', () => {
  const { load } = createModuleLoader({ URL });
  const { DEFAULT_CONFIG } = load('../src/shared/defaults');
  const { isSiteEnabled } = load('../src/shared/domain-matcher');

  assert.equal(isSiteEnabled('who.1ms.dog', DEFAULT_CONFIG), true);
  assert.equal(isSiteEnabled('1ms.dog', DEFAULT_CONFIG), true);
});
