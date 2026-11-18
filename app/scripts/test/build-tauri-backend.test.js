const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const helperPath = path.resolve(__dirname, '..', 'build-tauri-backend.js');
const browserDirectory = path.resolve(__dirname, '..', '..', 'applications', 'browser');
const profileDirectory = path.join(browserDirectory, '.ride-tauri-profile');
const testBuildDirectory = path.join(profileDirectory, 'builds', 'unit-build');
const preserveSymlinkArgs = ['--preserve-symlinks', '--preserve-symlinks-main'];

test('defaults to an isolated tauri-critical build and publishes it atomically', () => {
  const { createBuildPlan } = require(helperPath);
  const plan = createBuildPlan('win32', undefined, {}, { buildIdFactory: () => 'unit-build' });

  assert.equal(plan.length, 4);
  assert.equal(plan[0].command, process.execPath);
  assert.deepEqual(plan[0].args.slice(0, 2), preserveSymlinkArgs);
  assert.deepEqual(plan[0].args.slice(-5), ['prepare', '--profile', 'tauri-critical', '--build-id', 'unit-build']);
  assert.equal(plan[0].cwd, browserDirectory);
  assert.equal(plan[1].command, process.execPath);
  assert.match(plan[1].args[2], /@theia[\\/]cli[\\/]bin[\\/]theia\.js$/);
  assert.deepEqual(plan[1].args.slice(0, 2), preserveSymlinkArgs);
  assert.deepEqual(plan[1].args.slice(3), ['rebuild:browser', '--cacheRoot', path.resolve(browserDirectory, '..', '..')]);
  assert.equal(plan[1].cwd, testBuildDirectory);
  assert.equal(plan[2].command, process.execPath);
  assert.deepEqual(plan[2].args.slice(0, 2), preserveSymlinkArgs);
  assert.deepEqual(plan[2].args.slice(3), ['build', '--app-target=browser']);
  assert.equal(plan[2].cwd, testBuildDirectory);
  assert.equal(plan[3].command, process.execPath);
  assert.deepEqual(plan[3].args.slice(0, 2), preserveSymlinkArgs);
  assert.deepEqual(plan[3].args.slice(-7), [
    'publish', '--profile', 'tauri-critical', '--build-id', 'unit-build', '--source-dir', testBuildDirectory,
  ]);
  assert.equal(plan[3].cwd, browserDirectory);
  for (const step of plan) {
    assert.equal(step.env.RIDE_TAURI_FRONTEND_PROFILE, 'tauri-critical');
    assert.equal(step.env.RIDE_TAURI_BUILD_ID, 'unit-build');
    assert.equal(step.env.RIDE_TAURI_LEAN, undefined);
    assert.equal(step.env.RIDE_TAURI_ENABLE_PLUGINS, undefined);
    assert.equal(step.shell, false);
  }
});

test('uses the explicit full profile and every browser root', () => {
  const { createBuildPlan } = require(helperPath);
  const plan = createBuildPlan('linux', undefined, { RIDE_TAURI_FRONTEND_PROFILE: 'full' }, {
    buildIdFactory: () => 'unit-build',
  });

  assert.equal(plan[1].command, process.execPath);
  assert.equal(plan[2].command, process.execPath);
  assert.deepEqual(plan[0].args.slice(-5), ['prepare', '--profile', 'full', '--build-id', 'unit-build']);
  assert.deepEqual(plan[3].args.slice(-7), [
    'publish', '--profile', 'full', '--build-id', 'unit-build', '--source-dir', testBuildDirectory,
  ]);
  assert.equal(plan[2].env.RIDE_TAURI_FRONTEND_PROFILE, 'full');

  const config = JSON.parse(fs.readFileSync(path.join(browserDirectory, 'tauri-profile.json'), 'utf8'));
  assert.equal(config.profiles.full.includeAllBrowserRoots, true);
});

