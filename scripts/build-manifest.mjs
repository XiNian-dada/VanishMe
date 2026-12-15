export function buildManifest(manifest, target = 'chrome') {
  const result = structuredClone(manifest);
  if (target === 'firefox') {
    result.background = { scripts: ['background/service-worker.js'], type: 'module' };
    result.permissions = result.permissions.filter(permission => permission !== 'userScripts');
    result.browser_specific_settings = {
      gecko: {
        id: 'vanishme@xinian-dada.github.io',
        strict_min_version: '128.0',
        data_collection_permissions: {
          required: ['none']
        }
      }
    };
  }
  return result;
}
