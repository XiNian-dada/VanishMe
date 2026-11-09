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

  // 只替换环境中已有的方法，不凭空增加属性
  const hook = (name: string, impl: Function, original: Function = targetDateProto[name]) => {
    if (typeof original !== 'function') return;
    targetDateProto[name] = makeNativeFunction(impl, original, name);
  };

  // 把目标时区的本地时间写入 scratch 供 getUTC* 读取；超出 TimeClip 范围时平移 400 年，返回年份修正值
  const scratch = new NativeDate(0);
  const loadLocal = (time: number): number => {
    const local = time + offsetAt(time);
    const cycles = local > MAX_TIME ? -1 : local < -MAX_TIME ? 1 : 0;
    setTime.call(scratch, local + cycles * CYCLE_MS);
    return -cycles * 400;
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

  // 1. Spoof Date.prototype.getTimezoneOffset
  hook('getTimezoneOffset', function getTimezoneOffset(this: any) {
    const time = getTime.call(this);
    // 与 V8 一致：向零取整的分钟数
    return isNaN(time) ? NaN : Math.trunc(-offsetAt(time) / MS_PER_MINUTE) || 0;
  }, originals.dateGetTimezoneOffset || targetDateProto.getTimezoneOffset);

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
  hook('toString', function toString(this: any) {
    const time = getTime.call(this);
    if (isNaN(time)) return 'Invalid Date';
    const yearFix = loadLocal(time);
    return `${datePart(yearFix)} ${timePart(time)}`;
  }, originals.dateToString || targetDateProto.toString);

  hook('toDateString', function toDateString(this: any) {
    const time = getTime.call(this);
    return isNaN(time) ? 'Invalid Date' : datePart(loadLocal(time));
  });

  hook('toTimeString', function toTimeString(this: any) {
    const time = getTime.call(this);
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
    hook(name, function (this: any) {
      const time = getTime.call(this);
      return isNaN(time) ? NaN : read(loadLocal(time));
    });
  }
}