test('rejects unknown profiles before spawning any build process', () => {
  const { createBuildPlan } = require(helperPath);
  assert.throws(() => createBuildPlan('linux', 'lean'), /Unknown Tauri frontend profile "lean"/);
  assert.throws(
    () => createBuildPlan('linux', undefined, { RIDE_TAURI_FRONTEND_PROFILE: 'mystery' }),
    /Unknown Tauri frontend profile "mystery"/,
  );
});

test('creates a unique canonical build id when no deterministic factory is injected', () => {
  const { createBuildPlan } = require(helperPath);
  const first = createBuildPlan('linux', 'tauri-critical', {});
  const second = createBuildPlan('linux', 'tauri-critical', {});
  const firstBuildId = first[0].args[first[0].args.indexOf('--build-id') + 1];
  const secondBuildId = second[0].args[second[0].args.indexOf('--build-id') + 1];

  assert.match(firstBuildId, /^[a-z0-9][a-z0-9-]{15,63}$/);
  assert.notEqual(firstBuildId, secondBuildId);
  for (const step of first) {
    assert.equal(step.env.RIDE_TAURI_BUILD_ID, firstBuildId);
  }
  assert.equal(first[1].cwd, path.join(profileDirectory, 'builds', firstBuildId));
  assert.equal(first[2].cwd, first[1].cwd);
  assert.equal(first[3].args[first[3].args.indexOf('--source-dir') + 1], first[1].cwd);
});

test('invokes the workspace Theia CLI through Node without shell-specific wrappers', () => {
  const { runBuild } = require(helperPath);
  const calls = [];
  const fakeSpawn = (command, args, options) => {
    calls.push({ command, args, options });
    return { status: 0 };
  };

  assert.equal(runBuild('win32', fakeSpawn, 'tauri-critical', {}), 0);

  assert.equal(calls.length, 4);
  assert.equal(calls[0].command, process.execPath);
  assert.equal(calls[1].command, process.execPath);
  assert.deepEqual(calls[1].args.slice(0, 2), preserveSymlinkArgs);
  assert.deepEqual(calls[1].args.slice(3), ['rebuild:browser', '--cacheRoot', path.resolve(browserDirectory, '..', '..')]);
  assert.equal(calls[2].command, process.execPath);
  assert.deepEqual(calls[2].args.slice(0, 2), preserveSymlinkArgs);
  assert.deepEqual(calls[2].args.slice(3), ['build', '--app-target=browser']);
  assert.equal(calls[3].command, process.execPath);
  assert.equal(calls[2].options.shell, false);
  assert.equal(calls[2].options.env.RIDE_TAURI_FRONTEND_PROFILE, 'tauri-critical');
});

test('returns status 1 when a build step is terminated by a signal', () => {
  const { runBuild } = require(helperPath);
  const previousExitCode = process.exitCode;
  try {
    process.exitCode = undefined;
    const status = runBuild('linux', () => ({ status: undefined, signal: 'SIGTERM' }), 'tauri-critical', {});
    assert.equal(status, 1);
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = previousExitCode;
  }
});

test('discards the exact isolated profile build after a failed build step', () => {
  const { runBuild } = require(helperPath);
  const calls = [];
  const fakeSpawn = (command, args, options) => {
    calls.push({ command, args, options });
    return { status: calls.length === 1 ? 7 : 0 };
  };

  const previousExitCode = process.exitCode;
  try {
    process.exitCode = undefined;
    assert.equal(runBuild('win32', fakeSpawn, 'tauri-critical', {}, {
      buildIdFactory: () => 'failed-unit-build',
    }), 7);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].command, process.execPath);
    assert.deepEqual(calls[1].args.slice(-3), ['discard', '--build-id', 'failed-unit-build']);
    assert.equal(calls[1].options.cwd, browserDirectory);
    assert.equal(calls[1].options.shell, false);
  } finally {
    process.exitCode = previousExitCode;
  }
});

