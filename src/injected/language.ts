import type { LanguageConfig } from '../shared/types';
import { safeDefineProperty, getOriginals, makeNativeFunction, createNativeGetter, isSpoofedFunction } from './utils';

export function installLanguageSpoof(config: LanguageConfig, targetWindow: any = window): void {
  if (!config.enabled) return;

  const targetNavProto = targetWindow.Navigator?.prototype || targetWindow.navigator;
  if (!targetNavProto) return;

  // 1. Spoof navigator.language
  try {
    const originalLanguageDesc = Object.getOwnPropertyDescriptor(targetNavProto, 'language');
    const spoofedLanguageGetter = createNativeGetter('language', function language(this: any) {
      return config.language;
    }, originalLanguageDesc?.get);

    Object.defineProperty(targetNavProto, 'language', {
      get: spoofedLanguageGetter as any,
      configurable: true,
      enumerable: true
    });
  } catch (e) {
    console.warn('VanishMe: Failed to spoof navigator.language:', e);
  }

  // 2. Spoof navigator.languages
  try {
    const originalLanguagesDesc = Object.getOwnPropertyDescriptor(targetNavProto, 'languages');
    const frozenLanguages = Object.freeze([...config.languages]);
    const spoofedLanguagesGetter = createNativeGetter('languages', function languages(this: any) {
      return frozenLanguages;
    }, originalLanguagesDesc?.get);

    Object.defineProperty(targetNavProto, 'languages', {
      get: spoofedLanguagesGetter as any,
      configurable: true,
      enumerable: true
    });
  } catch (e) {
    console.warn('VanishMe: Failed to spoof navigator.languages:', e);
  }

  // 3. Spoof legacy language properties if present
  if (targetWindow.navigator && 'userLanguage' in targetWindow.navigator) {
    safeDefineProperty(targetNavProto, 'userLanguage', {
      get: createNativeGetter('userLanguage', function userLanguage() { return config.language; }) as any,
      configurable: true,
      enumerable: true
    });
  }

  if (targetWindow.navigator && 'browserLanguage' in targetWindow.navigator) {
    safeDefineProperty(targetNavProto, 'browserLanguage', {
      get: createNativeGetter('browserLanguage', function browserLanguage() { return config.language; }) as any,
      configurable: true,
      enumerable: true
    });
  }

  for (const name of ['Collator', 'NumberFormat', 'PluralRules', 'RelativeTimeFormat', 'ListFormat']) {
    const Original = targetWindow.Intl?.[name];
    if (!Original) continue;
    try {
      const Wrapper: any = function(this: any, locales?: string | string[], options?: any) {
        const effectiveLocales = locales !== undefined ? locales : config.languages;
        if (new.target) {
          return Reflect.construct(Original, [effectiveLocales, options], new.target);
        }
        return new Original(effectiveLocales, options);
      };
      Wrapper.prototype = Original.prototype;
      Wrapper.supportedLocalesOf = Original.supportedLocalesOf;
      Object.setPrototypeOf(Wrapper, Original);
      targetWindow.Intl[name] = makeNativeFunction(Wrapper, Original, name);
    } catch (error) {
      console.warn(`Failed to spoof Intl.${name}:`, error);
    }
  }

  // 7. Spoof Number.prototype.toLocaleString
  if (targetWindow.Number && targetWindow.Number.prototype) {
    const originalNumberToLocaleString = targetWindow.Number.prototype.toLocaleString;
    targetWindow.Number.prototype.toLocaleString = makeNativeFunction(function toLocaleString(this: any, locales?: any, options?: any) {
      const effectiveLocales = locales !== undefined ? locales : config.language;
      return originalNumberToLocaleString.call(this, effectiveLocales, options);
    }, originalNumberToLocaleString, 'toLocaleString');
  }

  // 8. Spoof String.prototype.localeCompare
  if (targetWindow.String && targetWindow.String.prototype) {
    const originalLocaleCompare = targetWindow.String.prototype.localeCompare;
    targetWindow.String.prototype.localeCompare = makeNativeFunction(function localeCompare(this: any, that: any, locales?: any, options?: any) {
      const effectiveLocales = locales !== undefined ? locales : config.language;
      return originalLocaleCompare.call(this, that, effectiveLocales, options);
    }, originalLocaleCompare, 'localeCompare');
  }

  // 11. Spoof Date.prototype.toLocaleString / toLocaleDateString / toLocaleTimeString (avoid double-wrapping)
  if (targetWindow.Date && targetWindow.Date.prototype) {
    const dProto = targetWindow.Date.prototype;
    for (const name of ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']) {
      const original = dProto[name];
      if (isSpoofedFunction(original)) continue;
      dProto[name] = makeNativeFunction(function(this: any, locales?: any, options?: any) {
        const effectiveLocales = locales !== undefined ? locales : config.language;
        return original.call(this, effectiveLocales, options);
      }, original, name);
    }
  }
}
