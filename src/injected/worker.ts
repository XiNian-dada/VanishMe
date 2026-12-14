import type { InjectedConfig } from '../shared/types';
import { makeNativeFunction, markAsSpoofed } from './utils';

interface WorkerBootstrapPayload {
  hardware: { hardwareConcurrency: number; deviceMemory: number } | null;
  language: {
    language: string;
    languages: string[];
  } | null;
  timezone: {
    timezone: string;
    offsetMinutes: number;
  } | null;
}

/**
 * Self-contained bootstrap injected at the top of Blob/Data Web Workers.
 * Must NOT reference any outer imports, variables, DOM globals, or TS helpers.
 */
function workerBootstrap(cfg: WorkerBootstrapPayload) {
  const g: any = typeof self !== 'undefined' ? self : globalThis;
  const TargetFunction = g.Function || Function;
  const TargetTypeError = g.TypeError || TypeError;
  const origToString = TargetFunction.prototype.toString;
  const bootPrefix = '(' + origToString.call(workerBootstrap) + ')(' + JSON.stringify(cfg) + ');\n';

  const spoofed = new WeakSet<Function>();
  const isCtor = (fn: any): boolean => {
    if (!fn || typeof fn !== 'function' || !('prototype' in fn)) return false;
    try {
      Reflect.construct(String, [], fn);
      return true;
    } catch {
      return false;
    }
  };

  const makeNative = <T extends Function>(fn: T, origFn?: Function, customName?: string): T => {
    const name = customName !== undefined ? customName : (origFn ? origFn.name : fn.name);
    const length = origFn ? origFn.length : fn.length;
    const constructible = origFn ? isCtor(origFn) : isCtor(fn);

    let targetFn: any;
    if (constructible) {
      targetFn = function(this: any, ...args: any[]) {
        if (new.target) {
          return Reflect.construct(fn, args, new.target);
        }
        return fn.apply(this, args);
      };
      if (fn.prototype) targetFn.prototype = fn.prototype;
      const protoParent = origFn || fn;
      try {
        Object.setPrototypeOf(targetFn, Object.getPrototypeOf(protoParent));
      } catch {}

      const copyStatics = (src: any) => {
        if (!src) return;
        try {
          const descs = Object.getOwnPropertyDescriptors(src);
          for (const prop of Object.keys(descs)) {
            if (prop === 'length' || prop === 'name' || prop === 'prototype' || prop === 'arguments' || prop === 'caller') {
              continue;
            }
            try {
              Object.defineProperty(targetFn, prop, descs[prop]);
            } catch {}
          }
        } catch {}
      };
      copyStatics(origFn);
      copyStatics(fn);
    } else {
      const holder = {
        [name](this: any, ...args: any[]) {
          return fn.apply(this, args);
        }
      };
      targetFn = holder[name];
      if (origFn) {
        try {
          Object.setPrototypeOf(targetFn, Object.getPrototypeOf(origFn));
        } catch {}
      }
    }

    try {
      Object.defineProperty(targetFn, 'name', { value: name, configurable: true });
      Object.defineProperty(targetFn, 'length', { value: length, configurable: true });
    } catch {}

    const handler: ProxyHandler<any> = {
      apply(target: any, thisArg: any, args: any[]) {
        return targetFn.apply(thisArg, args);
      },
      get(target: any, prop: string | symbol, receiver: any) {
        if (prop === 'name') return name;
        if (prop === 'length') return length;
        return Reflect.get(target, prop, receiver);
      }
    };
    if (constructible) {
      handler.construct = function(_target: any, args: any[], newTarget: any) {
        return Reflect.construct(targetFn, args, newTarget);
      };
    }

    const proxied = new Proxy(targetFn, handler);
    spoofed.add(proxied);
    spoofed.add(targetFn);

    if (constructible) {
      if (origFn && origFn.prototype) {
        try { origFn.prototype.constructor = proxied; } catch {}
      }
      if (fn && fn.prototype) {
        try { fn.prototype.constructor = proxied; } catch {}
      }
      if (targetFn && targetFn.prototype) {
        try { targetFn.prototype.constructor = proxied; } catch {}
      }
    }

    return proxied as T;
  };

  const makeGetter = (propName: string, impl: (this: any) => any, origGetter?: Function) => {
    const clean = propName.indexOf('get ') === 0 ? propName.slice(4) : propName;
    const holder = {
      get [clean](): any {
        if (typeof origGetter === 'function') {
          origGetter.call(this);
        } else if (
          !this ||
          (g.WorkerNavigator && this === g.WorkerNavigator.prototype) ||
          (this !== g.navigator && !(g.WorkerNavigator && this instanceof g.WorkerNavigator))
        ) {
          throw new TargetTypeError('Illegal invocation');
        }
        return impl.call(this);
      }
    };
    const getter = Object.getOwnPropertyDescriptor(holder, clean)!.get!;
    return makeNative(getter, origGetter, 'get ' + clean);
  };

  if (cfg.hardware && g.WorkerNavigator && g.WorkerNavigator.prototype) {
    for (const [name, value] of Object.entries(cfg.hardware)) {
      const descriptor = Object.getOwnPropertyDescriptor(g.WorkerNavigator.prototype, name);
      if (descriptor || name in g.navigator) {
        Object.defineProperty(g.WorkerNavigator.prototype, name, {
          get: makeGetter(name, () => value, descriptor?.get), configurable: true, enumerable: true
        });
      }
    }
  }

  // 1. Stealth Function.prototype.toString inside the worker
  if (TargetFunction.prototype && typeof origToString === 'function') {
    try {
      let proxiedToString: any = null;
      const rawToString = {
        toString(this: any) {
          if (typeof this !== 'function') {
            throw new TargetTypeError("Function.prototype.toString requires that 'this' be a Function");
          }
          if (this === proxiedToString || this === rawToString || this === TargetFunction.prototype.toString) {
            return 'function toString() { [native code] }';
          }
          if (spoofed.has(this)) {
            return 'function ' + (this.name || '') + '() { [native code] }';
          }
          return origToString.call(this);
        }
      }.toString;
      proxiedToString = makeNative(rawToString, origToString, 'toString');
      TargetFunction.prototype.toString = proxiedToString;
    } catch {}
  }

  // 2. Language spoofing (WorkerNavigator + Intl + Number/String locale methods)
  if (cfg.language) {
    const lang = cfg.language.language;
    const langs = Object.freeze(cfg.language.languages.slice());
    const nav = g.navigator;
    const navProto = (g.WorkerNavigator && g.WorkerNavigator.prototype) || (nav ? Object.getPrototypeOf(nav) : null);

    if (navProto && navProto !== Object.prototype) {
      try {
        const origLangDesc = Object.getOwnPropertyDescriptor(navProto, 'language');
        Object.defineProperty(navProto, 'language', {
          get: makeGetter('language', function() { return lang; }, origLangDesc && origLangDesc.get),
          configurable: true,
          enumerable: true
        });
      } catch {}

      try {
        const origLangsDesc = Object.getOwnPropertyDescriptor(navProto, 'languages');
        Object.defineProperty(navProto, 'languages', {
          get: makeGetter('languages', function() { return langs; }, origLangsDesc && origLangsDesc.get),
          configurable: true,
          enumerable: true
        });
      } catch {}
    }

    const intlCtors = ['Collator', 'NumberFormat', 'PluralRules', 'RelativeTimeFormat', 'ListFormat'];
    if (g.Intl) {
      for (let i = 0; i < intlCtors.length; i++) {
        const cname = intlCtors[i];
        const Orig = g.Intl[cname];
        if (typeof Orig !== 'function') continue;
        try {
          const Wrapper: any = function(locales?: any, options?: any) {
            const eff = locales !== undefined ? locales : langs;
            if (new.target) {
              return Reflect.construct(Orig, [eff, options], new.target);
            }
            return new Orig(eff, options);
          };
          Object.defineProperty(Wrapper, 'name', { value: cname, configurable: true });
          Wrapper.prototype = Orig.prototype;
          Wrapper.supportedLocalesOf = Orig.supportedLocalesOf;
          Object.setPrototypeOf(Wrapper, Orig);
          g.Intl[cname] = makeNative(Wrapper, Orig, cname);
        } catch {}
      }
    }

    if (g.Number && g.Number.prototype && typeof g.Number.prototype.toLocaleString === 'function') {
      const origNumLoc = g.Number.prototype.toLocaleString;
      g.Number.prototype.toLocaleString = makeNative({
        toLocaleString(this: any, locales?: any, options?: any) {
          return origNumLoc.call(this, locales !== undefined ? locales : lang, options);
        }
      }.toLocaleString, origNumLoc, 'toLocaleString');
    }

    if (g.String && g.String.prototype && typeof g.String.prototype.localeCompare === 'function') {
      const origLocCmp = g.String.prototype.localeCompare;
      g.String.prototype.localeCompare = makeNative({
        localeCompare(this: any, that: any, locales?: any, options?: any) {
          return origLocCmp.call(this, that, locales !== undefined ? locales : lang, options);
        }
      }.localeCompare, origLocCmp, 'localeCompare');
    }
  }

  // 3. Timezone spoofing (dynamic DST, Intl.DateTimeFormat, Date.prototype, Date constructor)
  if (cfg.timezone && g.Date && g.Date.prototype) {
    const targetTz = cfg.timezone.timezone;
    const fallbackOff = cfg.timezone.offsetMinutes;
    const targetLocale = cfg.language ? cfg.language.language : undefined;
    const OrigDate = g.Date;
    const OrigDTF = g.Intl && g.Intl.DateTimeFormat;
    const dProto = OrigDate.prototype;

    const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

    let partsFmt: any = null;
    let dispFmt: any = null;
    if (typeof OrigDTF === 'function') {
      try {
        const cand = new OrigDTF('en-US', {
          timeZone: targetTz,
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hourCycle: 'h23'
        });
        if (typeof cand.formatToParts === 'function') {
          const p = cand.formatToParts(new OrigDate(0));
          if (Array.isArray(p) && p.some((x: any) => x.type === 'year')) partsFmt = cand;
        }
      } catch {}
      try {
        const candDisp = new OrigDTF('en-US', { timeZone: targetTz, timeZoneName: 'long' });
        if (typeof candDisp.formatToParts === 'function' && Array.isArray(candDisp.formatToParts(new OrigDate(0)))) {
          dispFmt = candDisp;
        }
      } catch {}
    }

    const getOff = (utcMs: number): number => {
      if (!partsFmt || !Number.isFinite(utcMs)) return fallbackOff;
      try {
        const parts = partsFmt.formatToParts(new OrigDate(utcMs));
        let y = 0, m = 0, d = 0, h = 0, min = 0, sec = 0;
        for (let i = 0; i < parts.length; i++) {
          const part = parts[i];
          const v = Number(part.value);
          if (part.type === 'year') y = v;
          else if (part.type === 'month') m = v;
          else if (part.type === 'day') d = v;
          else if (part.type === 'hour') h = v === 24 ? 0 : v;
          else if (part.type === 'minute') min = v;
          else if (part.type === 'second') sec = v;
        }
        const wd = new OrigDate(0);
        wd.setUTCFullYear(y, m - 1, d);
        wd.setUTCHours(h, min, sec, 0);
        const utcSec = Math.floor(utcMs / 1000) * 1000;
        const off = Math.round((utcSec - wd.getTime()) / 60000);
        return off === 0 ? 0 : off;
      } catch {
        return fallbackOff;
      }
    };

    const wallToUtc = (wallUtcMs: number): number => {
      const o1 = getOff(wallUtcMs);
      let ms = wallUtcMs + o1 * 60000;
      const o2 = getOff(ms);
      if (o2 !== o1) ms = wallUtcMs + o2 * 60000;
      return ms;
    };

    const localSetters: Record<string, string> = {
      setFullYear: 'setUTCFullYear', setMonth: 'setUTCMonth', setDate: 'setUTCDate',
      setHours: 'setUTCHours', setMinutes: 'setUTCMinutes', setSeconds: 'setUTCSeconds',
      setMilliseconds: 'setUTCMilliseconds'
    };
    const nativeGetTime = dProto.getTime;
    const nativeSetTime = dProto.setTime;
    for (const [name, utcName] of Object.entries(localSetters)) {
      const original = dProto[name];
      const utcSetter = dProto[utcName];
      dProto[name] = makeNative({
        [name](this: Date, ...args: number[]) {
          const converted = args.slice(0, utcSetter.length).map(Number);
          const utc = nativeGetTime.call(this);
          const offset = Number.isNaN(utc) ? 0 : getOff(utc);
          const local = new OrigDate(utc - offset * 60000);
          const updated = utcSetter.apply(local, converted);
          return nativeSetTime.call(this, wallToUtc(updated));
        }
      }[name], original, name);
    }

    const isLocalStr = (input: string): boolean => {
      const s = input.trim();
      if (!s) return false;
      if (/^[+-]?\d{4,6}(?:-\d{2}){0,2}$/.test(s)) return false;
      if (/z$/i.test(s) || /\b(?:GMT|UTC)\b/i.test(s)) return false;
      if (/(?:[T\s]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*|\s)[+-]\d{2}:?\d{2}\s*$/.test(s)) return false;
      if (/\([^)]+\)\s*$/.test(s)) return false;
      if (/\b(?:EST|EDT|CST|CDT|MST|MDT|PST|PDT|AKST|AKDT|HST|BST|CET|CEST|EET|EEST|JST|KST|IST|SGT|HKT|AEST|AEDT|NZST|NZDT)\s*$/i.test(s)) {
        return false;
      }
      return true;
    };

    const fmtOffset = (off: number): string => {
      const abs = Math.abs(off);
      const hh = String(Math.floor(abs / 60)).padStart(2, '0');
      const mm = String(abs % 60).padStart(2, '0');
      return 'GMT' + (off > 0 ? '-' : '+') + hh + mm;
    };

    const getTzName = (date: Date): string => {
      if (dispFmt) {
        try {
          const parts = dispFmt.formatToParts(date);
          for (let i = 0; i < parts.length; i++) {
            if (parts[i].type === 'timeZoneName' && parts[i].value) return parts[i].value;
          }
        } catch {}
      }
      return targetTz;
    };

    if (g.Intl && typeof OrigDTF === 'function') {
      const DTFWrapper: any = function DateTimeFormat(locales?: any, options?: any) {
        const effLoc = locales === undefined && targetLocale ? targetLocale : locales;
        let effOpts = options;
        if (!effOpts || typeof effOpts !== 'object') {
          effOpts = { timeZone: targetTz };
        } else if (!effOpts.timeZone) {
          effOpts = Object.assign({}, effOpts, { timeZone: targetTz });
        }
        if (new.target) {
          return Reflect.construct(OrigDTF, [effLoc, effOpts], new.target);
        }
        return new OrigDTF(effLoc, effOpts);
      };
      DTFWrapper.prototype = OrigDTF.prototype;
      DTFWrapper.supportedLocalesOf = OrigDTF.supportedLocalesOf;
      Object.setPrototypeOf(DTFWrapper, OrigDTF);
      g.Intl.DateTimeFormat = makeNative(DTFWrapper, OrigDTF, 'DateTimeFormat');
    }

    const origGetTzOff = dProto.getTimezoneOffset;
    dProto.getTimezoneOffset = makeNative({
      getTimezoneOffset(this: any) {
        if (typeof origGetTzOff === 'function') origGetTzOff.call(this);
        const utc = this.getTime();
        return Number.isNaN(utc) ? NaN : getOff(utc);
      }
    }.getTimezoneOffset, origGetTzOff, 'getTimezoneOffset');

    const origDateToString = dProto.toString;
    dProto.toString = makeNative({
      toString(this: any) {
        if (typeof origDateToString === 'function') origDateToString.call(this);
        const utc = this.getTime();
        if (Number.isNaN(utc)) return 'Invalid Date';
        const off = getOff(utc);
        const lt = new OrigDate(utc - off * 60000);
        return DAYS[lt.getUTCDay()] + ' ' + MONTHS[lt.getUTCMonth()] + ' ' +
          String(lt.getUTCDate()).padStart(2, '0') + ' ' + lt.getUTCFullYear() + ' ' +
          String(lt.getUTCHours()).padStart(2, '0') + ':' + String(lt.getUTCMinutes()).padStart(2, '0') + ':' +
          String(lt.getUTCSeconds()).padStart(2, '0') + ' ' + fmtOffset(off) + ' (' + getTzName(new OrigDate(utc)) + ')';
      }
    }.toString, origDateToString, 'toString');

    const origToTimeStr = dProto.toTimeString;
    dProto.toTimeString = makeNative({
      toTimeString(this: any) {
        if (typeof origToTimeStr === 'function') origToTimeStr.call(this);
        const utc = this.getTime();
        if (Number.isNaN(utc)) return 'Invalid Date';
        const off = getOff(utc);
        const lt = new OrigDate(utc - off * 60000);
        return String(lt.getUTCHours()).padStart(2, '0') + ':' + String(lt.getUTCMinutes()).padStart(2, '0') + ':' +
          String(lt.getUTCSeconds()).padStart(2, '0') + ' ' + fmtOffset(off) + ' (' + getTzName(new OrigDate(utc)) + ')';
      }
    }.toTimeString, origToTimeStr, 'toTimeString');

    const origToDateStr = dProto.toDateString;
    dProto.toDateString = makeNative({
      toDateString(this: any) {
        if (typeof origToDateStr === 'function') origToDateStr.call(this);
        const utc = this.getTime();
        if (Number.isNaN(utc)) return 'Invalid Date';
        const off = getOff(utc);
        const lt = new OrigDate(utc - off * 60000);
        return DAYS[lt.getUTCDay()] + ' ' + MONTHS[lt.getUTCMonth()] + ' ' +
          String(lt.getUTCDate()).padStart(2, '0') + ' ' + lt.getUTCFullYear();
      }
    }.toDateString, origToDateStr, 'toDateString');

    const wrapDateLocale = (methodName: 'toLocaleString' | 'toLocaleDateString' | 'toLocaleTimeString') => {
      const origMethod = dProto[methodName];
      if (typeof origMethod !== 'function') return;
      dProto[methodName] = makeNative({
        [methodName](this: any, locales?: any, options?: any) {
          const effLoc = locales !== undefined ? locales : targetLocale;
          const effOpts = (!options || !options.timeZone)
            ? Object.assign({}, options || {}, { timeZone: targetTz })
            : options;
          return origMethod.call(this, effLoc, effOpts);
        }
      }[methodName], origMethod, methodName);
    };
    wrapDateLocale('toLocaleString');
    wrapDateLocale('toLocaleDateString');
    wrapDateLocale('toLocaleTimeString');

    const wrapUtcGetter = (methodName: string, utcMethod: string) => {
      const origMethod = dProto[methodName];
      if (typeof origMethod !== 'function') return;
      dProto[methodName] = makeNative({
        [methodName](this: any) {
          origMethod.call(this);
          const utc = this.getTime();
          if (Number.isNaN(utc)) return NaN;
          return (new OrigDate(utc - getOff(utc) * 60000) as any)[utcMethod]();
        }
      }[methodName], origMethod, methodName);
    };
    wrapUtcGetter('getFullYear', 'getUTCFullYear');
    wrapUtcGetter('getMonth', 'getUTCMonth');
    wrapUtcGetter('getDate', 'getUTCDate');
    wrapUtcGetter('getDay', 'getUTCDay');
    wrapUtcGetter('getHours', 'getUTCHours');
    wrapUtcGetter('getMinutes', 'getUTCMinutes');
    wrapUtcGetter('getSeconds', 'getUTCSeconds');
    wrapUtcGetter('getMilliseconds', 'getUTCMilliseconds');

    if (typeof OrigDate === 'function' && typeof OrigDate.UTC === 'function') {
      const parseLocalMs = (str: string): number | null => {
        const parsed = new OrigDate(str);
        const ms = parsed.getTime();
        if (Number.isNaN(ms)) return null;
        const hostOff = typeof origGetTzOff === 'function' ? origGetTzOff.call(parsed) : 0;
        return wallToUtc(ms - hostOff * 60000);
      };

      const proxiedDate: any = new Proxy(OrigDate, {
        apply() {
          return new OrigDate().toString();
        },
        construct(target: any, args: any[], newTarget: any) {
          const effTarget = newTarget === proxiedDate ? target : newTarget;
          if (args.length >= 2) {
            const guess = OrigDate.UTC(
              args[0],
              args[1],
              args.length > 2 ? args[2] : 1,
              args.length > 3 ? args[3] : 0,
              args.length > 4 ? args[4] : 0,
              args.length > 5 ? args[5] : 0,
              args.length > 6 ? args[6] : 0
            );
            return Reflect.construct(target, [Number.isNaN(guess) ? NaN : wallToUtc(guess)], effTarget);
          }
          if (args.length === 1 && typeof args[0] === 'string' && isLocalStr(args[0])) {
            const adjusted = parseLocalMs(args[0]);
            if (adjusted !== null) {
              return Reflect.construct(target, [adjusted], effTarget);
            }
          }
          return Reflect.construct(target, args, effTarget);
        }
      });

      if (typeof OrigDate.parse === 'function') {
        const origParse = OrigDate.parse;
        OrigDate.parse = makeNative({
          parse(str: any) {
            if (typeof str === 'string' && isLocalStr(str)) {
              const adjusted = parseLocalMs(str);
              if (adjusted !== null) return adjusted;
            }
            return origParse.call(OrigDate, str);
          }
        }.parse, origParse, 'parse');
      }

      spoofed.add(proxiedDate);
      try { dProto.constructor = proxiedDate; } catch {}
      g.Date = proxiedDate;
    }
  }

  // 4. Forward protection to nested Blob/Data Workers created inside this Worker
  if (typeof g.Worker === 'function' && typeof g.Blob === 'function' && g.URL && typeof g.URL.createObjectURL === 'function') {
    const OrigWorker = g.Worker;
    const OrigBlob = g.Blob;
    const OrigURL = g.URL;
    const origCreateUrl = OrigURL.createObjectURL;
    const origRevokeUrl = OrigURL.revokeObjectURL;
    const blobs = new Map<string, Blob>();
    const derived = new Map<string, Set<string>>();

    const isScriptBlob = (obj: any): boolean => {
      if (!obj || !(obj instanceof OrigBlob || (typeof obj.size === 'number' && typeof obj.slice === 'function'))) {
        return false;
      }
      const ty = String(obj.type || '').toLowerCase();
      return !ty || ty.indexOf('javascript') !== -1 || ty.indexOf('ecmascript') !== -1 || ty.indexOf('text/plain') !== -1;
    };

    OrigURL.createObjectURL = makeNative({
      createObjectURL(obj: any) {
        const url = origCreateUrl.call(OrigURL, obj);
        if (isScriptBlob(obj) && typeof url === 'string') {
          blobs.set(url, obj);
        }
        return url;
      }
    }.createObjectURL, origCreateUrl, 'createObjectURL');

    if (typeof origRevokeUrl === 'function') {
      OrigURL.revokeObjectURL = makeNative({
        revokeObjectURL(url: string) {
          blobs.delete(url);
          origRevokeUrl.call(OrigURL, url);
          const children = derived.get(url);
          if (children) {
            derived.delete(url);
            setTimeout(() => {
              children.forEach((childUrl) => {
                try { origRevokeUrl.call(OrigURL, childUrl); } catch {}
              });
            }, 10000);
          }
        }
      }.revokeObjectURL, origRevokeUrl, 'revokeObjectURL');
    }

    const wrapNestedUrl = (scriptURL: any, options?: any): any => {
      const rawUrl = typeof scriptURL === 'string'
        ? scriptURL
        : (scriptURL && typeof scriptURL.href === 'string' ? scriptURL.href : String(scriptURL));
      const isModule = Boolean(options && typeof options === 'object' && options.type === 'module');
      if (rawUrl.indexOf('blob:') === 0) {
        const origBlob = blobs.get(rawUrl);
        let children = derived.get(rawUrl);
        if (!children) derived.set(rawUrl, children = new Set<string>());
        if (isModule) {
          const bootUrl = origCreateUrl.call(OrigURL, new OrigBlob([bootPrefix], { type: 'text/javascript' }));
          children.add(bootUrl);
          const modBlob = origBlob
            ? new OrigBlob(['import ' + JSON.stringify(bootUrl) + ';\n', origBlob], { type: origBlob.type || 'text/javascript' })
            : new OrigBlob(['import ' + JSON.stringify(bootUrl) + ';\nimport ' + JSON.stringify(rawUrl) + ';\n'], { type: 'text/javascript' });
          const modUrl = origCreateUrl.call(OrigURL, modBlob);
          children.add(modUrl);
          return modUrl;
        }
        const classicBlob = origBlob
          ? new OrigBlob([bootPrefix, origBlob], { type: origBlob.type || 'text/javascript' })
          : new OrigBlob([bootPrefix + 'importScripts(' + JSON.stringify(rawUrl) + ');\n'], { type: 'text/javascript' });
        const classicUrl = origCreateUrl.call(OrigURL, classicBlob);
        children.add(classicUrl);
        return classicUrl;
      }
      if (rawUrl.indexOf('data:') === 0 && !isModule) {
        const match = /^data:([^,]*?)(;base64)?,(.*)$/s.exec(rawUrl);
        if (match) {
          try {
            const decoded = match[2] ? atob(match[3]) : decodeURIComponent(match[3]);
            return 'data:text/javascript;charset=utf-8,' + encodeURIComponent(bootPrefix + decoded);
          } catch {}
        }
      }
      return scriptURL;
    };

    const proxiedWorker: any = new Proxy(OrigWorker, {
      construct(target: any, args: any[], newTarget: any) {
        const effTarget = newTarget === proxiedWorker ? target : newTarget;
        const wrappedUrl = wrapNestedUrl(args[0], args[1]);
        if (wrappedUrl !== args[0]) {
          try {
            return Reflect.construct(target, [wrappedUrl].concat(args.slice(1)), effTarget);
          } catch {}
        }
        return Reflect.construct(target, args, effTarget);
      }
    });
    spoofed.add(proxiedWorker);
    try { OrigWorker.prototype.constructor = proxiedWorker; } catch {}
    g.Worker = proxiedWorker;
  }
}

