import type { TimezoneConfig } from '../shared/types';
import { localDateBody } from './date-parser';
import { getOriginals, makeNativeFunction, markAsSpoofed, isSpoofedFunction } from './utils';

const MS_PER_MINUTE = 60000;
const MS_PER_DAY = 86400000;
const MAX_TIME = 8.64e15;
// 400 个公历年恰为 146097 天（整周），平移后月、日、星期都不变
const CYCLE_MS = 146097 * MS_PER_DAY;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const pad = (value: number, length = 2) => String(value).padStart(length, '0');

// 用原始 Intl.DateTimeFormat 预先绑定 formatToParts，不受页面之后改写的影响；时区无效时返回 null
function createPartsFormatter(
  DateTimeFormat: any,
  options: Intl.DateTimeFormatOptions,
  requireYear = false
): ((time: number) => Intl.DateTimeFormatPart[]) | null {
  if (typeof DateTimeFormat !== 'function') return null;
  try {
    const instance = new DateTimeFormat('en-US', options);
    if (typeof instance?.formatToParts !== 'function') return null;
    const formatToParts = DateTimeFormat.prototype.formatToParts.bind(instance);
    const probe = formatToParts(0);
    if (!Array.isArray(probe)) return null;
    if (requireYear && !probe.some((p: any) => p.type === 'year')) return null;
    return formatToParts;
  } catch {
    return null;
  }
}

/**
 * 目标时区在某一时刻相对 UTC 的偏移（毫秒，东正西负），按 IANA 规则计算，含夏令时。
 * 时区名无效时退回配置中的固定偏移。
 */
function createZoneOffset(
  DateTimeFormat: any,
  dateUTC: (...args: number[]) => number,
  timeZone: string,
  fallbackMinutes: number
): (time: number) => number {
  const formatToParts = createPartsFormatter(DateTimeFormat, {
    timeZone,
    hourCycle: 'h23',
    era: 'short',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric'
  }, true);
  if (!formatToParts || typeof dateUTC !== 'function') {
    const fixed = -fallbackMinutes * MS_PER_MINUTE;
    return () => fixed;
  }

  const compute = (time: number): number => {
    const clamped = Math.min(MAX_TIME, Math.max(-MAX_TIME, time));
    const fields: Record<string, number> = {};
    let beforeChrist = false;
    for (const part of formatToParts(clamped)) {
      if (part.type === 'era') beforeChrist = part.value === 'BC';
      else if (part.type !== 'literal') fields[part.type] = Number(part.value);
    }
    const year = beforeChrist ? 1 - fields.year : fields.year;
    // Date.UTC 把 0–99 年当作 19xx，且结果超出 TimeClip 范围时为 NaN：先平移 400 年再减回
    const cycles = year <= 99 ? 1 : year > 200000 ? -1 : 0;
    const wall = dateUTC(year + cycles * 400, fields.month - 1, fields.day, fields.hour, fields.minute, fields.second)
      - cycles * CYCLE_MS;
    // formatToParts 只精确到秒
    return wall - (clamped - (((clamped % 1000) + 1000) % 1000));
  };

  // 缓存每个 UTC 日零点的偏移；当天首尾偏移相同（当天没有时区切换）时整天复用
  const dayStartOffsets = new Map<number, number>();
  const offsetAtDayStart = (day: number): number => {
    let offset = dayStartOffsets.get(day);
    if (offset === undefined) {
      if (dayStartOffsets.size >= 4096) dayStartOffsets.clear();
      offset = compute(day * MS_PER_DAY);
      dayStartOffsets.set(day, offset);
    }
    return offset;
  };
  // 有切换的日子二分查找切换时刻（新偏移生效的第一毫秒）并缓存
  const transitions = new Map<number, number>();
  const transitionOn = (day: number): number => {
    let at = transitions.get(day);
    if (at === undefined) {
      const before = offsetAtDayStart(day);
      let low = day * MS_PER_DAY;
      at = low + MS_PER_DAY;
      while (at - low > 1) {
        const middle = Math.floor((low + at) / 2);
        if (compute(middle) === before) low = middle;
        else at = middle;
      }
      if (transitions.size >= 4096) transitions.clear();
      transitions.set(day, at);
    }
    return at;
  };
  return (time: number): number => {
    const day = Math.floor(time / MS_PER_DAY);
    const offset = offsetAtDayStart(day);
    const next = offsetAtDayStart(day + 1);
    return offset === next || time < transitionOn(day) ? offset : next;
  };
}

