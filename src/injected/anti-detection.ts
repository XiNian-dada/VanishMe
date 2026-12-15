import { isSpoofedFunction, makeNativeFunction } from './utils';

const patchedAntiDetectWindows = new WeakSet<any>();

// Anti-detection measures to hide spoofing from fingerprint detection
export function installAntiDetection(
  targetWindow: any = typeof window !== 'undefined' ? window : globalThis
): void {
  if (!targetWindow || patchedAntiDetectWindows.has(targetWindow)) return;
  patchedAntiDetectWindows.add(targetWindow);

  const TargetFunction = targetWindow.Function || Function;
  const TargetError = targetWindow.Error || Error;
  const TargetTypeError = targetWindow.TypeError || TypeError;
  const targetFnProto = TargetFunction?.prototype;

  // Hook Function.prototype.toString via a Proxy-backed native wrapper so cross-realm checks also see [native code]
  if (targetFnProto && typeof targetFnProto.toString === 'function') {
    try {
      const originalToString = targetFnProto.toString;
      let proxiedToString: any = null;

      const toStringHolder = {
        toString(this: any) {
          if (typeof this !== 'function') {
            throw new TargetTypeError("Function.prototype.toString requires that 'this' be a Function");
          }

          if (this === proxiedToString || this === customToString || this === targetFnProto.toString) {
            return 'function toString() { [native code] }';
          }

          if (isSpoofedFunction(this)) {
            const funcName = this.name || '';
            return `function ${funcName}() { [native code] }`;
          }

          const funcName = this.name;
          if (funcName) {
            if (funcName.startsWith('get ')) {
              const prop = funcName.slice(4);
              if (['language', 'languages', 'state', 'stack', 'contentWindow', 'userLanguage', 'browserLanguage'].includes(prop)) {
                return `function get ${prop}() { [native code] }`;
              }
            }
            if ([
              'getTimezoneOffset',
              'getCurrentPosition',
              'watchPosition',
              'clearWatch',
              'resolvedOptions',
              'createElement',
              'query'
            ].includes(funcName)) {
              return `function ${funcName}() { [native code] }`;
            }
          }

          return originalToString.call(this);
        }
      };
      const customToString = toStringHolder.toString;
      proxiedToString = makeNativeFunction(customToString, originalToString, 'toString');

      targetFnProto.toString = proxiedToString;
    } catch (e) {
      console.warn('VanishMe: Failed to hook Function.prototype.toString:', e);
    }
  }

  // Prevent Error.stack inspection for detecting extension files (CreepJS & Commercial WAFs)
  const cleanStackString = (str: any): string => {
    if (typeof str !== 'string') return str;
    return str
      .replace(/(?:chrome-extension|moz-extension|safari-web-extension|extension|ms-browser-extension):\/\/[^\s\n\)]+/g, 'native')
      .replace(/injected\.js/g, 'native')
      .replace(/VanishMe[^\s\n\)]*/g, '');
  };

  // 1. Hook V8 Error.prepareStackTrace
  try {
    const originalPrepare = TargetError.prepareStackTrace;
    const cleanPrepare = function(error: Error, structuredStackTrace: any[]) {
      if (typeof originalPrepare === 'function') {
        const raw = originalPrepare(error, structuredStackTrace);
        return cleanStackString(raw);
      }
      const stack = [error.name + ': ' + error.message];
      for (const frame of structuredStackTrace) {
        const fnName = frame.getFunctionName?.() || frame.getMethodName?.() || '';
        let file = frame.getFileName?.() || '';
        file = cleanStackString(file);
        const line = frame.getLineNumber?.();
        const col = frame.getColumnNumber?.();
        stack.push(`    at ${fnName ? fnName + ' ' : ''}(${file}${line ? ':' + line : ''}${col ? ':' + col : ''})`);
      }
      return stack.join('\n');
    };
    TargetError.prepareStackTrace = cleanPrepare;
  } catch {}

  // 2. Hook V8 Error.captureStackTrace
  try {
    const originalCapture = TargetError.captureStackTrace;
    if (typeof originalCapture === 'function') {
      const cleanCapture = function(this: any, target: any, ctor?: any) {
        originalCapture.call(this, target, ctor);
        if (target && target.stack) {
          target.stack = cleanStackString(target.stack);
        }
      };
      TargetError.captureStackTrace = makeNativeFunction(cleanCapture, originalCapture, 'captureStackTrace');
    }
  } catch {}

  // 3. Hook Error.prototype.stack getter cleanly (Safari / Firefox / Chromium fallback)
  try {
    const targetErrProto = TargetError?.prototype;
    const originalStackDesc = targetErrProto ? Object.getOwnPropertyDescriptor(targetErrProto, 'stack') : undefined;
    if (originalStackDesc && originalStackDesc.get) {
      const originalStackGetter = originalStackDesc.get;
      const cleanStackGetter = function(this: any) {
        return cleanStackString(originalStackGetter.call(this));
      };

      Object.defineProperty(targetErrProto, 'stack', {
        get: makeNativeFunction(
          Object.getOwnPropertyDescriptor({
            get stack() {
              return cleanStackGetter.call(this);
            }
          }, 'stack')!.get!,
          originalStackGetter,
          'get stack'
        ) as any,
        configurable: true
      });
    }
  } catch (e) {
    console.warn('VanishMe: Failed to hook Error.stack:', e);
  }
}
