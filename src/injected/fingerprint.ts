import type { InjectedFingerprintConfig } from '../shared/types';
import { makeNativeFunction, createNativeGetter } from './utils';

const patchedFingerprintWindows = new WeakSet<object>();
const perturbedAudioArrays = new WeakSet<Float32Array>();

export function mix32(seed: number, a: number, b = 0): number {
  let value = (seed ^ Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca6b)) >>> 0;
  value ^= value >>> 16;
  value = Math.imul(value, 0x7feb352d);
  value ^= value >>> 15;
  value = Math.imul(value, 0x846ca68b);
  return (value ^ (value >>> 16)) >>> 0;
}

export function perturbRgbaEdgePixels(data: Uint8ClampedArray | Uint8Array, width: number, height: number, siteSeed: number): boolean {
  let changed = false;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const offset = (y * width + x) * 4;
    if (offset + 3 >= data.length || data[offset + 3] === 0) continue;
    const r = data[offset], g = data[offset + 1], blue = data[offset + 2], alpha = data[offset + 3];
    let edge = false;
    for (const [nx, ny] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
      const neighbor = (ny * width + nx) * 4;
      if (data[neighbor] !== r || data[neighbor + 1] !== g || data[neighbor + 2] !== blue || data[neighbor + 3] !== alpha) { edge = true; break; }
    }
    if (!edge || (mix32(siteSeed, y * width + x, (r << 16) | (g << 8) | blue) & 7) !== 0) continue;
    const direction = mix32(siteSeed, y * width + x, 0x51ed270b) & 8 ? 1 : -1;
    data[offset + 2] = blue === 0 ? 1 : blue === 255 ? 254 : blue + direction;
    changed = true;
  }
  return changed;
}

function deterministicId(seed: number, value: string): string {
  let output = '';
  for (let block = 0; block < 8; block++) output += mix32(seed, block, hashId(value)).toString(16).padStart(8, '0');
  return output;
}
function hashId(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) hash = Math.imul(hash ^ value.charCodeAt(index), 0x01000193);
  return hash >>> 0;
}