test('does not mask the original build failure when discard cannot start', () => {
  const { runBuild } = require(helperPath);
  const previousExitCode = process.exitCode;
  const previousWarn = console.warn;
  const warnings = [];
  let calls = 0;
  try {
    process.exitCode = undefined;
    console.warn = message => warnings.push(message);
    const status = runBuild('win32', () => {
      calls++;
      if (calls === 1) {
        return { status: 9 };
      }
      throw new Error('discard launcher unavailable');
    }, 'tauri-critical', {}, { buildIdFactory: () => 'failed-cleanup-build' });
    assert.equal(status, 9);
    assert.equal(process.exitCode, 9);
    assert.deepEqual(warnings, [
      'Unable to discard failed Tauri profile build failed-cleanup-build: discard launcher unavailable',
    ]);
  } finally {
    console.warn = previousWarn;
    process.exitCode = previousExitCode;
  }
});

test('declares the exact browser-root inventory for every feature group', () => {
  const browserManifest = JSON.parse(fs.readFileSync(path.join(browserDirectory, 'package.json'), 'utf8'));
  const profile = JSON.parse(fs.readFileSync(path.join(browserDirectory, 'tauri-profile.json'), 'utf8'));
  const browserRoots = new Set(Object.keys(browserManifest.dependencies));

  assert.equal(profile.schema, 'ride.tauri-frontend-profile@2');
  for (const root of profile.profiles['tauri-critical'].roots) {
    assert.ok(browserRoots.has(root), `critical root must exist exactly: ${root}`);
  }
  assert.deepEqual(Object.keys(profile.featureGroups).sort(), [
    'ai',
    'auxiliary',
    'collaboration',
    'notebook',
    'preview-getting-started',
    'secondary-window',
  ]);
  const classifiedRoots = new Set();
  for (const group of Object.values(profile.featureGroups)) {
    for (const root of group.deferredRoots) {
      assert.ok(browserRoots.has(root), `deferred root must exist exactly: ${root}`);
      assert.equal(classifiedRoots.has(root), false, `feature root must be unique: ${root}`);
      classifiedRoots.add(root);
    }
    for (const blocked of group.blockedRoots) {
      assert.deepEqual(Object.keys(blocked).sort(), ['name', 'reason']);
      assert.ok(browserRoots.has(blocked.name), `blocked root must exist exactly: ${blocked.name}`);
      assert.ok(blocked.reason.trim().length > 0, `blocked root must have a reason: ${blocked.name}`);
      assert.equal(classifiedRoots.has(blocked.name), false, `feature root must be unique: ${blocked.name}`);
      classifiedRoots.add(blocked.name);
    }
  }
  const groupRoots = groupName => {
    const group = profile.featureGroups[groupName];
    return [...group.deferredRoots, ...group.blockedRoots.map(entry => entry.name)].sort();
  };
  assert.deepEqual(groupRoots('ai'), [...browserRoots].filter(name => name.startsWith('@theia/ai-')).sort());
  assert.deepEqual(groupRoots('collaboration'), ['@theia/collaboration']);
  assert.deepEqual(groupRoots('notebook'), ['@theia/notebook']);
  assert.deepEqual(groupRoots('preview-getting-started'), [
    '@theia/editor-preview',
    '@theia/getting-started',
  ]);
  assert.deepEqual(groupRoots('secondary-window'), ['@theia/secondary-window']);
  assert.deepEqual(groupRoots('auxiliary'), [
    '@theia/bulk-edit',
    '@theia/callhierarchy',
    '@theia/console',
    '@theia/debug',
    '@theia/dev-container',
    '@theia/external-terminal',
    '@theia/file-search',
    '@theia/keymaps',
    '@theia/memory-inspector',
    '@theia/metrics',
    '@theia/mini-browser',
    '@theia/outline-view',
    '@theia/plugin-dev',
    '@theia/property-view',
    '@theia/remote',
    '@theia/scanoss',
    '@theia/terminal-manager',
    '@theia/test',
    '@theia/timeline',
    '@theia/toolbar',
    '@theia/typehierarchy',
    '@theia/vsx-registry',
  ]);
  assert.equal(Object.hasOwn(profile, 'deferredGroups'), false);
  assert.doesNotMatch(JSON.stringify(profile), /retainedRoots/);
  assert.deepEqual([...profile.buildDevDependencies].sort(), ['@theia/bundle-plugin', '@theia/cli']);
});

