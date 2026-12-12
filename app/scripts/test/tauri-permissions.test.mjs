// Copyright (C) 2026 R-IDE contributors.
// SPDX-License-Identifier: MIT

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const appDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tauriDirectory = path.join(appDirectory, 'applications', 'tauri', 'src-tauri');
const productDirectory = path.join(appDirectory, 'theia-extensions', 'product', 'src', 'browser');
const require = createRequire(import.meta.url);
const {
  assertRequiredRegularFiles,
  assertSymlinkFreeTree,
  canonicalDigest,
  copyRegularTree,
  publishDirectoryAtomic,
  rewriteDesktopHtml,
  validatePackagedProfileAssets,
} = require('../../applications/tauri/copy-build-tree.js');
const { verifyPluginPayload } = require('../../applications/tauri/verify-plugin-payload.js');

test('Tauri production copy retains the previous payload until the selected plugin entries are complete', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ride-tauri-plugin-copy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'plugins');
  const application = path.join(root, 'applications', 'tauri');
  const target = path.join(application, 'resources', 'plugins');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'previous-build'), 'retained');
  for (const script of ['copy-plugins.js', 'copy-build-tree.js', 'verify-plugin-payload.js']) {
    fs.copyFileSync(path.join(path.dirname(tauriDirectory), script), path.join(application, script));
  }

  function writePlugin(publisher, name, entrypoints, command) {
    const extension = path.join(source, `${publisher}.${name}`, 'extension');
    fs.mkdirSync(extension, { recursive: true });
    fs.writeFileSync(path.join(extension, 'package.json'), JSON.stringify({
      publisher,
      name,
      ...entrypoints,
      ...(command ? { contributes: { commands: [{ command }] } } : {}),
    }));
    return extension;
  }

  writePlugin('MS-CEINTL', 'vscode-language-pack-zh-hans');
  const git = writePlugin('vscode', 'git', { main: './main' }, 'git.refresh');
  const gitBase = writePlugin('vscode', 'git-base', { main: './index.js' });
  const markdown = writePlugin('vscode', 'markdown-language-features', {
    main: './main', browser: './browser.js',
  }, 'markdown.showPreview');
  writePlugin('extra', 'optional', { main: './not-downloaded' });

  const copy = () => spawnSync(process.execPath, [path.join(application, 'copy-plugins.js'), '--bundle'], {
    encoding: 'utf8',
    env: { ...process.env, RIDE_COPY_PLUGINS: '0', RIDE_PLUGIN_PROFILE: 'lean', RIDE_PLUGIN_INCLUDE: '', RIDE_PLUGIN_EXCLUDE: '' },
  });
  const incomplete = copy();
  assert.equal(incomplete.status, 1);
  assert.match(incomplete.stderr, /vscode\.git: main entry/);
  assert.match(incomplete.stderr, /vscode\.markdown-language-features: browser entry/);
  assert.equal(fs.readFileSync(path.join(target, 'previous-build'), 'utf8'), 'retained');

  for (const file of [path.join(git, 'main.js'), path.join(gitBase, 'index.js'),
    path.join(markdown, 'main.js'), path.join(markdown, 'browser.js')]) {
    fs.writeFileSync(file, '');
  }
  const complete = copy();
  assert.equal(complete.status, 0, complete.stderr);
  assert.deepEqual(verifyPluginPayload(target), { pluginCount: 4, main: 3, browser: 1 });
  assert.equal(fs.existsSync(path.join(target, 'previous-build')), false);
  fs.rmSync(path.join(target, 'vscode.markdown-language-features'), { recursive: true });
  assert.throws(() => verifyPluginPayload(target), /vscode\.markdown-language-features: required plugin is missing/);
});

function invokedCommands(source) {
  const invokeNames = new Set(['invoke']);
  const coreImportPattern = /import\s*{([^}]*)}\s*from\s*['"]@tauri-apps\/api\/core['"]/g;
  for (const match of source.matchAll(coreImportPattern)) {
    for (const specifier of match[1].split(',')) {
      const invokeImport = /^\s*invoke(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/.exec(specifier);
      if (invokeImport) {
        invokeNames.add(invokeImport[1] ?? 'invoke');
      }
    }
  }

  const commands = [];
  for (const invokeName of invokeNames) {
    const escapedName = invokeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const callPattern = new RegExp(
      `(?<![\\w$])${escapedName}(?:<[^>]+>)?\\s*\\(\\s*['"]([^'"]+)['"]`,
      'g'
    );
    commands.push(...[...source.matchAll(callPattern)].map(match => match[1]));
  }
  return commands;
}

function auditedCommands(sources, expectedCommands) {
  const commands = [...new Set(sources.flatMap(invokedCommands))].sort();
  const expected = new Set(expectedCommands);
  const unauthorized = commands.filter(command => !expected.has(command));
  if (unauthorized.length > 0) {
    throw new Error(`Unaudited Tauri commands: ${unauthorized.join(', ')}`);
  }
  assert.deepEqual(commands, expectedCommands);
  return commands;
}

async function sourceFiles(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      result.push(...await sourceFiles(entryPath));
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      result.push(entryPath);
    }
  }
  return result;
}