export function installFingerprintSpoof(config: InjectedFingerprintConfig, targetWindow: any = typeof window !== 'undefined' ? window : globalThis): void {
  if (!config || !config.enabled || !targetWindow || patchedFingerprintWindows.has(targetWindow)) return;
  patchedFingerprintWindows.add(targetWindow);
  const seed = config.siteSeed >>> 0;
  const safePatch = (fn: () => void) => { try { fn(); } catch {} };
  if (config.hardwareSpoof) {
    const cores = [4, 8, 12, 16][(config.siteSeed >>> 0) % 4];
    const memory = [4, 8][((config.siteSeed >>> 2) % 2)];
    const navProto = targetWindow.Navigator?.prototype;
    safePatch(() => {
      const descriptor = Object.getOwnPropertyDescriptor(navProto, 'hardwareConcurrency');
      Object.defineProperty(navProto, 'hardwareConcurrency', { configurable: true, enumerable: descriptor?.enumerable ?? true, get: createNativeGetter('hardwareConcurrency', () => cores, descriptor?.get) as any });
    });
    safePatch(() => {
      const descriptor = Object.getOwnPropertyDescriptor(navProto, 'deviceMemory') || Object.getOwnPropertyDescriptor(targetWindow.navigator, 'deviceMemory');
      if (descriptor || 'deviceMemory' in targetWindow.navigator) Object.defineProperty(navProto, 'deviceMemory', { configurable: true, enumerable: descriptor?.enumerable ?? true, get: createNativeGetter('deviceMemory', () => memory, descriptor?.get) as any });
    });
    const proto = targetWindow.MediaDevices?.prototype;
    const original = proto?.enumerateDevices;
    if (original) safePatch(() => { proto.enumerateDevices = makeNativeFunction(function(this: any, ...args: any[]) {
      const pendingDevices = original.apply(this, args);
      return pendingDevices.then((devices: any[]) => devices.map(device => {
        const clone = Object.create(Object.getPrototypeOf(device));
        for (const key of ['kind', 'label', 'deviceId', 'groupId']) {
          let value = device[key];
          if (key === 'deviceId' && value && value !== 'default' && value !== 'communications') value = deterministicId(seed, value);
          if (key === 'groupId' && value) value = deterministicId(seed, value);
          try { Object.defineProperty(clone, key, { configurable: true, enumerable: true, value }); } catch {}
        }
        return clone;
      }));
    }, original, 'enumerateDevices'); });
  }

  const orig2dGetImageData = targetWindow.CanvasRenderingContext2D?.prototype?.getImageData;
  const scratchCanvas = (source: any): any | null => {
    if (!source || source.width <= 0 || source.height <= 0 || source.width > 4096 || source.height > 4096 || !targetWindow.document?.createElement) return null;
    try {
      const scratch = targetWindow.document.createElement('canvas'); scratch.width = source.width; scratch.height = source.height;
      const context = scratch.getContext('2d'); if (!context) return null;
      context.drawImage(source, 0, 0);
      const image = orig2dGetImageData.call(context, 0, 0, source.width, source.height);
      if (!perturbRgbaEdgePixels(image.data, source.width, source.height, seed)) return null;
      context.putImageData(image, 0, 0); return scratch;
    } catch { return null; }
  };
  const hookPixels = (proto: any) => {
    const original = proto?.getImageData;
    if (!original) return;
    safePatch(() => { proto.getImageData = makeNativeFunction(function(this: any, ...args: any[]) {
      const image = original.apply(this, args);
      perturbRgbaEdgePixels(image.data, image.width, image.height, seed);
      return image;
    }, original, 'getImageData'); });
  };
  if (config.canvasNoise) {
    hookPixels(targetWindow.CanvasRenderingContext2D?.prototype);
    hookPixels(targetWindow.OffscreenCanvasRenderingContext2D?.prototype);
    const hookExport = (proto: any, name: string, isOffscreen = false) => {
      const original = proto?.[name]; if (!original) return;
      safePatch(() => { proto[name] = makeNativeFunction(function(this: any, ...args: any[]) {
        const valid = isOffscreen ? this instanceof targetWindow.OffscreenCanvas : this instanceof targetWindow.HTMLCanvasElement;
        if (!valid) return original.apply(this, args);
        const scratch = scratchCanvas(this);
        return original.apply(scratch || this, args);
      }, original, name); });
    };
    hookExport(targetWindow.HTMLCanvasElement?.prototype, 'toDataURL');
    hookExport(targetWindow.HTMLCanvasElement?.prototype, 'toBlob');
    hookExport(targetWindow.OffscreenCanvas?.prototype, 'convertToBlob', true);
  }
  if (config.webglNoise) for (const proto of [targetWindow.WebGLRenderingContext?.prototype, targetWindow.WebGL2RenderingContext?.prototype]) {
    const original = proto?.readPixels; if (!original) continue;
    safePatch(() => { proto.readPixels = makeNativeFunction(function(this: any, ...args: any[]) {
      const result = original.apply(this, args);
      if (args[4] === 0x1908 && args[5] === 0x1401 && (args[6] instanceof Uint8Array || args[6] instanceof Uint8ClampedArray) && args[2] > 0 && args[3] > 0) perturbRgbaEdgePixels(args[6], args[2], args[3], seed ^ 0x5bd1e995);
      return result;
    }, original, 'readPixels'); });
  }
  if (config.audioNoise) {
    const bias = (samples: Float32Array, channel: number) => {
      if (!samples || typeof samples !== 'object') return samples;
      if (perturbedAudioArrays.has(samples)) return samples;
      perturbedAudioArrays.add(samples);
      for (let index = 0; index < samples.length; index++) if (samples[index] !== 0) samples[index] += ((mix32(seed, index, channel) >>> 8) / 16777216 - 0.5) * 1e-7;
      return samples;
    };
    const audioProto = targetWindow.AudioBuffer?.prototype;
    if (audioProto?.getChannelData) { const original = audioProto.getChannelData; safePatch(() => { audioProto.getChannelData = makeNativeFunction(function(this: any, channel: number) { return bias(original.call(this, channel), channel); }, original, 'getChannelData'); }); }
    if (audioProto?.copyFromChannel) { const original = audioProto.copyFromChannel; safePatch(() => { audioProto.copyFromChannel = makeNativeFunction(function(this: any, destination: Float32Array, channel: number, ...args: any[]) {
      const result = original.apply(this, [destination, channel, ...args]);
      if (destination instanceof (targetWindow.Float32Array || Float32Array)) {
        const sampleIndex = Math.max(0, Math.trunc(Number(args[0]) || 0));
        for (let index = 0; index < destination.length; index++) if (destination[index] !== 0) destination[index] += ((mix32(seed, sampleIndex + index, channel) >>> 8) / 16777216 - 0.5) * 1e-7;
      }
      return result;
    }, original, 'copyFromChannel'); }); }
    const analyserProto = targetWindow.AnalyserNode?.prototype;
    if (analyserProto?.getFloatFrequencyData) { const original = analyserProto.getFloatFrequencyData; safePatch(() => { analyserProto.getFloatFrequencyData = makeNativeFunction(function(this: any, data: Float32Array) { const result = original.call(this, data); for (let index = 0; index < data.length; index++) if (Number.isFinite(data[index]) && data[index] !== 0) data[index] += ((mix32(seed, index, 0x414e) >>> 8) / 16777216 - 0.5) * 1e-5; return result; }, original, 'getFloatFrequencyData'); }); }
  }
}
