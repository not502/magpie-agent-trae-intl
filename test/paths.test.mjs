// src/paths.mjs — path resolution, product identity guards and install
// discovery. Temporary directories only; no real installation is read.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ensureConfigDir,
  readProduct,
  resolveAppDir,
  resolvePaths,
} from '../src/paths.mjs';
import { ENV } from '../src/constants.mjs';
import { createTempDir, exists, writeJson } from './helpers/temp.mjs';

/** @param {string} code */
function throwsCode(code) {
  return (error) => {
    assert.equal(error.code, code);
    return true;
  };
}

test('resolvePaths includes verified-builds.json under the fixed config dir', (t) => {
  const home = createTempDir(t, 'paths-home');
  const paths = resolvePaths({ USERPROFILE: home, HOME: home });
  assert.equal(paths.home, home);
  assert.equal(paths.configDir, path.join(home, '.config', 'magpie-trae-intl'));
  assert.equal(paths.verifiedBuilds, path.join(home, '.config', 'magpie-trae-intl', 'verified-builds.json'));
  assert.equal(paths.connection, path.join(home, '.config', 'magpie-trae-intl', 'connection.json'));
  assert.equal(paths.state, path.join(home, '.config', 'magpie-trae-intl', 'managed-models.json'));
  assert.equal(paths.credential, path.join(home, '.config', 'magpie-trae-intl', 'local-credential.json'));
  assert.equal(paths.lock, path.join(home, '.config', 'magpie-trae-intl', 'model-sync.lock'));
  assert.equal(paths.status, path.join(home, '.config', 'magpie-trae-intl', 'sync-status.json'));

  assert.equal(ensureConfigDir(paths), paths.configDir);
  assert.equal(exists(paths.configDir), true);
});

test('readProduct accepts a missing or international applicationName', (t) => {
  const dir = createTempDir(t, 'product-ok');
  writeJson(path.join(dir, 'product.json'), {
    providerCode: 'i18n',
    packageType: 'TRAE_I18N',
    appVersion: '3.6.99',
  });
  const omitted = readProduct(dir);
  assert.equal(omitted.appVersion, '3.6.99');
  assert.equal(omitted.providerCode, 'i18n');
  assert.equal(omitted.packageType, 'TRAE_I18N');

  writeJson(path.join(dir, 'product.json'), {
    applicationName: 'trae',
    providerCode: 'i18n',
    packageType: 'TRAE_I18N',
    appVersion: '3.6.99',
  });
  assert.equal(readProduct(dir).appVersion, '3.6.99');

  writeJson(path.join(dir, 'product.json'), {
    applicationName: 'Trae',
    providerCode: 'i18n',
    appVersion: '3.6.99',
  });
  assert.equal(readProduct(dir).appVersion, '3.6.99');
});

test('readProduct rejects a present non-trae applicationName as not international', (t) => {
  const dir = createTempDir(t, 'product-cn');
  for (const applicationName of ['trae-cn', 'other-app', '', 42]) {
    writeJson(path.join(dir, 'product.json'), {
      applicationName,
      providerCode: 'i18n',
      packageType: 'TRAE_I18N',
      appVersion: '3.6.38',
    });
    assert.throws(() => readProduct(dir), throwsCode('trae_product_not_international'), String(applicationName));
  }
});

test('readProduct keeps provider/package/version failures closed', (t) => {
  const dir = createTempDir(t, 'product-bad');
  const file = path.join(dir, 'product.json');
  writeJson(file, { providerCode: 'cn', appVersion: '3.6.38' });
  assert.throws(() => readProduct(dir), throwsCode('trae_product_not_international'));
  writeJson(file, { providerCode: 'i18n', packageType: 'TRAE_CN', appVersion: '3.6.38' });
  assert.throws(() => readProduct(dir), throwsCode('trae_product_not_international'));
  writeJson(file, { providerCode: 'i18n', packageType: 'TRAE_I18N' });
  assert.throws(() => readProduct(dir), throwsCode('trae_product_unreadable'));
  fs.writeFileSync(file, '{not json');
  assert.throws(() => readProduct(dir), throwsCode('trae_product_unreadable'));
  assert.throws(() => readProduct(path.join(dir, 'missing')), throwsCode('trae_product_unreadable'));
  assert.throws(() => readProduct(''), throwsCode('trae_product_unreadable'));
});

/**
 * Build one temporary install layout accepted by resolveAppDir.
 * @param {import('node:test').TestContext} t
 * @param {Record<string, unknown>} product
 */
function install(t, product) {
  const dir = createTempDir(t, 'paths-install');
  const appDir = path.join(dir, 'resources', 'app');
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'Trae.exe'), 'test-only-exe');
  writeJson(path.join(appDir, 'product.json'), product);
  return { dir, appDir };
}

test('resolveAppDir validates Trae.exe and the product identity', (t) => {
  const good = install(t, {
    applicationName: 'trae',
    providerCode: 'i18n',
    packageType: 'TRAE_I18N',
    appVersion: '3.6.99',
  });
  const env = { [ENV.appOverride]: good.dir };
  const location = resolveAppDir(env, { platform: 'win32', registry: () => [] });
  assert.equal(location.appDir, good.appDir);
  assert.equal(location.exe, path.join(good.dir, 'Trae.exe'));
  assert.equal(location.source, 'env');
  assert.deepEqual(location.rejected, []);

  // A candidate without Trae.exe is rejected.
  const noExe = createTempDir(t, 'paths-no-exe');
  const noExeApp = path.join(noExe, 'resources', 'app');
  fs.mkdirSync(noExeApp, { recursive: true });
  writeJson(path.join(noExeApp, 'product.json'), { providerCode: 'i18n', appVersion: '3.6.99' });
  assert.throws(
    () => resolveAppDir({ [ENV.appOverride]: noExe }, { platform: 'win32', registry: () => [] }),
    throwsCode('trae_installation_unavailable'),
  );

  // A candidate with a non-trae applicationName is rejected as rejected[].
  const cn = install(t, {
    applicationName: 'trae-cn',
    providerCode: 'i18n',
    packageType: 'TRAE_I18N',
    appVersion: '3.6.38',
  });
  assert.throws(
    () => resolveAppDir({ [ENV.appOverride]: cn.dir }, { platform: 'win32', registry: () => [] }),
    throwsCode('trae_installation_unavailable'),
  );

  // A candidate with a corrupt product.json is rejected.
  const broken = install(t, { providerCode: 'i18n', appVersion: '3.6.38' });
  fs.writeFileSync(path.join(broken.appDir, 'product.json'), '{not json');
  assert.throws(
    () => resolveAppDir({ [ENV.appOverride]: broken.dir }, { platform: 'win32', registry: () => [] }),
    throwsCode('trae_installation_unavailable'),
  );

  // Registry and fallback candidates are validated the same way.
  const fallback = resolveAppDir(
    { LOCALAPPDATA: path.dirname(path.dirname(path.dirname(good.dir))) },
    { platform: 'win32', registry: () => [good.dir] },
  );
  assert.equal(fallback.appDir, good.appDir);
  assert.equal(fallback.source, 'registry');

  assert.throws(
    () => resolveAppDir({}, { platform: 'darwin', registry: () => [] }),
    throwsCode('trae_platform_unsupported'),
  );
});