export function installTimezoneSpoof(
  config: TimezoneConfig,
  targetWindow: any = typeof window !== 'undefined' ? window : globalThis,
  targetLocale?: string
): void {
  if (!config.enabled) return;

  const originals = getOriginals();
  const isMainWindow = typeof window !== 'undefined' && targetWindow === window;
  const targetTimezone = config.timezone;
  const NativeDate = targetWindow.Date;
  const targetDateProto = NativeDate?.prototype;

  if (!targetDateProto) return;

  // 钩子只通过安装时保存的原生方法读写时间值
  const {
    getTime, setTime, getUTCFullYear, getUTCMonth, getUTCDate, getUTCDay,
    getUTCHours, getUTCMinutes, getUTCSeconds, getUTCMilliseconds
  } = targetDateProto;
  const { UTC: dateUTC, now: dateNow, parse: nativeParse } = NativeDate;
  const OriginalDateTimeFormat = targetWindow.Intl?.DateTimeFormat;
  const offsetAt = createZoneOffset(OriginalDateTimeFormat, dateUTC, targetTimezone, config.offsetMinutes);
  const timeZoneNameParts = createPartsFormatter(OriginalDateTimeFormat, { timeZone: targetTimezone, timeZoneName: 'long' });

  // 只替换环境中已有的方法，不凭空增加属性；this 不是 Date 时交给原生方法，抛出完全相同的错误
  const hook = (
    name: string,
    impl: (date: any, time: number, args: any[]) => any,
    original: Function = targetDateProto[name]
  ) => {
    if (typeof original !== 'function') return;
    const methodHolder = {
      [name](this: any, ...args: any[]) {
        let time: number;
        try {
          time = getTime.call(this);
        } catch {
          return original.apply(this, args);
        }
        return impl(this, time, args);
      }
    };
    targetDateProto[name] = makeNativeFunction(methodHolder[name], original, name);
  };

  // 目标时区的本地时间可能略超出 TimeClip 范围：平移 400 年（月、日、星期不变）后再交给原生 UTC 方法
  const localCycles = (local: number) => local > MAX_TIME ? -1 : local < -MAX_TIME ? 1 : 0;

  // 同 ECMAScript TimeClip
  const timeClip = (time: number) => Math.abs(time) <= MAX_TIME ? time + 0 : NaN;

  // 把本地时间写入 scratch 供 getUTC* 读取，返回年份修正值
  const scratch = new NativeDate(0);
  const loadLocal = (time: number): number => {
    const local = time + offsetAt(time);
    const cycles = localCycles(local);
    setTime.call(scratch, local + cycles * CYCLE_MS);
    return -cycles * 400;
  };

  // 本地时间 → UTC，同 ECMAScript UTC()：重叠时取较早的时刻，被跳过的时段按切换前的偏移顺延
  const toUtc = (local: number): number => {
    if (isNaN(local)) return NaN;
    const before = offsetAt(local - MS_PER_DAY);
    const after = offsetAt(local + MS_PER_DAY);
    if (before === after) return local - before;
    const viaBefore = local - before;
    const viaAfter = local - after;
    const beforeValid = offsetAt(viaBefore) === before;
    const afterValid = offsetAt(viaAfter) === after;
    if (beforeValid && afterValid) return Math.min(viaBefore, viaAfter);
    return afterValid ? viaAfter : viaBefore;
  };

  const timeZoneName = (time: number): string => {
    for (const part of timeZoneNameParts ? timeZoneNameParts(time) : []) {
      if (part.type === 'timeZoneName') return part.value;
    }
    return targetTimezone;
  };

  // 以下两个函数读取 loadLocal 写入 scratch 的本地时间，格式与 V8 一致
  const datePart = (yearFix: number): string => {
    const year = getUTCFullYear.call(scratch) + yearFix;
    const yearText = year < 0 ? `-${pad(-year, 4)}` : pad(year, 4);
    return `${DAYS[getUTCDay.call(scratch)]} ${MONTHS[getUTCMonth.call(scratch)]} ${pad(getUTCDate.call(scratch))} ${yearText}`;
  };
  const timePart = (time: number): string => {
    const offsetMinutes = Math.trunc(offsetAt(time) / MS_PER_MINUTE);
    const sign = offsetMinutes < 0 ? '-' : '+';
    const absMinutes = Math.abs(offsetMinutes);
    const clock = `${pad(getUTCHours.call(scratch))}:${pad(getUTCMinutes.call(scratch))}:${pad(getUTCSeconds.call(scratch))}`;
    return `${clock} GMT${sign}${pad(Math.floor(absMinutes / 60))}${pad(absMinutes % 60)} (${timeZoneName(time)})`;
  };

  // 1. Spoof Date.prototype.getTimezoneOffset (V8 返回向零取整的分钟数)
  hook(
    'getTimezoneOffset',
    (_, time) => isNaN(time) ? NaN : Math.trunc(-offsetAt(time) / MS_PER_MINUTE) || 0,
    (isMainWindow && originals.dateGetTimezoneOffset) || targetDateProto.getTimezoneOffset
  );

  // 2. Spoof Intl.DateTimeFormat
  if (targetWindow.Intl && typeof OriginalDateTimeFormat === 'function') {
    const DateTimeFormatWrapper = function DateTimeFormat(...args: any[]) {
      let locales = args[0];
      let options = args[1];

      if (locales === undefined && targetLocale) {
        locales = targetLocale;
      }

      if (!options || typeof options !== 'object') {
        options = { timeZone: targetTimezone };
      } else if (!options.timeZone) {
        options = { ...options, timeZone: targetTimezone };
      }

      if (new.target) {
        return Reflect.construct(OriginalDateTimeFormat, [locales, options], new.target);
      }
      return new OriginalDateTimeFormat(locales, options);
    };

    DateTimeFormatWrapper.prototype = OriginalDateTimeFormat.prototype;
    DateTimeFormatWrapper.supportedLocalesOf = OriginalDateTimeFormat.supportedLocalesOf;
    Object.setPrototypeOf(DateTimeFormatWrapper, OriginalDateTimeFormat);

    targetWindow.Intl.DateTimeFormat = makeNativeFunction(
      DateTimeFormatWrapper,
      OriginalDateTimeFormat,
      'DateTimeFormat'
    );
  }

  // 3. Spoof Date.prototype.toString / toDateString / toTimeString
  const dateToString = (time: number) => isNaN(time) ? 'Invalid Date' : `${datePart(loadLocal(time))} ${timePart(time)}`;
  hook('toString', (_, time) => dateToString(time), (isMainWindow && originals.dateToString) || targetDateProto.toString);
  hook('toDateString', (_, time) => isNaN(time) ? 'Invalid Date' : datePart(loadLocal(time)));
  hook('toTimeString', (_, time) => {
    if (isNaN(time)) return 'Invalid Date';
    loadLocal(time);
    return timePart(time);
  }, (isMainWindow && originals.dateToTimeString) || targetDateProto.toTimeString);

  // 4. Spoof Locale Date/Time methods
  const originalToLocaleString = (isMainWindow && originals.dateToLocaleString) || targetDateProto.toLocaleString;
  if (typeof originalToLocaleString === 'function') {
    targetDateProto.toLocaleString = makeNativeFunction({
      toLocaleString(this: any, locales?: any, options?: any) {
        const effectiveLocales = locales !== undefined ? locales : targetLocale;
        if (!options || !options.timeZone) {
          options = { ...(options || {}), timeZone: targetTimezone };
        }
        return originalToLocaleString.call(this, effectiveLocales, options);
      }
    }.toLocaleString, originalToLocaleString, 'toLocaleString');
  }

  const originalToLocaleDateString = (isMainWindow && originals.dateToLocaleDateString) || targetDateProto.toLocaleDateString;
  if (typeof originalToLocaleDateString === 'function') {
    targetDateProto.toLocaleDateString = makeNativeFunction({
      toLocaleDateString(this: any, locales?: any, options?: any) {
        const effectiveLocales = locales !== undefined ? locales : targetLocale;
        if (!options || !options.timeZone) {
          options = { ...(options || {}), timeZone: targetTimezone };
        }
        return originalToLocaleDateString.call(this, effectiveLocales, options);
      }
    }.toLocaleDateString, originalToLocaleDateString, 'toLocaleDateString');
  }

  const originalToLocaleTimeString = (isMainWindow && originals.dateToLocaleTimeString) || targetDateProto.toLocaleTimeString;
  if (typeof originalToLocaleTimeString === 'function') {
    targetDateProto.toLocaleTimeString = makeNativeFunction({
      toLocaleTimeString(this: any, locales?: any, options?: any) {
        const effectiveLocales = locales !== undefined ? locales : targetLocale;
        if (!options || !options.timeZone) {
          options = { ...(options || {}), timeZone: targetTimezone };
        }
        return originalToLocaleTimeString.call(this, effectiveLocales, options);
      }
    }.toLocaleTimeString, originalToLocaleTimeString, 'toLocaleTimeString');
  }

  // 5. Spoof local-time getters
  const localGetters: Record<string, (yearFix: number) => number> = {
    getFullYear: yearFix => getUTCFullYear.call(scratch) + yearFix,
    getYear: yearFix => getUTCFullYear.call(scratch) + yearFix - 1900,
    getMonth: () => getUTCMonth.call(scratch),
    getDate: () => getUTCDate.call(scratch),
    getDay: () => getUTCDay.call(scratch),
    getHours: () => getUTCHours.call(scratch),
    getMinutes: () => getUTCMinutes.call(scratch),
    getSeconds: () => getUTCSeconds.call(scratch),
    getMilliseconds: () => getUTCMilliseconds.call(scratch)
  };
  for (const name of Object.keys(localGetters)) {
    const read = localGetters[name];
    hook(name, (_, time) => isNaN(time) ? NaN : read(loadLocal(time)));
  }

  // 6. Spoof local-time setters：在本地时间上执行对应的原生 UTC setter，再换算回 UTC。
  // 与 V8 原生顺序一致：校验 receiver 后先转换第 1 个参数再读取当前时间值，保留 valueOf() 对自身日期的修改
  const localSetters: Record<string, Function> = {
    setFullYear: targetDateProto.setUTCFullYear,
    setMonth: targetDateProto.setUTCMonth,
    setDate: targetDateProto.setUTCDate,
    setHours: targetDateProto.setUTCHours,
    setMinutes: targetDateProto.setUTCMinutes,
    setSeconds: targetDateProto.setUTCSeconds,
    setMilliseconds: targetDateProto.setUTCMilliseconds
  };
  for (const name of Object.keys(localSetters)) {
    const utcSetter = localSetters[name];
    if (typeof utcSetter !== 'function') continue;
    hook(name, (date, _time, args) => {
      const coerced = args.slice(0, utcSetter.length);
      if (coerced.length > 0) {
        coerced[0] = +coerced[0];
      }
      const currentTime = getTime.call(date);
      const local = isNaN(currentTime) ? NaN : currentTime + offsetAt(currentTime);
      const cycles = localCycles(local);
      const updated = utcSetter.apply(new NativeDate(local + cycles * CYCLE_MS), coerced);
      // setFullYear 直接给定年份，不需要移回
      return setTime.call(date, toUtc(name === 'setFullYear' ? updated : updated - cycles * CYCLE_MS));
    });
  }

  // Annex B setYear：0–99 视为 1900–1999 年，无效日期从 +0 开始；先转换参数再读当前时间值
  const setUTCFullYear = targetDateProto.setUTCFullYear;
  hook('setYear', (date, _time, args) => {
    const year = +args[0];
    const currentTime = getTime.call(date);
    if (isNaN(year)) return setTime.call(date, NaN);
    const integer = Math.trunc(year);
    const local = isNaN(currentTime) ? 0 : currentTime + offsetAt(currentTime);
    const base = new NativeDate(local + localCycles(local) * CYCLE_MS);
    return setTime.call(date, toUtc(setUTCFullYear.call(base, integer >= 0 && integer <= 99 ? 1900 + integer : integer)));
  });

  // new Date(y, m, ...)：参数按原生顺序各转换一次后按本地时间合成；
  // 本地时间略超出 TimeClip 范围时（换算成 UTC 后可能仍有效）平移 400 年再算
  const localFromFields = (args: any[]): number => {
    const fields = args.slice(0, 7).map(arg => +arg);
    const local = dateUTC(...fields);
    const cycles = fields[0] > 200000 ? -1 : fields[0] < -200000 ? 1 : 0;
    if (!isNaN(local) || !cycles) return local;
    fields[0] += cycles * 400;
    return dateUTC(...fields) - cycles * CYCLE_MS;
  };

  // Date.parse：自带时区的字符串保持原生结果。其余是本地时间，原生解析器按真实时区理解，
  // 改为追加时区取出墙上时间，再按目标时区换算，结果与真实时区无关
  const parseDateString = (value: any): number => {
    const text = `${value}`;
    const time = nativeParse(text);
    const body = localDateBody(text);
    if (body === null) return time;
    // 旧式格式追加 " GMT±hhmm"，ISO 日期时间追加 "±hh:mm"；
    // 接近可表示范围两端时，墙上时间按 UTC 解析会越界，借 ±14 小时的偏移取回
    for (const hours of [0, 14, -14]) {
      const zone = `${hours < 0 ? '-' : '+'}${pad(Math.abs(hours))}`;
      for (const suffix of [` GMT${zone}00`, `${zone}:00`]) {
        const wall = nativeParse(body + suffix) + hours * 60 * MS_PER_MINUTE;
        if (isNaN(wall)) continue;
        // 后缀里的数字可能让非法字符串变得可解析：原生无效时，只有接近范围两端
        // （是否越界取决于时区）的本地时间才继续换算
        if (isNaN(time) && Math.abs(wall) < MAX_TIME - MS_PER_DAY) return NaN;
        return timeClip(toUtc(wall));
      }
    }
    // 取不出墙上时间时不退回原生结果，它按真实时区解析
    return NaN;
  };

  const isPrimitive = (value: any) => value === null || (typeof value !== 'object' && typeof value !== 'function');
  const isDate = (value: any) => {
    try {
      getTime.call(value);
      return true;
    } catch {
      return false;
    }
  };
  // new Date(value) 对对象做 ToPrimitive：先 @@toPrimitive，否则依次 valueOf、toString。
  // 不可调用的 @@toPrimitive 原样交给原生构造器，由它抛出同样的错误
  const toPrimitive = (value: any): any => {
    const exotic = value[Symbol.toPrimitive];
    if (exotic !== undefined && exotic !== null) {
      if (typeof exotic !== 'function') return value;
      const result = exotic.call(value, 'default');
      if (isPrimitive(result)) return result;
    } else {
      for (const key of ['valueOf', 'toString']) {
        const method = value[key];
        if (typeof method !== 'function') continue;
        const result = method.call(value);
        if (isPrimitive(result)) return result;
      }
    }
    throw new (targetWindow.TypeError || TypeError)('Cannot convert object to primitive value');
  };

  // 7. Spoof the Date constructor and Date.parse
  // 直接代理原生 Date，只拦截调用与构造：静态属性、属性描述符与原型链都保持原生
  if (typeof NativeDate === 'function' && typeof dateUTC === 'function' && !isSpoofedFunction(NativeDate)) {
    const SpoofedDate = new Proxy(NativeDate, {
      // 作为函数调用时忽略参数，返回当前时间的字符串
      apply: () => dateToString(dateNow()),
      construct(target, args, newTarget) {
        if (args.length >= 2) return Reflect.construct(target, [toUtc(localFromFields(args))], newTarget);
        if (args.length === 0) return Reflect.construct(target, args, newTarget);
        let value = args[0];
        if (!isPrimitive(value) && !isDate(value)) value = toPrimitive(value);
        return Reflect.construct(target, [typeof value === 'string' ? parseDateString(value) : value], newTarget);
      }
    });
    markAsSpoofed(SpoofedDate);
    try {
      targetDateProto.constructor = SpoofedDate;
    } catch {}
    if (typeof nativeParse === 'function') {
      NativeDate.parse = makeNativeFunction({
        parse(string: any) {
          return parseDateString(string);
        }
      }.parse, nativeParse, 'parse');
    }
    targetWindow.Date = SpoofedDate;
  }
}