export function buildWorkerBootstrap(config: InjectedConfig | null): string {
  if (!config || !config.enabled) return '';
  const langEnabled = Boolean(config.language?.enabled);
  const tzEnabled = Boolean(config.timezone?.enabled);
  if (!langEnabled && !tzEnabled && !config.fingerprint?.enabled) return '';

  const payload: WorkerBootstrapPayload = {
    hardware: config.fingerprint?.enabled && config.fingerprint.hardwareSpoof
      ? {
        hardwareConcurrency: [4, 8, 12, 16][config.fingerprint.siteSeed % 4],
        deviceMemory: [4, 8][(config.fingerprint.siteSeed >>> 2) % 2]
      }
      : null,
    language: langEnabled
      ? { language: config.language!.language, languages: [...config.language!.languages] }
      : null,
    timezone: tzEnabled
      ? { timezone: config.timezone!.timezone, offsetMinutes: config.timezone!.offsetMinutes }
      : null
  };

  return `(${Function.prototype.toString.call(workerBootstrap)})(${JSON.stringify(payload)});`;
}

const patchedWorkerWindows = new WeakSet<any>();

export function installWorkerSpoof(
  getConfig: () => InjectedConfig | null,
  targetWindow: any = typeof window !== 'undefined' ? window : globalThis
): void {
  if (!targetWindow || patchedWorkerWindows.has(targetWindow)) return;

  const OriginalWorker = targetWindow.Worker;
  const OriginalSharedWorker = targetWindow.SharedWorker;
  if (typeof OriginalWorker !== 'function' && typeof OriginalSharedWorker !== 'function') return;

  patchedWorkerWindows.add(targetWindow);

  const OriginalURL = targetWindow.URL;
  const OriginalBlob = targetWindow.Blob;
  const origCreateObjectURL = OriginalURL?.createObjectURL;
  const origRevokeObjectURL = OriginalURL?.revokeObjectURL;

  const blobRegistry = new Map<string, Blob>();
  const derivedUrls = new Map<string, Set<string>>();

  const isScriptBlob = (obj: any): boolean => {
    if (!obj) return false;
    const isBlobLike = Boolean(
      (OriginalBlob && obj instanceof OriginalBlob) ||
      (typeof obj.size === 'number' && typeof obj.slice === 'function')
    );
    if (!isBlobLike) return false;
    const ty = String(obj.type || '').toLowerCase();
    return !ty || ty.includes('javascript') || ty.includes('ecmascript') || ty.includes('text/plain');
  };

  if (OriginalURL && typeof origCreateObjectURL === 'function' && OriginalBlob) {
    OriginalURL.createObjectURL = makeNativeFunction({
      createObjectURL(obj: any) {
        const url = origCreateObjectURL.call(OriginalURL, obj);
        if (typeof url === 'string' && isScriptBlob(obj)) {
          blobRegistry.set(url, obj);
        }
        return url;
      }
    }.createObjectURL, origCreateObjectURL, 'createObjectURL');

    if (typeof origRevokeObjectURL === 'function') {
      OriginalURL.revokeObjectURL = makeNativeFunction({
        revokeObjectURL(url: string) {
          blobRegistry.delete(url);
          origRevokeObjectURL.call(OriginalURL, url);
          const children = derivedUrls.get(url);
          if (children) {
            derivedUrls.delete(url);
            setTimeout(() => {
              children.forEach((childUrl) => {
                try { origRevokeObjectURL.call(OriginalURL, childUrl); } catch {}
              });
            }, 10000);
          }
        }
      }.revokeObjectURL, origRevokeObjectURL, 'revokeObjectURL');
    }
  }

  const wrapWorkerUrl = (scriptURL: any, options?: any): any => {
    const config = getConfig();
    if (!config || !config.enabled) return scriptURL;

    const bootstrap = buildWorkerBootstrap(config);
    if (!bootstrap) return scriptURL;

    const rawUrl = typeof scriptURL === 'string'
      ? scriptURL
      : (scriptURL && typeof scriptURL.href === 'string' ? scriptURL.href : String(scriptURL));
    const isModule = Boolean(options && typeof options === 'object' && options.type === 'module');

    if (rawUrl.startsWith('blob:') && OriginalBlob && typeof origCreateObjectURL === 'function') {
      const origBlob = blobRegistry.get(rawUrl);
      let children = derivedUrls.get(rawUrl);
      if (!children) {
        children = new Set<string>();
        derivedUrls.set(rawUrl, children);
      }

      if (isModule) {
        const bootUrl = origCreateObjectURL.call(
          OriginalURL,
          new OriginalBlob([bootstrap], { type: 'text/javascript' })
        );
        children.add(bootUrl);

        const wrappedBlob = origBlob
          ? new OriginalBlob([`import ${JSON.stringify(bootUrl)};\n`, origBlob], {
            type: origBlob.type || 'text/javascript'
          })
          : new OriginalBlob(
            [`import ${JSON.stringify(bootUrl)};\nimport ${JSON.stringify(rawUrl)};\n`],
            { type: 'text/javascript' }
          );
        const wrappedUrl = origCreateObjectURL.call(OriginalURL, wrappedBlob);
        children.add(wrappedUrl);
        return wrappedUrl;
      }

      const wrappedBlob = origBlob
        ? new OriginalBlob([bootstrap, '\n', origBlob], { type: origBlob.type || 'text/javascript' })
        : new OriginalBlob(
          [`${bootstrap}\nimportScripts(${JSON.stringify(rawUrl)});\n`],
          { type: 'text/javascript' }
        );
      const wrappedUrl = origCreateObjectURL.call(OriginalURL, wrappedBlob);
      children.add(wrappedUrl);
      return wrappedUrl;
    }

    if (rawUrl.startsWith('data:') && !isModule) {
      const match = /^data:([^,]*?)(;base64)?,(.*)$/s.exec(rawUrl);
      if (match) {
        try {
          const decoder = typeof targetWindow.atob === 'function' ? targetWindow.atob : atob;
          const decoded = match[2] ? decoder(match[3]) : decodeURIComponent(match[3]);
          return `data:text/javascript;charset=utf-8,${encodeURIComponent(`${bootstrap}\n${decoded}`)}`;
        } catch {}
      }
    }

    return scriptURL;
  };

  const wrapWorkerCtor = (OriginalCtor: any, propName: 'Worker' | 'SharedWorker') => {
    if (typeof OriginalCtor !== 'function') return;

    const proxiedCtor: any = new Proxy(OriginalCtor, {
      construct(target: any, args: any[], newTarget: any) {
        const effectiveNewTarget = newTarget === proxiedCtor ? target : newTarget;
        const wrappedUrl = wrapWorkerUrl(args[0], args[1]);
        if (wrappedUrl !== args[0]) {
          try {
            return Reflect.construct(target, [wrappedUrl, ...args.slice(1)], effectiveNewTarget);
          } catch {}
        }
        return Reflect.construct(target, args, effectiveNewTarget);
      }
    });

    markAsSpoofed(proxiedCtor);
    try {
      if (OriginalCtor.prototype) {
        OriginalCtor.prototype.constructor = proxiedCtor;
      }
    } catch {}
    targetWindow[propName] = proxiedCtor;
  };

  wrapWorkerCtor(OriginalWorker, 'Worker');
  wrapWorkerCtor(OriginalSharedWorker, 'SharedWorker');
}
