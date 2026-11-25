import type { CanvasConfig } from '../shared/types';
import { makeNativeFunction } from './utils';

const FONT_SIZE_PATTERN =
  /(?:^|\s)(?:xx-small|x-small|small|medium|large|x-large|xx-large|xxx-large|larger|smaller|(?:\d*\.)?\d+(?:px|pt|pc|in|cm|mm|q|em|rem|ex|ch|lh|rlh|vw|vh|vmin|vmax|%))(?:\/(?:normal|[\d.]+(?:px|pt|pc|in|cm|mm|q|em|rem|ex|ch|lh|rlh|vw|vh|vmin|vmax|%)?))?(?=\s|$)/i;

function normalizeFontFamily(family: string): string {
  const trimmed = family.trim();
  const unquoted = trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
    ? trimmed.slice(1, -1)
    : trimmed;

  return unquoted.replace(/\s+/g, ' ').toLowerCase();
}

function fontFamilyKey(family: string): string {
  return normalizeFontFamily(family).replace(/\s+/g, '');
}

function splitFontFamilies(familyList: string): string[] {
  const families: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (const char of familyList) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }

    if (char === '\\') {
      current += char;
      escaped = true;
      continue;
    }

    if ((char === '"' || char === "'") && !quote) {
      quote = char;
      current += char;
      continue;
    }

    if (quote && char === quote) {
      quote = null;
      current += char;
      continue;
    }

    if (char === ',' && !quote) {
      const family = current.trim();
      if (family) {
        families.push(family);
      }
      current = '';
      continue;
    }

    current += char;
  }

  const family = current.trim();
  if (family) {
    families.push(family);
  }

  return families;
}

function getFallbackFont(font: string, targetFontKeys: Set<string>): string | null {
  const sizeMatch = font.match(FONT_SIZE_PATTERN);
  if (!sizeMatch || sizeMatch.index === undefined) {
    return null;
  }

  const familyStart = sizeMatch.index + sizeMatch[0].length;
  const prefix = font.slice(0, familyStart).trim();
  const families = splitFontFamilies(font.slice(familyStart).trim());
  if (families.length === 0) {
    return null;
  }

  const fallbackFamilies = families.filter((family) => !targetFontKeys.has(fontFamilyKey(family)));
  if (fallbackFamilies.length === families.length) {
    return null;
  }

  return `${prefix} ${fallbackFamilies.length > 0 ? fallbackFamilies.join(', ') : 'monospace'}`;
}

const activeTargetFontKeys = new Set<string>();
const patchedCanvasWindows = new WeakSet<any>();

export function setupCanvasSpoofing(
  config: CanvasConfig,
  targetWindow: any = typeof window !== 'undefined' ? window : globalThis
) {
  activeTargetFontKeys.clear();
  if (config?.enabled && config?.spoofFonts && Array.isArray(config.targetFonts)) {
    for (const font of config.targetFonts) {
      activeTargetFontKeys.add(fontFamilyKey(font));
    }
  }

  // Only expose masked font keys on extension diagnostic pages; never pollute regular web globals.
  try {
    const protocol = targetWindow?.location?.protocol;
    if (protocol === 'chrome-extension:' || protocol === 'moz-extension:' || protocol === 'extension:') {
      (targetWindow as any).__vm_masked_fonts = activeTargetFontKeys;
    }
  } catch {}

  if (!config?.enabled || !config?.spoofFonts) {
    return;
  }

  if (!targetWindow || patchedCanvasWindows.has(targetWindow)) {
    return;
  }
  patchedCanvasWindows.add(targetWindow);

  const patchContextProto = (proto: any) => {
    if (!proto || typeof proto.measureText !== 'function') return;
    const originalMeasureText = proto.measureText;

    const measureTextWrapper = function measureText(this: any, text: string): TextMetrics {
      if (this && typeof this.font === 'string' && activeTargetFontKeys.size > 0) {
        const fallbackFont = getFallbackFont(this.font, activeTargetFontKeys);
        if (fallbackFont) {
          const originalFont = this.font;
          this.font = fallbackFont;
          try {
            return originalMeasureText.call(this, text);
          } finally {
            this.font = originalFont;
          }
        }
      }
      return originalMeasureText.call(this, text);
    };

    proto.measureText = makeNativeFunction(measureTextWrapper, originalMeasureText, 'measureText');
  };

  patchContextProto(targetWindow.CanvasRenderingContext2D?.prototype);
  patchContextProto(targetWindow.OffscreenCanvasRenderingContext2D?.prototype);

  const targetFontSetProto = targetWindow.FontFaceSet?.prototype;
  const targetDocFonts = targetWindow.document?.fonts;

  const fontCheckTarget = (targetFontSetProto && typeof targetFontSetProto.check === 'function')
    ? targetFontSetProto
    : (targetDocFonts && typeof targetDocFonts.check === 'function' ? targetDocFonts : null);

  if (fontCheckTarget) {
    const originalCheck = fontCheckTarget.check;
    const wrappedCheck = function check(this: any, font: string, text?: string): boolean {
      if (activeTargetFontKeys.size > 0 && font && typeof font === 'string') {
        const parsedFallback = getFallbackFont(font, activeTargetFontKeys);
        if (parsedFallback) {
          if (
            this !== targetWindow.document?.fonts &&
            !(targetWindow.FontFaceSet && this instanceof targetWindow.FontFaceSet)
          ) {
            return arguments.length >= 2
              ? originalCheck.call(this, font, text)
              : originalCheck.call(this, font);
          }
          return false;
        }
      }
      return arguments.length >= 2
        ? originalCheck.call(this, font, text)
        : originalCheck.call(this, font);
    };
    fontCheckTarget.check = makeNativeFunction(wrappedCheck, originalCheck, 'check');
  }

  const fontForEachTarget = (targetFontSetProto && typeof targetFontSetProto.forEach === 'function')
    ? targetFontSetProto
    : (targetDocFonts && typeof targetDocFonts.forEach === 'function' ? targetDocFonts : null);

  if (fontForEachTarget) {
    const originalForEach = fontForEachTarget.forEach;
    const wrappedForEach = function forEach(this: any, callback: any, thisArg?: any) {
      if (typeof callback === 'function' && activeTargetFontKeys.size > 0) {
        const wrappedCallback = function(this: any, fontFace: any, ...rest: any[]) {
          if (fontFace && fontFace.family && activeTargetFontKeys.has(fontFamilyKey(fontFace.family))) {
            return;
          }
          return callback.call(this, fontFace, ...rest);
        };
        return arguments.length >= 2
          ? originalForEach.call(this, wrappedCallback, thisArg)
          : originalForEach.call(this, wrappedCallback);
      }
      return arguments.length >= 2
        ? originalForEach.call(this, callback, thisArg)
        : originalForEach.call(this, callback);
    };
    fontForEachTarget.forEach = makeNativeFunction(wrappedForEach, originalForEach, 'forEach');
  }
}