function parseCommandPermissions(source) {
  const result = new Map();
  for (const match of source.matchAll(/\[\[permission\]\]([\s\S]*?)(?=\[\[permission\]\]|$)/g)) {
    const block = match[1];
    const identifier = /\bidentifier\s*=\s*"([^"]+)"/.exec(block)?.[1];
    const allow = /\bcommands\.allow\s*=\s*\[([^\]]*)\]/.exec(block)?.[1]
      .match(/"([^"]+)"/g)
      ?.map(value => value.slice(1, -1)) ?? [];
    if (identifier) {
      result.set(identifier, allow);
    }
  }
  return result;
}

test('remote Tauri frontend receives only audited per-command permissions', async () => {
  const frontendSources = await sourceFiles(productDirectory);
  const sources = await Promise.all(frontendSources.map(source => readFile(source, 'utf8')));
  const commands = auditedCommands(sources, [
    'ride_frontend_ready',
    'ride_performance_snapshot',
    'ride_plugin_directories',
    'ride_record_startup_diagnostic',
    'ride_record_startup_milestone',
    'ride_set_macos_glass_theme',
    'ride_show_main_menu',
    'ride_smoke_complete',
    'ride_smoke_plan',
    'ride_smoke_record_step',
    'ride_start_window_drag',
    'ride_window_control'
  ]);

  const permissionSource = await readFile(path.join(tauriDirectory, 'permissions', 'ride-frontend.toml'), 'utf8');
  const permissions = parseCommandPermissions(permissionSource);
  const expectedIdentifiers = commands.map(command => `allow-${command.replaceAll('_', '-')}`);

  assert.deepEqual([...permissions.keys()].sort(), expectedIdentifiers);
  for (const command of commands) {
    const allowedCommands = command === 'ride_record_startup_milestone'
      ? ['ride_record_startup_milestone', 'ride_record_startup_diagnostic']
      : [command];
    assert.deepEqual(permissions.get(`allow-${command.replaceAll('_', '-')}`), allowedCommands);
  }

  const capability = JSON.parse(await readFile(path.join(tauriDirectory, 'capabilities', 'default.json'), 'utf8'));
  assert.deepEqual(capability.windows, ['main', 'theia-secondary-*']);
  assert.equal(capability.local, false);
  assert.deepEqual(capability.remote?.urls, ['http://127.0.0.1:3000']);
  assert.deepEqual(
    capability.permissions.filter(permission => !permission.startsWith('core:event:')).sort(),
    expectedIdentifiers
  );
  assert.deepEqual(
    capability.permissions.filter(permission => permission.startsWith('core:event:')).sort(),
    ['core:event:allow-listen', 'core:event:allow-unlisten']
  );
  assert.equal(capability.permissions.some(permission => /(?:^|:)default$|allow-all/.test(permission)), false);

  const frontendGenerator = await readFile(
    path.join(appDirectory, 'applications', 'tauri', 'copy-frontend.js'),
    'utf8'
  );
  const bootstrapMatch = /const tauriBootstrapScript = `([\s\S]*?)`;\r?\n/.exec(frontendGenerator);
  assert.ok(bootstrapMatch, 'expected the generated local bootstrap source');
  const localBootstrap = bootstrapMatch[1];
  assert.deepEqual(invokedCommands(localBootstrap), []);
  assert.equal(/\blisten\(\s*['"]/.test(localBootstrap), false);
});

test('rejects unauthorized literal commands invoked through an imported alias', () => {
  const aliasedInvokeFixture = `
    import { invoke as hiddenInvoke, isTauri } from '@tauri-apps/api/core';
    this.invoke('ride_frontend_ready');
    hiddenInvoke('ride_unauthorized');
  `;

  assert.throws(
    () => auditedCommands([aliasedInvokeFixture], ['ride_frontend_ready']),
    /ride_unauthorized/
  );
});

test('Tauri build copy recursively publishes profile chunks and omits source maps by default', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ride-tauri-copy-'));
  try {
    const source = path.join(fixture, 'source');
    const target = path.join(fixture, 'browser-frontend');
    fs.mkdirSync(path.join(source, 'chunks'), { recursive: true });
    for (const file of ['index.html', 'bundle.js', 'bundle.css', 'ride-tauri-profile.json']) {
      fs.writeFileSync(path.join(source, file), file);
    }
    fs.writeFileSync(path.join(source, 'chunks', 'secondary-window-feature-ABC123.js'), 'feature');
    fs.writeFileSync(path.join(source, 'chunks', 'secondary-window-feature-ABC123.js.map'), 'map');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'old-build.txt'), 'old');

    assertRequiredRegularFiles(source, ['index.html', 'bundle.js', 'bundle.css']);
    publishDirectoryAtomic(target, staging => copyRegularTree(source, staging));

    assert.equal(fs.readFileSync(path.join(target, 'ride-tauri-profile.json'), 'utf8'), 'ride-tauri-profile.json');
    assert.equal(fs.readFileSync(path.join(target, 'chunks', 'secondary-window-feature-ABC123.js'), 'utf8'), 'feature');
    assert.equal(fs.existsSync(path.join(target, 'chunks', 'secondary-window-feature-ABC123.js.map')), false);
    assert.equal(fs.existsSync(path.join(target, 'old-build.txt')), false);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('Tauri build copy preserves its previous target on failure and only opts into source maps explicitly', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ride-tauri-copy-'));
  try {
    const source = path.join(fixture, 'source');
    const target = path.join(fixture, 'target');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'bundle.js'), 'bundle');
    fs.writeFileSync(path.join(source, 'bundle.js.map'), 'map');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'known-good.txt'), 'good');

    assert.throws(
      () => publishDirectoryAtomic(target, staging => {
        copyRegularTree(source, staging, { includeSourceMaps: true });
        throw new Error('simulated copy failure');
      }),
      /simulated copy failure/,
    );
    assert.equal(fs.readFileSync(path.join(target, 'known-good.txt'), 'utf8'), 'good');

    publishDirectoryAtomic(target, staging => copyRegularTree(source, staging, { includeSourceMaps: true }));
    assert.equal(fs.readFileSync(path.join(target, 'bundle.js.map'), 'utf8'), 'map');
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('Tauri atomic publisher restores the previous target when installation rename fails', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ride-tauri-copy-'));
  try {
    const target = path.join(fixture, 'target');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'known-good.txt'), 'good');
    let renameCalls = 0;
    const renameSync = (source, destination) => {
      renameCalls++;
      if (renameCalls === 2) {
        const error = new Error('simulated install rename failure');
        error.code = 'EIO';
        throw error;
      }
      fs.renameSync(source, destination);
    };

    assert.throws(
      () => publishDirectoryAtomic(target, staging => {
        fs.writeFileSync(path.join(staging, 'new-build.txt'), 'new');
      }, { renameSync }),
      /simulated install rename failure/,
    );
    assert.equal(renameCalls, 3);
    assert.equal(fs.readFileSync(path.join(target, 'known-good.txt'), 'utf8'), 'good');
    assert.equal(fs.existsSync(path.join(target, 'new-build.txt')), false);
    assert.deepEqual(fs.readdirSync(fixture), ['target']);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('Tauri atomic publisher reports successful installation when old-backup cleanup is delayed', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ride-tauri-copy-'));
  try {
    const target = path.join(fixture, 'target');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'old.txt'), 'old');
    const warnings = [];
    assert.doesNotThrow(() => publishDirectoryAtomic(target, staging => {
      fs.writeFileSync(path.join(staging, 'new.txt'), 'new');
    }, {
      rmSync() {
        const error = new Error('simulated locked backup');
        error.code = 'EIO';
        throw error;
      },
      onCleanupError(message) {
        warnings.push(message);
      },
    }));
    assert.equal(fs.readFileSync(path.join(target, 'new.txt'), 'utf8'), 'new');
    assert.equal(fs.existsSync(path.join(target, 'old.txt')), false);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /could not remove old backup/);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('desktop HTML rewrite preserves module scripts and rejects remaining inline scripts', () => {
  const source = `<!doctype html><html><head>
    <script>if (document.head) { document.head.dataset.favicon = 'unused'; }</script>
  </head><body><script type="module" src="./bundle.js" charset="utf-8"></script></body></html>`;
  const html = rewriteDesktopHtml(source);
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /connect-src 'self' data: http: https: ws: wss:/);
  assert.match(html, /<script type="text\/javascript" src="\.\/ride-bootstrap\.js"/);
  assert.match(html, /<link rel="modulepreload" href="\.\/bundle\.js">/);
  assert.match(html, /<script type="module" src="\.\/ride-frontend\.js" charset="utf-8"><\/script>/);
  assert.doesNotMatch(html, /<script\b(?![^>]*\bsrc=)[^>]*>/);
  assert.throws(
    () => rewriteDesktopHtml('<html><head></head><body><script src="./bundle.js"></script><script>alert(1)</script></body></html>'),
    /inline script/,
  );
  assert.throws(
    () => rewriteDesktopHtml('<html><head></head><body><script src="./bundle.js"></script><script data-src="later.js"></script></body></html>'),
    /inline script/,
  );
  assert.throws(
    () => rewriteDesktopHtml('<html><head></head><body><script src="./bundle.js"></script><script>alert(1)</script ></body></html>'),
    /inline script/,
  );
  assert.throws(
    () => rewriteDesktopHtml('<html><head></head><body><script src="./bundle.js"></script><script>alert(1)</script\t\n bar></body></html>'),
    /inline script/,
  );
});