test('removes string and prefix filtering while retaining build safety fixes', () => {
  const buildSource = fs.readFileSync(helperPath, 'utf8');
  const esbuildSource = fs.readFileSync(path.join(browserDirectory, 'esbuild.mjs'), 'utf8');
  const combined = `${buildSource}\n${esbuildSource}`;

  assert.doesNotMatch(combined, /RIDE_TAURI_LEAN|RIDE_TAURI_ENABLE_PLUGINS/);
  assert.doesNotMatch(esbuildSource, /leanTauri|startsWith\(prefix\)|split\(['"]\\n['"]\)\.filter/);
  assert.doesNotMatch(esbuildSource, /src-gen.*writeFileSync|patchGeneratedFilesForLeanTauri/s);
  assert.match(esbuildSource, /createTheiaModuleDedupePlugin/);
  assert.match(esbuildSource, /browserOptions\.plugins\.unshift\(createTheiaModuleDedupePlugin/);
  assert.match(esbuildSource, /nodeOptions\.plugins\.unshift\(createTheiaModuleDedupePlugin/);
  assert.match(esbuildSource, /loadTauriProfileManifest/);
  assert.match(esbuildSource, /createTauriProfileAuditPlugin/);
  assert.match(esbuildSource, /browserOptions\.metafile\s*=\s*true/);
  assert.match(esbuildSource, /nodeOptions\.metafile\s*=\s*true/);
  assert.match(esbuildSource, /patchBuiltParcelWatcherLoad/);
  assert.match(esbuildSource, /patchParcelWatcherBundleSource/);
  const parcelLoaderSource = fs.readFileSync(path.join(browserDirectory, 'tauri-src', 'parcel-watcher-loader.mjs'), 'utf8');
  assert.match(parcelLoaderSource, /native\/watcher\.node/);
});

test('removes obsolete Tauri lean switches from production scripts', () => {
  const productionRoots = [
    path.resolve(browserDirectory, '..', '..', 'scripts'),
    browserDirectory,
    path.resolve(browserDirectory, '..', 'tauri'),
  ];
  const excludedDirectories = new Set(['node_modules', 'lib', 'src-gen', 'test', '.ride-tauri-profile']);
  const sources = [];
  const visit = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!excludedDirectories.has(entry.name)) {
          visit(path.join(directory, entry.name));
        }
      } else if (/\.(?:c?js|mjs)$/.test(entry.name)) {
        sources.push(path.join(directory, entry.name));
      }
    }
  };
  productionRoots.forEach(visit);
  const obsolete = ['RIDE_TAURI_' + 'LEAN', 'RIDE_TAURI_' + 'ENABLE_PLUGINS'];
  for (const sourcePath of sources) {
    const source = fs.readFileSync(sourcePath, 'utf8');
    for (const variable of obsolete) {
      assert.doesNotMatch(source, new RegExp(variable), `${variable} remains in ${sourcePath}`);
    }
  }
});

test('ignores generated profile targets and atomic staging directories', () => {
  const ignore = fs.readFileSync(path.resolve(browserDirectory, '..', '..', '.gitignore'), 'utf8');
  assert.match(ignore, /\*\*\/\.ride-tauri-profile\//);
  assert.match(ignore, /\*\*\/\.ride-tauri-profile\/builds\//);
  assert.match(ignore, /\*\*\/\.ride-tauri-publish\.lock\//);
  assert.match(ignore, /\*\*\/\.ride-tauri-publish\.lock\.stale-\*\//);
  assert.match(ignore, /\*\*\/\.lib\.tmp-\*\//);
  assert.match(ignore, /\*\*\/\.lib\.old-\*\//);
  assert.ok(ignore.split(/\r?\n/).includes('**/.lib.transaction-*'));
});
