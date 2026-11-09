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
  const win = vm.runInContext('({ Date, Intl: { DateTimeFormat: Intl.DateTimeFormat }, TypeError, Object })', context);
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
  // 柏林、豪勋爵岛（半小时夏令时）的切换日，萨摩亚跳过的 2011-12-30
  Date.UTC(2026, 2, 29, 12), Date.UTC(2026, 9, 25, 12), Date.UTC(2026, 3, 4, 20), Date.UTC(2026, 9, 3, 20), Date.UTC(2011, 11, 31),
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

const SETTER_CASES = [
  ['setFullYear', 2020], ['setFullYear', 2020, 1, 29], ['setFullYear', 5], ['setFullYear', -1, 11, 31],
  ['setMonth', 1], ['setMonth', 13, 5], ['setMonth', 2, 8],
  ['setDate', 0], ['setDate', 31], ['setDate', 30],
  // 夏令时跳过与重叠的时段
  ['setHours', 2, 30], ['setHours', 1, 30], ['setHours', 2, 15], ['setHours', 0, 0, 0, 0], ['setHours', 25], ['setHours', -1],
  ['setMinutes', -1], ['setMinutes', 90, 61], ['setSeconds', 3600], ['setSeconds', 0, 1500],
  ['setMilliseconds', -1], ['setMilliseconds', 86400000],
  ['setYear', 99], ['setYear', 2000], ['setYear', -0.5], ['setYear', NaN],
  ['setHours', NaN], ['setDate']
];

const applySetters = D => INSTANTS.flatMap(time => SETTER_CASES.map(([name, ...args]) => {
  const date = new D(time);
  return [date[name](...args), date.getTime()];
}));

test('local setters follow the spoofed zone, including DST gaps and overlaps', () => {
  for (const zone of TARGET_ZONES) {
    assertMatchesNative(zone, applySetters);
  }
});

test('date arithmetic from issue #13 stays in the spoofed zone', () => {
  const { Date: SpoofedDate } = spoofedWindow('America/Los_Angeles');
  inTimeZone('Asia/Shanghai', () => {
    // 洛杉矶 2026-11-08 12:00，上海已是 11-09 04:00
    const now = new SpoofedDate(Date.UTC(2026, 10, 8, 20));

    const startOfDay = new SpoofedDate(now.getTime());
    assert.equal(startOfDay.setHours(0, 0, 0, 0), Date.UTC(2026, 10, 8, 8));
    assert.deepEqual([startOfDay.getDate(), startOfDay.getHours()], [8, 0]);

    const tomorrow = new SpoofedDate(now.getTime());
    tomorrow.setDate(tomorrow.getDate() + 1);
    assert.equal(tomorrow.getTime() - now.getTime(), 86400000);

    // 逐日遍历，跨越 11-01 夏令时结束，每天都停在本地零点
    const cursor = new SpoofedDate(Date.UTC(2026, 9, 25, 7));
    const days = [];
    while (cursor.getTime() < Date.UTC(2026, 10, 9, 8) && days.length < 100) {
      days.push(`${cursor.getMonth() + 1}-${cursor.getDate()} ${cursor.getHours()}:00`);
      cursor.setDate(cursor.getDate() + 1);
    }
    assert.equal(days.length, 15, days.join(', '));
    assert.ok(days.every(day => day.endsWith(' 0:00')), days.join(', '));
  });
});

test('setter arguments are converted once and in order, as natively', () => {
  const { Date: SpoofedDate } = spoofedWindow('America/Los_Angeles');
  const record = (log, value) => ({ valueOf() { log.push(value); return value; } });

  for (const time of [Date.UTC(2026, 10, 8, 20), NaN]) {
    const expected = [];
    const native = new Date(time);
    native.setHours(record(expected, 1), record(expected, 2), record(expected, 3), record(expected, 4));
    native.setYear(record(expected, 99));

    const actual = [];
    const spoofed = new SpoofedDate(time);
    spoofed.setHours(record(actual, 1), record(actual, 2), record(actual, 3), record(actual, 4));
    spoofed.setYear(record(actual, 99));

    assert.deepEqual(actual, expected);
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
  const win = spoofedWindow('America/Los_Angeles');
  const SpoofedDate = win.Date;
  const names = [
    'getFullYear', 'getYear', 'getMonth', 'getDate', 'getDay', 'getHours', 'getMinutes', 'getSeconds',
    'getMilliseconds', 'getTimezoneOffset', 'toString', 'toDateString', 'toTimeString',
    'setFullYear', 'setYear', 'setMonth', 'setDate', 'setHours', 'setMinutes', 'setSeconds', 'setMilliseconds'
  ];

  for (const name of names) {
    const method = SpoofedDate.prototype[name];
    const nativeMessage = (() => {
      try {
        Date.prototype[name].call({});
      } catch (error) {
        return error.message;
      }
    })();
    assert.equal(method.name, name);
    assert.equal(method.length, Date.prototype[name].length, `${name}.length`);
    assert.equal('prototype' in method, false, `${name} must not have .prototype`);
    // 接收者在同一 realm 中创建，错误信息才与原生一致
    assert.throws(() => method.call(new win.Object()), { name: 'TypeError', message: nativeMessage });
  }
  assert.equal(new SpoofedDate(NaN).toString(), 'Invalid Date');
  assert.ok(Number.isNaN(new SpoofedDate(NaN).getTimezoneOffset()));
});