test('packaged profile validation rejects invalid identity, mismatch, and missing deferred chunks', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ride-tauri-profile-'));
  try {
    const frontend = path.join(fixture, 'frontend');
    const backend = path.join(fixture, 'backend');
    fs.mkdirSync(path.join(frontend, 'chunks'), { recursive: true });
    fs.mkdirSync(backend);
    const manifest = {
      schema: 'ride.tauri-profile',
      version: 1,
      commit: 'a'.repeat(40),
      buildId: 'build-1',
      profile: 'tauri-critical',
      sourceIdentity: { commit: 'a'.repeat(40), clean: true },
      roots: ['@theia/core'],
      extensions: ['@theia/core'],
      packages: [],
      featureGroups: {
        'secondary-window': {
          deferredFrontendModules: [{ entry: 'tauri-src/secondary-window-feature.ts' }],
        },
      },
    };
    manifest.digest = canonicalDigest({
      schema: 'ride.tauri-frontend-profile@2',
      profile: manifest.profile,
      roots: manifest.roots,
      extensions: manifest.extensions,
      packages: manifest.packages,
      featureGroups: manifest.featureGroups,
    });
    const writeManifests = (frontendManifest, backendManifest = frontendManifest) => {
      fs.writeFileSync(path.join(frontend, 'ride-tauri-profile.json'), JSON.stringify(frontendManifest));
      fs.writeFileSync(path.join(backend, 'ride-tauri-profile.json'), JSON.stringify(backendManifest));
    };
    fs.writeFileSync(path.join(frontend, 'chunks', 'secondary-window-feature-ABC123.js'), 'feature');
    writeManifests(manifest);
    assert.equal(validatePackagedProfileAssets(frontend, backend).chunks.length, 1);

    writeManifests({ ...manifest, digest: '' });
    assert.throws(() => validatePackagedProfileAssets(frontend, backend), /Invalid packaged profile identity/);

    writeManifests({ ...manifest, roots: ['@theia/tampered'] });
    assert.throws(() => validatePackagedProfileAssets(frontend, backend), /digest mismatch/);

    writeManifests(manifest, { ...manifest, buildId: 'build-2' });
    assert.throws(() => validatePackagedProfileAssets(frontend, backend), /identities do not match/);

    writeManifests(manifest);
    fs.rmSync(path.join(frontend, 'chunks', 'secondary-window-feature-ABC123.js'));
    assert.throws(() => validatePackagedProfileAssets(frontend, backend), /Missing packaged deferred feature chunk/);

    const emptyFeatures = { ...manifest, featureGroups: {} };
    emptyFeatures.digest = canonicalDigest({
      schema: 'ride.tauri-frontend-profile@2',
      profile: emptyFeatures.profile,
      roots: emptyFeatures.roots,
      extensions: emptyFeatures.extensions,
      packages: emptyFeatures.packages,
      featureGroups: emptyFeatures.featureGroups,
    });
    writeManifests(emptyFeatures);
    assert.throws(() => validatePackagedProfileAssets(frontend, backend), /does not contain a validated deferred feature/);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('Tauri build copy rejects traversal requirements and source links or reparse points', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ride-tauri-copy-'));
  try {
    const source = path.join(fixture, 'source');
    const external = path.join(fixture, 'external');
    const target = path.join(fixture, 'target');
    fs.mkdirSync(source);
    fs.mkdirSync(external);
    fs.writeFileSync(path.join(external, 'payload.js'), 'payload');
    fs.symlinkSync(external, path.join(source, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');

    assert.throws(() => assertRequiredRegularFiles(source, ['../external/payload.js']), /unsafe/);
    assert.throws(() => copyRegularTree(source, target), /symbolic link|reparse point/);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('runtime gateway capability is exact, registered before WebView creation, and child-local', async () => {
  const libSource = await readFile(path.join(tauriDirectory, 'src', 'lib.rs'), 'utf8');
  const nativeChromeSource = await readFile(path.join(tauriDirectory, 'src', 'native_chrome.rs'), 'utf8');
  const sidecarSource = await readFile(path.join(tauriDirectory, 'src', 'sidecar.rs'), 'utf8');
  const startupSource = await readFile(path.join(tauriDirectory, 'src', 'startup.rs'), 'utf8');
  const capability = JSON.parse(await readFile(path.join(tauriDirectory, 'capabilities', 'default.json'), 'utf8'));
  const gatewayPermissions = /GATEWAY_CAPABILITY_PERMISSIONS[^=]*=\s*\[([\s\S]*?)\];/.exec(startupSource);
  assert.ok(gatewayPermissions, 'expected the runtime gateway permission list');
  assert.deepEqual(gatewayPermissions[1].match(/"[^"]+"/g).map(value => JSON.parse(value)).sort(),
    capability.permissions.filter(permission => permission !== 'allow-ride-record-startup-diagnostic').sort());

  assert.match(libSource, /CapabilityBuilder::new/);
  assert.match(libSource, /\.remote\([^\n]*origin/);
  assert.match(libSource, /\.windows\(\["main",\s*"theia-secondary-\*"\]\)/);
  assert.match(libSource, /add_capability/);
  const setupSource = libSource.split('.setup(move |app|')[1]?.split('.invoke_handler')[0];
  assert.ok(setupSource, 'expected Tauri setup source');
  assert.ok(
    setupSource.indexOf('register_gateway_capability') < setupSource.indexOf('WebviewWindowBuilder::from_config'),
    'runtime gateway capability must be registered before the main WebView is created'
  );
  assert.equal(libSource.includes('http://127.0.0.1:*'), false);
  assert.match(sidecarSource, /command\.set_environment\("THEIA_HOSTS",\s*&public_authority\)/);
  assert.doesNotMatch(sidecarSource, /(?:std::env|env)::set_var\("THEIA_HOSTS"/);

  const frontendReadySource = nativeChromeSource
    .split('pub fn ride_frontend_ready')[1]
    ?.split('#[tauri::command]')[0];
  assert.ok(frontendReadySource, 'expected ride_frontend_ready source');
  assert.match(frontendReadySource, /set_focus/);
  assert.doesNotMatch(frontendReadySource, /\.show\(/);

  assert.deepEqual(capability.remote?.urls, ['http://127.0.0.1:3000']);
  assert.equal(capability.remote.urls.some(url => url.includes('*')), false);
});

test('generated Tauri frontend resources are symlink-free and remain exactly scoped', async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ride-tauri-resource-contract-'));
  try {
    const source = path.join(fixture, 'source');
    const generated = path.join(fixture, 'generated');
    const external = path.join(fixture, 'external');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'index.html'), '<!doctype html>');
    fs.writeFileSync(path.join(source, 'bundle.js'), 'bundle');
    fs.mkdirSync(external);
    fs.writeFileSync(path.join(external, 'payload.js'), 'external');

    copyRegularTree(source, generated);
    assert.doesNotThrow(() => assertSymlinkFreeTree(generated));
    fs.symlinkSync(external, path.join(generated, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => assertSymlinkFreeTree(generated), /symbolic link|reparse point/);

    const tauriConfig = JSON.parse(await readFile(path.join(tauriDirectory, 'tauri.conf.json'), 'utf8'));
    const resources = tauriConfig.bundle?.resources ?? {};
    assert.equal(tauriConfig.build?.frontendDist, '../tauri-frontend');
    assert.equal(resources['../browser-frontend'], 'lib/frontend');
    assert.equal(resources['../tauri-frontend'], undefined);
    assert.deepEqual(
      Object.fromEntries(Object.entries(resources).filter(([sourcePath, targetPath]) =>
        sourcePath === '../browser-frontend'
          || sourcePath === '../tauri-frontend'
          || targetPath === 'lib/frontend'
          || targetPath === 'tauri-frontend'
      )),
      { '../browser-frontend': 'lib/frontend' },
    );
    assert.equal(
      Object.keys(resources)
        .some(sourcePath => ['*', '?', '[', ']'].some(marker => sourcePath.includes(marker))),
      false,
    );
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
