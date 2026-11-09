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

// 在独立 realm 中加载真实模块并安装时区伪装；宿主的 Date 保持原生，作为对照
function spoofedWindow(timezone, offsetMinutes = 0) {
  const context = vm.createContext({ console });
  const modules = new Map();
  const load = file => {
    if (!modules.has(file)) {
      const module = { exports: {} };
      modules.set(file, module);
      const fn = vm.runInContext(`(function (exports, require, module) {${transpile(readFileSync(file, 'utf8'))}\n})`, context);
      fn(module.exports, spec => load(resolve(dirname(file), `${spec}.ts`)), module);
    }
    return modules.get(file).exports;
  };
  const { installTimezoneSpoof } = load(resolve(root, 'src/injected/timezone.ts'));
  const win = vm.runInContext('({ Date, Intl: { DateTimeFormat: Intl.DateTimeFormat }, TypeError })', context);
  installTimezoneSpoof({ enabled: true, timezone, offsetMinutes }, win, 'en-US');
  return win;
}

// 进程时区可在运行时切换，用它模拟“真实系统时区”
function inTimeZone(timeZone, fn) {
  const previous = process.env.TZ;
  process.env.TZ = timeZone;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

// 时区全名随 ICU 默认语言变化，比较时只看其余部分
const withoutZoneName = value => typeof value === 'string' ? value.replace(/ \(.+\)$/, '') : value;

// 伪装后的 Date（真实时区为 realZone）必须与目标时区下的原生 Date 表现一致
function assertMatchesNative(targetZone, probe, realZones = ['Asia/Shanghai', 'UTC', 'America/New_York']) {
  const expected = inTimeZone(targetZone, () => probe(Date)).map(withoutZoneName);
  for (const realZone of realZones) {
    const SpoofedDate = spoofedWindow(targetZone).Date;
    const actual = inTimeZone(realZone, () => probe(SpoofedDate)).map(withoutZoneName);
    assert.deepEqual(actual, expected, `target ${targetZone}, real ${realZone}`);
  }
}

const TARGET_ZONES = [
  'America/Los_Angeles', 'Europe/Berlin', 'Asia/Tokyo', 'Asia/Kolkata', 'Asia/Kathmandu', 'America/St_Johns',
  'Australia/Lord_Howe', 'Pacific/Apia', 'Pacific/Kiritimati', 'Etc/GMT+12', 'Asia/Shanghai', 'UTC'
];

// 固定种子的伪随机时刻，覆盖 1800–2100 年
function sampleInstants(count, seed = 20261108) {
  let state = seed;
  const next = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
  const from = Date.UTC(1800, 0, 1);
  const to = Date.UTC(2100, 0, 1);
  return Array.from({ length: count }, () => Math.floor(from + next() * (to - from)));
}

const INSTANTS = [
  0, -1, 1, NaN, 8.64e15, -8.64e15,
  Date.UTC(2026, 10, 8, 20), Date.UTC(2026, 6, 15, 20),
  // 洛杉矶 2026 年夏令时切换前后
  Date.UTC(2026, 2, 8, 9, 59, 59, 999), Date.UTC(2026, 2, 8, 10), Date.UTC(2026, 10, 1, 8, 59, 59, 999), Date.UTC(2026, 10, 1, 9),
  // 地方平时 (LMT) 与公元前
  Date.UTC(1883, 10, 18, 20), Date.UTC(1900, 0, 1), -62198755200000, -62198755200001,
  ...sampleInstants(150)
];

const readLocal = D => INSTANTS.map(time => {
  const date = new D(time);
  return [
    date.getFullYear(), date.getYear(), date.getMonth(), date.getDate(), date.getDay(),
    date.getHours(), date.getMinutes(), date.getSeconds(), date.getMilliseconds(), date.getTimezoneOffset(),
    withoutZoneName(date.toString()), date.toDateString(), withoutZoneName(date.toTimeString())
  ];
});

test('local getters and string conversions follow the IANA rules of the spoofed zone', () => {
  for (const zone of TARGET_ZONES) {
    assertMatchesNative(zone, readLocal);
  }
});

test('DST is derived from the zone, not from the static offset in the preset (issue #13)', () => {
  // 预设里的 offsetMinutes = 420 只对夏令时成立
  const { Date: SpoofedDate } = inTimeZone('Asia/Shanghai', () => spoofedWindow('America/Los_Angeles', 420));
  const winter = new SpoofedDate(Date.UTC(2026, 10, 8, 20));
  const summer = new SpoofedDate(Date.UTC(2026, 6, 15, 20));

  assert.equal(winter.getHours(), 12);
  assert.equal(winter.getTimezoneOffset(), 480);
  assert.equal(winter.toString(), 'Sun Nov 08 2026 12:00:00 GMT-0800 (Pacific Standard Time)');
  assert.equal(winter.toDateString(), 'Sun Nov 08 2026');
  assert.equal(summer.getHours(), 13);
  assert.equal(summer.getTimezoneOffset(), 420);
  assert.equal(summer.toTimeString(), '13:00:00 GMT-0700 (Pacific Daylight Time)');
});

test('an invalid zone name falls back to the configured fixed offset', () => {
  const { Date: SpoofedDate } = inTimeZone('Asia/Shanghai', () => spoofedWindow('Invalid/Zone', 420));
  const date = new SpoofedDate(Date.UTC(2026, 10, 8, 20));

  assert.equal(date.getTimezoneOffset(), 420);
  assert.equal(date.getHours(), 13);
  assert.equal(date.getDate(), 8);
});

test('hooked Date methods keep native names, lengths and receiver checks', () => {
  const { Date: SpoofedDate } = spoofedWindow('America/Los_Angeles');
  const names = [
    'getFullYear', 'getYear', 'getMonth', 'getDate', 'getDay', 'getHours', 'getMinutes', 'getSeconds',
    'getMilliseconds', 'getTimezoneOffset', 'toString', 'toDateString', 'toTimeString'
  ];

  for (const name of names) {
    const method = SpoofedDate.prototype[name];
    assert.equal(method.name, name);
    assert.equal(method.length, Date.prototype[name].length, `${name}.length`);
    assert.equal('prototype' in method, false, `${name} must not have .prototype`);
    assert.throws(() => method.call({}), { name: 'TypeError', message: 'this is not a Date object.' });
  }
  assert.equal(new SpoofedDate(NaN).toString(), 'Invalid Date');
  assert.ok(Number.isNaN(new SpoofedDate(NaN).getTimezoneOffset()));
});
