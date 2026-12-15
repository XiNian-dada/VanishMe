import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { buildManifest } from '../scripts/build-manifest.mjs';

const root = resolve(import.meta.dirname, '..');
const original = JSON.parse(readFileSync(resolve(root, 'manifest.json'), 'utf8'));

test('dual builds contain deterministic manifests and every referenced artifact', () => {
  execFileSync('npm', ['run', 'build:all'], { cwd: root, stdio: 'pipe' });
  for (const target of ['chrome', 'firefox']) {
    const directory = resolve(root, target === 'firefox' ? 'dist-firefox' : 'dist');
    const manifest = JSON.parse(readFileSync(resolve(directory, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest, buildManifest(original, target));
    assert.equal('web_accessible_resources' in manifest, false);
    for (const permission of ['proxy', 'scripting', 'privacy', 'declarativeNetRequest']) assert.ok(manifest.permissions.includes(permission));
    if (target === 'chrome') {
      assert.deepEqual(manifest, original);
      assert.ok(manifest.background.service_worker);
      assert.ok(manifest.permissions.includes('userScripts'));
      assert.equal('browser_specific_settings' in manifest, false);
    } else {
      assert.deepEqual(manifest.background, { scripts: ['background/service-worker.js'], type: 'module' });
      assert.equal('service_worker' in manifest.background, false);
      assert.equal(manifest.permissions.includes('userScripts'), false);
      assert.deepEqual(manifest.browser_specific_settings.gecko, {
        id: 'vanishme@xinian-dada.github.io',
        strict_min_version: '128.0',
        data_collection_permissions: { required: ['none'] }
      });
    }
    const files = [
      ...Object.values(manifest.icons), ...Object.values(manifest.action.default_icon),
      manifest.action.default_popup, manifest.options_page,
      ...(manifest.background.scripts || [manifest.background.service_worker]),
      ...manifest.content_scripts.flatMap(script => [...(script.js || []), ...(script.css || [])]),
      'injected/injected.js', 'leak-test/leak-test.html', 'leak-test/leak-test.js', 'leak-test/native-snapshot.js'
    ];
    for (const file of files) assert.ok(statSync(resolve(directory, file)).size > 0, `${target}: ${file}`);
  }
});
