import type { TimezoneConfig } from '../shared/types';
import { getOriginals, makeNativeFunction } from './utils';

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
  options: Intl.DateTimeFormatOptions
): ((time: number) => Intl.DateTimeFormatPart[]) | null {
  try {
    const formatToParts = DateTimeFormat.prototype.formatToParts.bind(new DateTimeFormat('en-US', options));
    formatToParts(0);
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
  });
  if (!formatToParts) {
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
  return (time: number): number => {
    const day = Math.floor(time / MS_PER_DAY);
    const offset = offsetAtDayStart(day);
    return offset === offsetAtDayStart(day + 1) ? offset : compute(time);
  };
}

export function installTimezoneSpoof(config: TimezoneConfig, targetWindow: any = window, targetLocale?: string): void {
  if (!config.enabled) return;

  const originals = getOriginals();
  const targetTimezone = config.timezone;
  const NativeDate = targetWindow.Date;
  const targetDateProto = NativeDate?.prototype;

  if (!targetDateProto) return;

  // 钩子只通过安装时保存的原生方法读写时间值
  const {
    getTime, setTime, getUTCFullYear, getUTCMonth, getUTCDate, getUTCDay,
    getUTCHours, getUTCMinutes, getUTCSeconds, getUTCMilliseconds
  } = targetDateProto;
  const OriginalDateTimeFormat = targetWindow.Intl?.DateTimeFormat;
  const offsetAt = createZoneOffset(OriginalDateTimeFormat, NativeDate.UTC, targetTimezone, config.offsetMinutes);
  const timeZoneNameParts = createPartsFormatter(OriginalDateTimeFormat, { timeZone: targetTimezone, timeZoneName: 'long' });

  // 只替换环境中已有的方法，不凭空增加属性；this 不是 Date 时交给原生方法，抛出完全相同的错误
  const hook = (
    name: string,
    impl: (date: any, time: number, args: any[]) => any,
    original: Function = targetDateProto[name]
  ) => {
    if (typeof original !== 'function') return;
    targetDateProto[name] = makeNativeFunction(function (this: any, ...args: any[]) {
      let time: number;
      try {
        time = getTime.call(this);
      } catch {
        return original.apply(this, args);
      }
      return impl(this, time, args);
    }, original, name);
  };

  // 目标时区的本地时间可能略超出 TimeClip 范围：平移 400 年（月、日、星期不变）后再交给原生 UTC 方法
  const localCycles = (local: number) => local > MAX_TIME ? -1 : local < -MAX_TIME ? 1 : 0;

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
  hook('getTimezoneOffset', (_, time) => isNaN(time) ? NaN : Math.trunc(-offsetAt(time) / MS_PER_MINUTE) || 0,
    originals.dateGetTimezoneOffset || targetDateProto.getTimezoneOffset);

  // 2. Spoof Intl.DateTimeFormat
  if (OriginalDateTimeFormat) {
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
  hook('toString', (_, time) => isNaN(time) ? 'Invalid Date' : `${datePart(loadLocal(time))} ${timePart(time)}`,
    originals.dateToString || targetDateProto.toString);
  hook('toDateString', (_, time) => isNaN(time) ? 'Invalid Date' : datePart(loadLocal(time)));
  hook('toTimeString', (_, time) => {
    if (isNaN(time)) return 'Invalid Date';
    loadLocal(time);
    return timePart(time);
  }, originals.dateToTimeString || targetDateProto.toTimeString);

  // 4. Spoof Locale Date/Time methods
  const originalToLocaleString = originals.dateToLocaleString || targetDateProto.toLocaleString;
  targetDateProto.toLocaleString = makeNativeFunction(function toLocaleString(this: any, locales?: any, options?: any) {
    const effectiveLocales = locales !== undefined ? locales : targetLocale;
    if (!options || !options.timeZone) {
      options = { ...(options || {}), timeZone: targetTimezone };
    }
    return originalToLocaleString.call(this, effectiveLocales, options);
  }, originalToLocaleString, 'toLocaleString');

  const originalToLocaleDateString = originals.dateToLocaleDateString || targetDateProto.toLocaleDateString;
  targetDateProto.toLocaleDateString = makeNativeFunction(function toLocaleDateString(this: any, locales?: any, options?: any) {
    const effectiveLocales = locales !== undefined ? locales : targetLocale;
    if (!options || !options.timeZone) {
      options = { ...(options || {}), timeZone: targetTimezone };
    }
    return originalToLocaleDateString.call(this, effectiveLocales, options);
  }, originalToLocaleDateString, 'toLocaleDateString');

  const originalToLocaleTimeString = originals.dateToLocaleTimeString || targetDateProto.toLocaleTimeString;
  targetDateProto.toLocaleTimeString = makeNativeFunction(function toLocaleTimeString(this: any, locales?: any, options?: any) {
    const effectiveLocales = locales !== undefined ? locales : targetLocale;
    if (!options || !options.timeZone) {
      options = { ...(options || {}), timeZone: targetTimezone };
    }
    return originalToLocaleTimeString.call(this, effectiveLocales, options);
  }, originalToLocaleTimeString, 'toLocaleTimeString');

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
  // 参数转换、进位与无效日期都由原生 setter 处理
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
    hook(name, (date, time, args) => {
      const local = isNaN(time) ? NaN : time + offsetAt(time);
      const cycles = localCycles(local);
      const updated = utcSetter.apply(new NativeDate(local + cycles * CYCLE_MS), args);
      // setFullYear 直接给定年份，不需要移回
      return setTime.call(date, toUtc(name === 'setFullYear' ? updated : updated - cycles * CYCLE_MS));
    });
  }

  // Annex B setYear：0–99 视为 1900–1999 年，无效日期从 +0 开始
  const setUTCFullYear = targetDateProto.setUTCFullYear;
  hook('setYear', (date, time, args) => {
    const year = +args[0];
    if (isNaN(year)) return setTime.call(date, NaN);
    const integer = Math.trunc(year);
    const local = isNaN(time) ? 0 : time + offsetAt(time);
    const base = new NativeDate(local + localCycles(local) * CYCLE_MS);
    return setTime.call(date, toUtc(setUTCFullYear.call(base, integer >= 0 && integer <= 99 ? 1900 + integer : integer)));
  });
}
