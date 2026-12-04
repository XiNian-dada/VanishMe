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
  load(resolve(root, 'src/injected/anti-detection.ts')).installAntiDetection();
  const win = vm.runInContext('({ Date, Intl: { DateTimeFormat: Intl.DateTimeFormat }, TypeError, Object, Function })', context);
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

test('setter mutations made during argument coercion match native Date ordering', () => {
  const probe = D => {
    const out = [];
    const singleArgCases = [
      ['setFullYear', 2025],
      ['setMonth', 3],
      ['setDate', 1],
      ['setHours', 5],
      ['setMinutes', 10],
      ['setSeconds', 15],
      ['setMilliseconds', 20],
      ['setYear', 2025]
    ];

    // arg0.valueOf() 修改当前 Date（包含跨夏令时、NaN -> 有效、有效 -> NaN）
    for (const [initial, mutated] of [
      [Date.UTC(2026, 0, 15, 12, 34, 56, 789), Date.UTC(2026, 6, 15, 12, 34, 56, 789)],
      [NaN, Date.UTC(2026, 6, 15, 12, 34, 56, 789)],
      [Date.UTC(2026, 0, 15, 12, 34, 56, 789), NaN]
    ]) {
      for (const [method, val] of singleArgCases) {
        const d = new D(initial);
        const ret = d[method]({
          valueOf() {
            d.setTime(mutated);
            return val;
          }
        });
        out.push([method, initial, mutated, ret, d.getTime()]);
      }
    }

    // 后续参数 (arg1) 修改当前 Date 时，基准仍取 arg0 之后的值；但若抛错则保留修改
    for (const [method, arg0, arg1] of [
      ['setFullYear', 2025, 3],
      ['setMonth', 3, 10],
      ['setHours', 5, 30],
      ['setMinutes', 10, 45],
      ['setSeconds', 15, 50]
    ]) {
      const d = new D(Date.UTC(2026, 0, 15, 12, 34, 56, 789));
      const ret = d[method](arg0, {
        valueOf() {
          d.setTime(Date.UTC(2026, 6, 15, 12, 34, 56, 789));
          return arg1;
        }
      });
      out.push(['arg1-mutate', method, ret, d.getTime()]);

      const dErr = new D(Date.UTC(2026, 0, 15, 12, 34, 56, 789));
      let threw = false;
      try {
        dErr[method](arg0, {
          valueOf() {
            dErr.setTime(Date.UTC(2026, 6, 15, 12, 34, 56, 789));
            throw new Error('boom');
          }
        });
      } catch {
        threw = true;
      }
      out.push(['arg1-throw', method, threw, dErr.getTime()]);
    }
    return out;
  };

  for (const zone of ['UTC', 'America/Los_Angeles', 'Asia/Tokyo']) {
    assertMatchesNative(zone, probe);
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
  const crossToString = vm.runInNewContext('Function.prototype.toString');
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
    assert.equal(/\{\s*\[native code\]\s*\}\s*$/.test(crossToString.call(method)), true, `${name} cross-realm toString`);
    // 接收者在同一 realm 中创建，错误信息才与原生一致
    assert.throws(() => method.call(new win.Object()), { name: 'TypeError', message: nativeMessage });
  }
  assert.equal(new SpoofedDate(NaN).toString(), 'Invalid Date');
  assert.ok(Number.isNaN(new SpoofedDate(NaN).getTimezoneOffset()));
});

const CONSTRUCTOR_CASES = [
  [2026, 10, 8], [2026, 10, 8, 12, 30, 15, 500], [2026, 2, 8, 2, 30], [2026, 10, 1, 1, 30], [2026, 9, 4, 2, 15],
  [2026, 3, 5, 1, 45], [2026, 2, 29, 2, 30], [2026, 9, 25, 2, 30], [2011, 11, 30, 12], [1883, 10, 18, 12], [1900, 0, 1],
  [99, 0], [0, 0, 1], [-1, 11, 31], [2026, 13, 40], [2026, 0, 1, -1], [2026, 0, 1, 0, 0, 0, 0, 'ignored'],
  [275760, 8, 13], [275760, 8, 12, 23], [-271821, 3, 20], [-271821, 3, 19, 20], [NaN, 0], [2026, NaN], [2026, '11', '8']
];

