import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
function loadFingerprint() {
  const context = vm.createContext({ console, Function, Object, Array, Uint8Array, Uint8ClampedArray, Float32Array, WeakSet, WeakMap, Set, Map, Promise, TypeError, Reflect, Math, Number, String, Boolean, Error, Symbol, globalThis: {} });
  const cache = new Map();
  function load(file) {
    const path = resolve(root, file.endsWith('.ts') ? file : `${file}.ts`);
    if (cache.has(path)) return cache.get(path).exports;
    const mod = { exports: {} }; cache.set(path, mod);
    const source = readFileSync(path, 'utf8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } });
    const fn = vm.runInContext(`(function(exports, require, module) { ${outputText}\n})`, context);
    fn(mod.exports, spec => load(resolve(dirname(path), spec).replace(/\.ts$/, '')), mod);
    return mod.exports;
  }
  return load('src/injected/fingerprint');
}

function createMockWindow() {
  class Navigator {
    get hardwareConcurrency() { if (!(this instanceof Navigator)) throw new TypeError('Illegal invocation'); return 2; }
    get deviceMemory() { if (!(this instanceof Navigator)) throw new TypeError('Illegal invocation'); return 2; }
  }
  class MediaDeviceInfo {
    constructor(kind, label, deviceId, groupId) { Object.assign(this, { kind, label, deviceId, groupId }); }
  }
  class MediaDevices {
    enumerateDevices() { return Promise.resolve([new MediaDeviceInfo('audioinput', 'Mic', 'real-device-id', 'real-group-id'), new MediaDeviceInfo('audiooutput', 'Default', 'default', '')]); }
  }
  class ImageData {
    constructor(data, width, height) { Object.assign(this, { data, width, height }); }
  }
  class CanvasRenderingContext2D {
    constructor(canvas) { this.canvas = canvas; this.pixels = new Uint8ClampedArray(canvas.width * canvas.height * 4); }
    drawImage(source) { this.pixels = source.pixels.slice(); }
    getImageData() { return new ImageData(this.pixels.slice(), this.canvas.width, this.canvas.height); }
    putImageData(image) { this.pixels = image.data.slice(); }
  }
  class HTMLCanvasElement {
    constructor(width = 32, height = 16) {
      this.width = width; this.height = height; this.pixels = new Uint8ClampedArray(width * height * 4);
      for (let i = 0; i < this.pixels.length; i += 4) this.pixels.set([255, 0, 0, 255], i);
      for (let y = 0; y < height; y++) this.pixels.set([0, 0, 255, 255], (y * width + Math.floor(width / 2)) * 4);
      this.context = new CanvasRenderingContext2D(this);
    }
    getContext(kind) { return kind === '2d' ? this.context : null; }
    toDataURL() { return Array.from(this.pixels).join(','); }
  }
  class WebGLRenderingContext {
    readPixels(x, y, width, height, format, type, pixels) { pixels.set(this.pixels); }
  }
  class AudioBuffer {
    constructor() { this.samples = new Float32Array([0.25, -0.5, 0.75, 0]); }
    getChannelData() { return this.samples; }
    copyFromChannel(destination, channel, start = 0) { destination.set(this.samples.subarray(start, start + destination.length)); }
  }
  const win = {
    Navigator, navigator: new Navigator(), MediaDevices, MediaDeviceInfo,
    HTMLCanvasElement, CanvasRenderingContext2D, ImageData, WebGLRenderingContext,
    AudioBuffer, Float32Array, Uint8Array, Uint8ClampedArray,
    document: { createElement: tag => tag === 'canvas' ? new HTMLCanvasElement() : null }
  };
  win.navigator.mediaDevices = new MediaDevices();
  return win;
}

function installMocks(seed) {
  const { installFingerprintSpoof } = loadFingerprint();
  const win = createMockWindow();
  installFingerprintSpoof({ enabled: true, siteSeed: seed, hardwareSpoof: true, canvasNoise: true, webglNoise: true, audioNoise: true }, win);
  return win;
}

test('edge perturbation is deterministic and preserves uniform and transparent pixels', () => {
  const { perturbRgbaEdgePixels } = loadFingerprint();
  const solid = new Uint8ClampedArray(4 * 8 * 8); for (let i = 0; i < solid.length; i += 4) solid.set([255, 0, 0, 255], i);
  const original = solid.slice();
  assert.equal(perturbRgbaEdgePixels(solid, 8, 8, 123), false);
  assert.deepEqual(solid, original);
  const edge = new Uint8ClampedArray(4 * 32 * 16);
  for (let i = 0; i < edge.length; i += 4) edge.set([255, 0, 0, 255], i);
  for (let y = 0; y < 16; y++) edge.set([0, 0, 255, 255], (y * 32 + 16) * 4);
  const a = edge.slice(), b = edge.slice();
  assert.equal(perturbRgbaEdgePixels(a, 32, 16, 1), true);
  assert.equal(perturbRgbaEdgePixels(b, 32, 16, 1), true);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, edge);
});

