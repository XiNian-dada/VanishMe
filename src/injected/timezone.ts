import type { TimezoneConfig } from '../shared/types';
import { getOriginals, makeNativeFunction, markAsSpoofed, isSpoofedFunction } from './utils';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function isLocalDateTimeString(input: string): boolean {
  const s = input.trim();
  if (!s) return false;
  // ES spec treats date-only ISO strings (YYYY, YYYY-MM, YYYY-MM-DD) as UTC
  if (/^[+-]?\d{4,6}(?:-\d{2}){0,2}$/.test(s)) return false;
  if (/z$/i.test(s)) return false;
  if (/\b(?:GMT|UTC)\b/i.test(s)) return false;
  if (/(?:[T\s]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*|\s)[+-]\d{2}:?\d{2}\s*$/.test(s)) return false;
  if (/\([^)]+\)\s*$/.test(s)) return false;
  if (/\b(?:EST|EDT|CST|CDT|MST|MDT|PST|PDT|AKST|AKDT|HST|BST|CET|CEST|EET|EEST|JST|KST|IST|SGT|HKT|AEST|AEDT|NZST|NZDT)\s*$/i.test(s)) {
    return false;
  }
  return true;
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
  const fallbackOffset = config.offsetMinutes;

  const OriginalDate = targetWindow.Date;
  const OriginalDateTimeFormat = targetWindow.Intl?.DateTimeFormat;
  const targetDateProto = OriginalDate?.prototype;

  if (!targetDateProto) return;

  // Prepare cached original Intl formatters before wrapping Intl.DateTimeFormat or Date
  let partsFormatter: Intl.DateTimeFormat | null = null;
  let tzDisplayFormatter: Intl.DateTimeFormat | null = null;

  if (typeof OriginalDateTimeFormat === 'function') {
    try {
      const candidateParts = new OriginalDateTimeFormat('en-US', {
        timeZone: targetTimezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23'
      });
      if (typeof candidateParts?.formatToParts === 'function') {
        const probeParts = candidateParts.formatToParts(new OriginalDate(0));
        if (Array.isArray(probeParts) && probeParts.some((p: any) => p.type === 'year')) {
          partsFormatter = candidateParts;
        }
      }
    } catch {}

    try {
      const candidateDisplay = new OriginalDateTimeFormat('en-US', {
        timeZone: targetTimezone,
        timeZoneName: 'long'
      });
      if (typeof candidateDisplay?.formatToParts === 'function') {
        const probeDisplay = candidateDisplay.formatToParts(new OriginalDate(0));
        if (Array.isArray(probeDisplay)) {
          tzDisplayFormatter = candidateDisplay;
        }
      }
    } catch {}
  }

  function getOffsetMinutes(utcMs: number): number {
    if (!partsFormatter || !Number.isFinite(utcMs)) {
      return fallbackOffset;
    }
    try {
      const parts = partsFormatter.formatToParts(new OriginalDate(utcMs));
      let year = 0;
      let month = 0;
      let day = 0;
      let hour = 0;
      let minute = 0;
      let second = 0;
      for (const part of parts) {
        const val = Number(part.value);
        switch (part.type) {
          case 'year': year = val; break;
          case 'month': month = val; break;
          case 'day': day = val; break;
          case 'hour': hour = val === 24 ? 0 : val; break;
          case 'minute': minute = val; break;
          case 'second': second = val; break;
        }
      }
      const wallDate = new OriginalDate(0);
      wallDate.setUTCFullYear(year, month - 1, day);
      wallDate.setUTCHours(hour, minute, second, 0);
      const utcSecMs = Math.floor(utcMs / 1000) * 1000;
      const offset = Math.round((utcSecMs - wallDate.getTime()) / 60000);
      return offset === 0 ? 0 : offset;
    } catch {
      return fallbackOffset;
    }
  }

  function wallTimeToUtcMs(wallUtcMs: number): number {
    const off1 = getOffsetMinutes(wallUtcMs);
    let utcMs = wallUtcMs + off1 * 60000;
    const off2 = getOffsetMinutes(utcMs);
    if (off2 !== off1) {
      utcMs = wallUtcMs + off2 * 60000;
    }
    return utcMs;
  }

  function getTimezoneDisplayName(date: Date): string {
    if (tzDisplayFormatter) {
      try {
        const parts = tzDisplayFormatter.formatToParts(date);
        const tzPart = parts.find(p => p.type === 'timeZoneName');
        if (tzPart && tzPart.value) {
          return tzPart.value;
        }
      } catch {}
    }
    return targetTimezone;
  }

  function formatOffsetSuffix(offsetMinutes: number): string {
    const absMins = Math.abs(offsetMinutes);
    const offsetHours = Math.floor(absMins / 60);
    const offsetMins = absMins % 60;
    const offsetSign = offsetMinutes > 0 ? '-' : '+';
    return `GMT${offsetSign}${String(offsetHours).padStart(2, '0')}${String(offsetMins).padStart(2, '0')}`;
  }

  // 1. Spoof Date.prototype.getTimezoneOffset
  const originalGetTimezoneOffset = (isMainWindow && originals.dateGetTimezoneOffset) || targetDateProto.getTimezoneOffset;
  const spoofedGetTimezoneOffset = {
    getTimezoneOffset(this: any) {
      if (typeof originalGetTimezoneOffset === 'function') {
        originalGetTimezoneOffset.call(this);
      }
      const utcTime = this.getTime();
      if (Number.isNaN(utcTime)) return NaN;
      return getOffsetMinutes(utcTime);
    }
  }.getTimezoneOffset;

  targetDateProto.getTimezoneOffset = makeNativeFunction(
    spoofedGetTimezoneOffset,
    originalGetTimezoneOffset,
    'getTimezoneOffset'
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

  // 3. Spoof Date.prototype.toString / toTimeString / toDateString
  const originalToString = (isMainWindow && originals.dateToString) || targetDateProto.toString;
  const spoofedToString = {
    toString(this: any) {
      if (typeof originalToString === 'function') {
        originalToString.call(this);
      }
      const utcTime = this.getTime();
      if (Number.isNaN(utcTime)) {
        return 'Invalid Date';
      }

      const offset = getOffsetMinutes(utcTime);
      const localTime = new OriginalDate(utcTime - offset * 60000);

      const day = DAYS[localTime.getUTCDay()];
      const month = MONTHS[localTime.getUTCMonth()];
      const date = localTime.getUTCDate();
      const year = localTime.getUTCFullYear();
      const hours = String(localTime.getUTCHours()).padStart(2, '0');
      const minutes = String(localTime.getUTCMinutes()).padStart(2, '0');
      const seconds = String(localTime.getUTCSeconds()).padStart(2, '0');

      const offsetStr = formatOffsetSuffix(offset);
      const tzDisplayName = getTimezoneDisplayName(new OriginalDate(utcTime));

      return `${day} ${month} ${String(date).padStart(2, '0')} ${year} ${hours}:${minutes}:${seconds} ${offsetStr} (${tzDisplayName})`;
    }
  }.toString;
  targetDateProto.toString = makeNativeFunction(spoofedToString, originalToString, 'toString');

  const originalToTimeString = (isMainWindow && originals.dateToTimeString) || targetDateProto.toTimeString;
  const spoofedToTimeString = {
    toTimeString(this: any) {
      if (typeof originalToTimeString === 'function') {
        originalToTimeString.call(this);
      }
      const utcTime = this.getTime();
      if (Number.isNaN(utcTime)) {
        return 'Invalid Date';
      }

      const offset = getOffsetMinutes(utcTime);
      const localTime = new OriginalDate(utcTime - offset * 60000);
      const hours = String(localTime.getUTCHours()).padStart(2, '0');
      const minutes = String(localTime.getUTCMinutes()).padStart(2, '0');
      const seconds = String(localTime.getUTCSeconds()).padStart(2, '0');

      const offsetStr = formatOffsetSuffix(offset);
      const tzDisplayName = getTimezoneDisplayName(new OriginalDate(utcTime));

      return `${hours}:${minutes}:${seconds} ${offsetStr} (${tzDisplayName})`;
    }
  }.toTimeString;
  targetDateProto.toTimeString = makeNativeFunction(spoofedToTimeString, originalToTimeString, 'toTimeString');

  const originalToDateString = targetDateProto.toDateString;
  const spoofedToDateString = {
    toDateString(this: any) {
      if (typeof originalToDateString === 'function') {
        originalToDateString.call(this);
      }
      const utcTime = this.getTime();
      if (Number.isNaN(utcTime)) {
        return 'Invalid Date';
      }

      const offset = getOffsetMinutes(utcTime);
      const localTime = new OriginalDate(utcTime - offset * 60000);
      const day = DAYS[localTime.getUTCDay()];
      const month = MONTHS[localTime.getUTCMonth()];
      const date = localTime.getUTCDate();
      const year = localTime.getUTCFullYear();

      return `${day} ${month} ${String(date).padStart(2, '0')} ${year}`;
    }
  }.toDateString;
  targetDateProto.toDateString = makeNativeFunction(spoofedToDateString, originalToDateString, 'toDateString');

  // 4. Spoof Locale Date/Time methods
  const originalToLocaleString = (isMainWindow && originals.dateToLocaleString) || targetDateProto.toLocaleString;
  targetDateProto.toLocaleString = makeNativeFunction({
    toLocaleString(this: any, locales?: any, options?: any) {
      const effectiveLocales = locales !== undefined ? locales : targetLocale;
      if (!options || !options.timeZone) {
        options = { ...(options || {}), timeZone: targetTimezone };
      }
      return originalToLocaleString.call(this, effectiveLocales, options);
    }
  }.toLocaleString, originalToLocaleString, 'toLocaleString');

  const originalToLocaleDateString = (isMainWindow && originals.dateToLocaleDateString) || targetDateProto.toLocaleDateString;
  targetDateProto.toLocaleDateString = makeNativeFunction({
    toLocaleDateString(this: any, locales?: any, options?: any) {
      const effectiveLocales = locales !== undefined ? locales : targetLocale;
      if (!options || !options.timeZone) {
        options = { ...(options || {}), timeZone: targetTimezone };
      }
      return originalToLocaleDateString.call(this, effectiveLocales, options);
    }
  }.toLocaleDateString, originalToLocaleDateString, 'toLocaleDateString');

  const originalToLocaleTimeString = (isMainWindow && originals.dateToLocaleTimeString) || targetDateProto.toLocaleTimeString;
  targetDateProto.toLocaleTimeString = makeNativeFunction({
    toLocaleTimeString(this: any, locales?: any, options?: any) {
      const effectiveLocales = locales !== undefined ? locales : targetLocale;
      if (!options || !options.timeZone) {
        options = { ...(options || {}), timeZone: targetTimezone };
      }
      return originalToLocaleTimeString.call(this, effectiveLocales, options);
    }
  }.toLocaleTimeString, originalToLocaleTimeString, 'toLocaleTimeString');

  // 5. Spoof Date getters to reflect dynamic target offset
  const originalGetFullYear = targetDateProto.getFullYear;
  targetDateProto.getFullYear = makeNativeFunction({
    getFullYear(this: any) {
      if (typeof originalGetFullYear === 'function') originalGetFullYear.call(this);
      const utcTime = this.getTime();
      if (Number.isNaN(utcTime)) return NaN;
      return new OriginalDate(utcTime - getOffsetMinutes(utcTime) * 60000).getUTCFullYear();
    }
  }.getFullYear, originalGetFullYear, 'getFullYear');

  const originalGetMonth = targetDateProto.getMonth;
  targetDateProto.getMonth = makeNativeFunction({
    getMonth(this: any) {
      if (typeof originalGetMonth === 'function') originalGetMonth.call(this);
      const utcTime = this.getTime();
      if (Number.isNaN(utcTime)) return NaN;
      return new OriginalDate(utcTime - getOffsetMinutes(utcTime) * 60000).getUTCMonth();
    }
  }.getMonth, originalGetMonth, 'getMonth');

  const originalGetDate = targetDateProto.getDate;
  targetDateProto.getDate = makeNativeFunction({
    getDate(this: any) {
      if (typeof originalGetDate === 'function') originalGetDate.call(this);
      const utcTime = this.getTime();
      if (Number.isNaN(utcTime)) return NaN;
      return new OriginalDate(utcTime - getOffsetMinutes(utcTime) * 60000).getUTCDate();
    }
  }.getDate, originalGetDate, 'getDate');

  const originalGetDay = targetDateProto.getDay;
  targetDateProto.getDay = makeNativeFunction({
    getDay(this: any) {
      if (typeof originalGetDay === 'function') originalGetDay.call(this);
      const utcTime = this.getTime();
      if (Number.isNaN(utcTime)) return NaN;
      return new OriginalDate(utcTime - getOffsetMinutes(utcTime) * 60000).getUTCDay();
    }
  }.getDay, originalGetDay, 'getDay');

  const originalGetHours = targetDateProto.getHours;
  targetDateProto.getHours = makeNativeFunction({
    getHours(this: any) {
      if (typeof originalGetHours === 'function') originalGetHours.call(this);
      const utcTime = this.getTime();
      if (Number.isNaN(utcTime)) return NaN;
      return new OriginalDate(utcTime - getOffsetMinutes(utcTime) * 60000).getUTCHours();
    }
  }.getHours, originalGetHours, 'getHours');

  const originalGetMinutes = targetDateProto.getMinutes;
  targetDateProto.getMinutes = makeNativeFunction({
    getMinutes(this: any) {
      if (typeof originalGetMinutes === 'function') originalGetMinutes.call(this);
      const utcTime = this.getTime();
      if (Number.isNaN(utcTime)) return NaN;
      return new OriginalDate(utcTime - getOffsetMinutes(utcTime) * 60000).getUTCMinutes();
    }
  }.getMinutes, originalGetMinutes, 'getMinutes');

  const originalGetSeconds = targetDateProto.getSeconds;
  targetDateProto.getSeconds = makeNativeFunction({
    getSeconds(this: any) {
      if (typeof originalGetSeconds === 'function') originalGetSeconds.call(this);
      const utcTime = this.getTime();
      if (Number.isNaN(utcTime)) return NaN;
      return new OriginalDate(utcTime - getOffsetMinutes(utcTime) * 60000).getUTCSeconds();
    }
  }.getSeconds, originalGetSeconds, 'getSeconds');

  const originalGetMilliseconds = targetDateProto.getMilliseconds;
  targetDateProto.getMilliseconds = makeNativeFunction({
    getMilliseconds(this: any) {
      if (typeof originalGetMilliseconds === 'function') originalGetMilliseconds.call(this);
      const utcTime = this.getTime();
      if (Number.isNaN(utcTime)) return NaN;
      return new OriginalDate(utcTime - getOffsetMinutes(utcTime) * 60000).getUTCMilliseconds();
    }
  }.getMilliseconds, originalGetMilliseconds, 'getMilliseconds');

  // 6. Wrap Date constructor and Date.parse so local Date(y, m, ...) and local strings align with spoofed timezone
  if (typeof OriginalDate === 'function' && typeof OriginalDate.UTC === 'function' && !isSpoofedFunction(OriginalDate)) {
    const parseLocalAdjustedMs = (str: string): number | null => {
      const parsed = new OriginalDate(str);
      const parsedMs = parsed.getTime();
      if (Number.isNaN(parsedMs)) return null;
      const hostOffset = typeof originalGetTimezoneOffset === 'function'
        ? originalGetTimezoneOffset.call(parsed)
        : 0;
      const wallUtcMs = parsedMs - hostOffset * 60000;
      return wallTimeToUtcMs(wallUtcMs);
    };

    const proxiedDate: any = new Proxy(OriginalDate, {
      apply() {
        return new OriginalDate().toString();
      },
      construct(target, args, newTarget) {
        const effectiveNewTarget = newTarget === proxiedDate ? target : newTarget;
        if (args.length >= 2) {
          const utcGuess = OriginalDate.UTC(
            args[0],
            args[1],
            args.length > 2 ? args[2] : 1,
            args.length > 3 ? args[3] : 0,
            args.length > 4 ? args[4] : 0,
            args.length > 5 ? args[5] : 0,
            args.length > 6 ? args[6] : 0
          );
          if (Number.isNaN(utcGuess)) {
            return Reflect.construct(target, [NaN], effectiveNewTarget);
          }
          return Reflect.construct(target, [wallTimeToUtcMs(utcGuess)], effectiveNewTarget);
        }
        if (args.length === 1 && typeof args[0] === 'string' && isLocalDateTimeString(args[0])) {
          const adjusted = parseLocalAdjustedMs(args[0]);
          if (adjusted !== null) {
            return Reflect.construct(target, [adjusted], effectiveNewTarget);
          }
        }
        return Reflect.construct(target, args, effectiveNewTarget);
      }
    });

    if (typeof OriginalDate.parse === 'function') {
      const originalParse = OriginalDate.parse;
      OriginalDate.parse = makeNativeFunction({
        parse(str: any) {
          if (typeof str === 'string' && isLocalDateTimeString(str)) {
            const adjusted = parseLocalAdjustedMs(str);
            if (adjusted !== null) return adjusted;
          }
          return originalParse.call(OriginalDate, str);
        }
      }.parse, originalParse, 'parse');
    }

    markAsSpoofed(proxiedDate);
    try {
      targetDateProto.constructor = proxiedDate;
    } catch {}
    targetWindow.Date = proxiedDate;
  }
}