const STRING_CASES = [
  // ISO：不带偏移的日期时间按本地时间，纯日期按 UTC
  '2026-11-08T10:00:00', '2026-11-08T10:00', '2026-11-08T10:00:00.123', '2026-11-08t10:00', '+002026-11-08T10:00:00',
  '2026-11-08T24:00:00', '2026-03-08T02:30:00', '2026-11-01T01:30:00', '2026-11-08', '2026-11', '2026',
  '2026-11-08T10:00:00Z', '2026-11-08T10:00:00+08:00', '2026-11-08T10:00:00.000+0800',
  // 旧式格式，不带时区
  '2026-11-08 10:00:00', '2026/11/08', '2026/11/08 10:00', '11/08/2026', '11/8/2026, 12:00:00 PM', 'Nov 8, 2026',
  'Nov 8 2026 10:00:00', 'Sunday, November 8, 2026 10:00 AM', '8 November 2026', 'Mar 8 2026 02:30', 'Nov 1 2026 01:30',
  'Jan 1 1900', '2026 Nov 8', 'Nov 2026', '12/31/99', 'Nov 8 2026 10:00 (comment)', '(c) Nov 8 2026 10:00', 'GMT Nov 8 2026 10:00',
  // 自带时区
  '2026-11-08 10:00:00Z', '2026-11-08 10:00:00+08:00', '2026-11-08 10:00:00 -0500', 'Sun Nov 08 2026 10:00:00 GMT+0800 (China Standard Time)',
  'Sun, 08 Nov 2026 10:00:00 GMT', '8 November 2026 10:00 PST', 'Nov 8 2026 10:00 EDT', 'Nov 8 2026 10:00 UTC+3',
  'Nov 8 2026 10:00 +0300', 'Nov 8 2026 10:00 Z', 'Nov 8 2026 10:00 ut', 'Nov 8 2026 GMT', 'Jan 1 2020 00:00 GMT+0800',
  // V8 词法细节：日期里的连字符不是偏移、未闭合的注释、NUL 截断、行分隔符算单词字符、不换行空格算空白
  '10:00 8-Nov-2026', 'Nov 8 2026 10:00 (UTC', `Nov 8 2026 10:00${String.fromCharCode(0)} GMT+0800`,
  `Nov 8 2026${String.fromCharCode(0x2028)}10:00`, `Nov 8 2026${String.fromCharCode(0xa0)}10:00 PST`,
  ' 2026', '-000000-01-01', 'Nov 8 2026 10:00 am PST', '10:00:00.500 Nov 8 2026', 'Nov 8 2026 10:00 +03:30',
  'Nov 8 2026 10:00 -3', '2026-11-08 10:00:00.5 +01', 'Nov 8', '2026-1', '10:00(x)', 'Nov 8 2026 10:00.',
  // 可表示范围两端，本地时间是否越界取决于时区
  'Sep 13 275760', 'Sep 12 275760 23:00', '+275760-09-13T00:00:00', '+275760-09-12T23:00:00', 'Apr 20 -271821',
  '-271821-04-20T00:00:00', '-271821-04-19T12:00:00', '9/13/275760, 1:00:00 AM',
  // 无效
  'foo', '', '12:00', ' 2026-11-08T10:00:00 ', 'Nov 8 2026 10:00 +', 'Nov 8 2026 x 10:00', '2026-11-08T10'
];

const constructLocal = D => CONSTRUCTOR_CASES.map(args => new D(...args).getTime());
const parseStrings = D => STRING_CASES.flatMap(text => [D.parse(text), new D(text).getTime()]);
const roundTrip = D => INSTANTS.filter(Number.isFinite).map(time => {
  const date = new D(time);
  return [
    D.parse(date.toString()), D.parse(date.toUTCString()), new D(date.toDateString()).getTime(),
    D.parse(date.toLocaleString('en-US')), Math.abs(time) < 8e15 ? D.parse(date.toISOString()) : null
  ];
});
const convertObjects = D => [
  new D(new String('2026-11-08T10:00')), new D({ valueOf: () => 1794100000000 }),
  new D({ valueOf: () => ({}), toString: () => '2026/11/08 10:00' }), new D({ [Symbol.toPrimitive]: () => 'Nov 8 2026 10:00' }),
  new D([2026, 10, 8]), new D(new D(1794100000000)), new D(null), new D(undefined), new D(true), new D(1794100000000)
].map(date => date.getTime());

test('the Date constructor interprets local fields in the spoofed zone', () => {
  for (const zone of TARGET_ZONES) {
    assertMatchesNative(zone, constructLocal);
  }
});

test('Date.parse and new Date(string) treat local strings in the spoofed zone and keep explicit zones', () => {
  for (const zone of TARGET_ZONES) {
    assertMatchesNative(zone, parseStrings);
    assertMatchesNative(zone, roundTrip);
    assertMatchesNative(zone, convertObjects);
  }
});