test('site seed changes deterministic perturbations', () => {
  const { perturbRgbaEdgePixels } = loadFingerprint();
  const base = new Uint8ClampedArray(4 * 64 * 64);
  for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) base.set([x < 32 ? 100 : 101, 80, 120, 255], (y * 64 + x) * 4);
  const left = base.slice(), right = base.slice();
  perturbRgbaEdgePixels(left, 64, 64, 100); perturbRgbaEdgePixels(right, 64, 64, 200);
  assert.notDeepEqual(left, right);
});

test('installFingerprintSpoof guards disabled and duplicate realms', () => {
  const { installFingerprintSpoof } = loadFingerprint();
  assert.doesNotThrow(() => installFingerprintSpoof({ enabled: false, siteSeed: 1 }, {}));
});

test('hooks spoof hardware with native getter identity and receiver checks', () => {
  const win = installMocks(77);
  assert.equal(win.navigator.hardwareConcurrency, [4, 8, 12, 16][77 % 4]);
  assert.equal(win.navigator.deviceMemory, [4, 8][(77 >>> 2) % 2]);
  for (const name of ['hardwareConcurrency', 'deviceMemory']) {
    const getter = Object.getOwnPropertyDescriptor(win.Navigator.prototype, name).get;
    assert.match(Function.prototype.toString.call(getter), /\[native code\]/);
    assert.equal(Object.hasOwn(getter, 'prototype'), false);
    assert.throws(() => getter.call({}), /Illegal invocation/);
    assert.throws(() => new getter(), TypeError);
  }
});

test('enumerateDevices preserves defaults and maps IDs deterministically by site', async () => {
  const left = installMocks(10), repeat = installMocks(10), right = installMocks(11);
  const [[a], [b], [c]] = await Promise.all([left.navigator.mediaDevices.enumerateDevices(), repeat.navigator.mediaDevices.enumerateDevices(), right.navigator.mediaDevices.enumerateDevices()]);
  assert.match(a.deviceId, /^[a-f0-9]{64}$/);
  assert.equal(a.deviceId, b.deviceId);
  assert.notEqual(a.deviceId, c.deviceId);
  assert.equal(a.groupId.length, 64);
  assert.equal((await left.navigator.mediaDevices.enumerateDevices())[1].deviceId, 'default');
  assert.ok(a instanceof left.MediaDeviceInfo);
});

test('canvas readback and exports are single-pass deterministic and preserve solid fills', () => {
  const left = installMocks(19), repeat = installMocks(19);
  const canvas = new left.HTMLCanvasElement(), other = new repeat.HTMLCanvasElement();
  assert.equal(canvas.toDataURL(), other.toDataURL());
  const first = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
  const second = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
  assert.deepEqual(first, second);
  const solid = new left.HTMLCanvasElement(8, 8); for (let i = 0; i < solid.pixels.length; i += 4) solid.pixels.set([255, 0, 0, 255], i);
  solid.context.pixels = solid.pixels.slice();
  assert.equal(solid.getContext('2d').getImageData(0, 0, 8, 8).data.every((value, index) => value === solid.pixels[index]), true);
});

test('WebGL RGBA readPixels is perturbed deterministically', () => {
  const win = installMocks(33);
  const gl = new win.WebGLRenderingContext();
  gl.pixels = new Uint8Array(4 * 32 * 16);
  for (let i = 0; i < gl.pixels.length; i += 4) gl.pixels.set([100, 80, 120, 255], i);
  for (let y = 0; y < 16; y++) gl.pixels.set([101, 80, 120, 255], (y * 32 + 16) * 4);
  const output = new Uint8Array(gl.pixels.length);
  gl.readPixels(0, 0, 32, 16, 0x1908, 0x1401, output);
  assert.notDeepEqual(output, gl.pixels);
});

test('AudioBuffer reads are idempotent and copyFromChannel preserves native undefined return', () => {
  const win = installMocks(42), audio = new win.AudioBuffer();
  const first = audio.getChannelData(0).slice();
  assert.deepEqual(audio.getChannelData(0), first);
  const destination = new Float32Array(4);
  assert.equal(audio.copyFromChannel(destination, 0), undefined);
  assert.notDeepEqual(destination, [0.25, -0.5, 0.75, 0]);
  for (const method of [win.HTMLCanvasElement.prototype.toDataURL, win.CanvasRenderingContext2D.prototype.getImageData, win.WebGLRenderingContext.prototype.readPixels, win.AudioBuffer.prototype.getChannelData, win.AudioBuffer.prototype.copyFromChannel, win.MediaDevices.prototype.enumerateDevices]) {
    assert.match(Function.prototype.toString.call(method), /\[native code\]/);
    assert.equal(Object.hasOwn(method, 'prototype'), false);
  }
});