test('local-time probes no longer reveal the real UTC+8 offset (issue #13)', () => {
  const { Date: SpoofedDate } = spoofedWindow('America/Los_Angeles');
  inTimeZone('Asia/Shanghai', () => {
    assert.equal(new SpoofedDate(2026, 10, 8).getTime(), Date.UTC(2026, 10, 8, 8));
    assert.equal(new SpoofedDate('2026-11-08T00:00:00').getTime(), Date.UTC(2026, 10, 8, 8));
    assert.equal(SpoofedDate.parse('2026/11/08'), Date.UTC(2026, 10, 8, 8));
    // 自带 +08:00 的字符串必须保持原样，否则会反向暴露真实时区
    assert.equal(SpoofedDate.parse('Jan 1 2020 00:00 GMT+0800'), Date.UTC(2019, 11, 31, 16));
    assert.equal(SpoofedDate.parse('2020-01-01T00:00:00+08:00'), Date.UTC(2019, 11, 31, 16));

    const text = SpoofedDate(2020, 0, 1);
    assert.equal(typeof text, 'string');
    assert.match(text, / GMT-0[78]00 \(Pacific (Standard|Daylight) Time\)$/);
    assert.ok(Math.abs(Date.parse(text) - Date.now()) < 2000);
  });
});

test('the Date constructor keeps its native surface', () => {
  const win = spoofedWindow('America/Los_Angeles');
  const SpoofedDate = win.Date;

  assert.equal(SpoofedDate.name, 'Date');
  assert.equal(SpoofedDate.length, 7);
  assert.deepEqual(Object.getOwnPropertyNames(SpoofedDate), Object.getOwnPropertyNames(Date));
  for (const name of Object.getOwnPropertyNames(Date)) {
    const { value, get, set, ...attributes } = Object.getOwnPropertyDescriptor(SpoofedDate, name);
    const { value: _, get: __, set: ___, ...nativeAttributes } = Object.getOwnPropertyDescriptor(Date, name);
    assert.deepEqual(attributes, nativeAttributes, `Date.${name} descriptor`);
  }
  const toSource = win.Function.prototype.toString;
  assert.equal(toSource.call(SpoofedDate), 'function Date() { [native code] }');
  assert.equal(toSource.call(SpoofedDate.parse), 'function parse() { [native code] }');
  assert.equal(SpoofedDate.prototype.constructor, SpoofedDate);
  assert.equal(Object.prototype.toString.call(new SpoofedDate()), '[object Date]');
  assert.ok(new SpoofedDate() instanceof SpoofedDate);
  assert.equal(SpoofedDate.parse.name, 'parse');
  assert.equal(SpoofedDate.parse.length, 1);
  assert.equal('prototype' in SpoofedDate.parse, false);
  assert.equal(SpoofedDate.UTC(2026, 10, 8), Date.UTC(2026, 10, 8));
  assert.ok(Math.abs(SpoofedDate.now() - Date.now()) < 1000);

  // 子类与 Reflect.construct 同样按目标时区解释本地时间
  class LocalDate extends SpoofedDate {}
  const sub = inTimeZone('Asia/Shanghai', () => new LocalDate(2026, 10, 8));
  assert.ok(sub instanceof LocalDate && sub instanceof SpoofedDate);
  assert.equal(sub.getTime(), Date.UTC(2026, 10, 8, 8));
  const reflected = inTimeZone('Asia/Shanghai', () => Reflect.construct(SpoofedDate, ['2026-11-08T00:00:00'], LocalDate));
  assert.ok(reflected instanceof LocalDate);
  assert.equal(reflected.getTime(), Date.UTC(2026, 10, 8, 8));

  for (const [make, message] of [
    [() => new SpoofedDate({ valueOf: () => ({}), toString: () => ({}) }), 'Cannot convert object to primitive value'],
    [() => new SpoofedDate({ [Symbol.toPrimitive]: () => ({}) }), 'Cannot convert object to primitive value'],
    [() => new SpoofedDate(Symbol('x')), 'Cannot convert a Symbol value to a number'],
    [() => new SpoofedDate(1n), 'Cannot convert a BigInt value to a number'],
    [() => new SpoofedDate(2026, 1n), 'Cannot convert a BigInt value to a number'],
    [() => SpoofedDate.parse(Symbol('x')), 'Cannot convert a Symbol value to a string']
  ]) {
    assert.throws(make, error => error instanceof win.TypeError && error.message === message, message);
  }
  assert.throws(() => new SpoofedDate({ [Symbol.toPrimitive]: 1 }), error => error instanceof win.TypeError);
});
