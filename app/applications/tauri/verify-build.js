/********************************************************************************
 * Copyright (C) 2026 R-IDE contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

/**
 * Tauri 构建验证脚本
 *
 * 验证所有必需的组件和配置是否正确
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const {
  assertRequiredRegularFiles,
  requiredPluginWebviewFiles,
  validatePackagedProfileAssets,
} = require('./copy-build-tree');
const { verifyPluginPayload } = require('./verify-plugin-payload');

const [flag, appPath, ...otherArgs] = process.argv.slice(2);
if (flag !== undefined && (flag !== '--macos-app' || !appPath || otherArgs.length > 0)) {
  console.error('Usage: node verify-build.js [--macos-app <path to R-IDE.app>]');
  process.exit(2);
}
const installedResources = appPath ? path.resolve(appPath, 'Contents', 'Resources') : undefined;

console.log('====================================');
console.log('R-IDE Tauri Build Verification');
console.log('====================================\n');

let errors = 0;
let warnings = 0;

function logSuccess(message) {
  console.log(`✅ ${message}`);
}

function logError(message) {
  console.error(`❌ ${message}`);
  errors++;
}

function logWarning(message) {
  console.warn(`⚠️  ${message}`);
  warnings++;
}

function commandExists(command) {
  const probe = process.platform === 'win32' ? 'where' : 'command -v';
  try {
    execSync(`${probe} ${command}`, { encoding: 'utf8', stdio: 'pipe' });
    return true;
  } catch (e) {
    return false;
  }
}

// 1. 检查 Rust 环境
console.log('1. Checking Rust environment...');
try {
  const rustVersion = execSync('rustc --version', { encoding: 'utf8' });
  logSuccess(`Rust installed: ${rustVersion.trim()}`);
} catch (e) {
  logError('Rust not found. Please install Rust from https://rustup.rs/');
}
console.log();

// 2. 检查 Node.js 环境
console.log('2. Checking Node.js environment...');
try {
  const nodeVersion = process.version;
  const majorVersion = parseInt(nodeVersion.match(/v(\d+)/)[1]);
  if (majorVersion >= 22) {
    logSuccess(`Node.js installed: ${nodeVersion}`);
  } else {
    logError(`Node.js version ${nodeVersion} is too old. Required: >= 22`);
  }
} catch (e) {
  logError('Node.js not found.');
}
console.log();

// 3. 检查项目结构
console.log('3. Checking Tauri project structure...');

const requiredFiles = [
  'src-tauri/Cargo.toml',
  'src-tauri/Cargo.lock',
  'src-tauri/tauri.conf.json',
  'src-tauri/src/main.rs',
  'src-tauri/src/lib.rs',
  'src-tauri/src/sidecar.rs',
  'src-tauri/src/commands.rs',
  'src-tauri/src/download.rs',
  'copy-frontend.js',
  'copy-backend.js',
  'copy-plugins.js',
  'package.json',
  'README.md',
];

for (const file of requiredFiles) {
  const filePath = path.join(__dirname, file);
  if (fs.existsSync(filePath)) {
    logSuccess(`Found: ${file}`);
  } else {
    logError(`Missing: ${file}`);
  }
}
console.log();

// 4. 检查 Theia 前端构建
console.log('4. Checking Theia frontend build...');
const frontendDir = path.join(__dirname, '../browser/lib/frontend');
if (fs.existsSync(frontendDir)) {
  const requiredFrontendFiles = ['index.html', 'bundle.js', 'bundle.css'];
  let allFilesExist = true;

  for (const file of requiredFrontendFiles) {
    const filePath = path.join(frontendDir, file);
    if (fs.existsSync(filePath)) {
      logSuccess(`Frontend file: ${file}`);
    } else {
      logWarning(`Missing frontend file: ${file}`);
      allFilesExist = false;
    }
  }

  if (allFilesExist) {
    logSuccess('Theia frontend build found');
  } else {
    logWarning('Theia frontend build incomplete. Run from app/: yarn --cwd applications/browser build:prod');
  }
} else {
  logWarning('Theia frontend build not found. Run from app/: yarn --cwd applications/browser build:prod');
}
console.log();

// 5. 检查 Theia 后端构建
console.log('5. Checking Theia backend build...');
const backendDir = path.join(__dirname, '../browser/lib/backend');
if (fs.existsSync(backendDir) && fs.existsSync(path.join(backendDir, 'main.js'))) {
  logSuccess('Theia backend build found');
} else {
  logWarning('Theia backend build not found. Run from app/: yarn --cwd applications/browser build:prod');
}
console.log();

// 6. Check the packaged profile identity and deferred chunks.
console.log('6. Checking packaged Tauri profile assets...');
const packagedFrontendDir = installedResources
  ? path.join(installedResources, 'lib/frontend')
  : path.join(__dirname, 'browser-frontend');
const packagedBackendDir = path.join(installedResources ?? __dirname, 'resources/backend');
try {
  const packagedProfile = validatePackagedProfileAssets(packagedFrontendDir, packagedBackendDir);
  logSuccess(`Packaged profile manifest: ${path.join(packagedFrontendDir, 'ride-tauri-profile.json')}`);
  logSuccess(`Packaged profile manifest: ${path.join(packagedBackendDir, 'ride-tauri-profile.json')}`);
  logSuccess(`Frontend/backend profile identity matches: ${packagedProfile.manifest.profile}/${packagedProfile.manifest.buildId}`);
  for (const chunk of packagedProfile.chunks) {
    logSuccess(`Packaged deferred feature chunk: ${chunk.groupName}/${chunk.name}`);
  }
  if (installedResources || process.platform === 'darwin') {
    assertRequiredRegularFiles(path.join(packagedFrontendDir, 'webview'), requiredPluginWebviewFiles);
    logSuccess('Packaged Theia plugin WebView assets are present');
  }
} catch (error) {
  logError(error.message);
}
console.log();

// 7. Check the plugin payload that will actually be loaded.
const packagedPluginsDir = path.join(installedResources ?? __dirname, 'resources/plugins');
console.log(`7. Checking packaged VS Code plugins at ${packagedPluginsDir}...`);
try {
  const { pluginCount, main, browser } = verifyPluginPayload(packagedPluginsDir);
  logSuccess(`Verified ${pluginCount} packaged plugins (${main} Node entries, ${browser} browser entries)`);
} catch (error) {
  logError(error.message);
}
console.log();

// 8. 检查 Cargo 配置
console.log('8. Checking Cargo.toml configuration...');
const cargoPath = path.join(__dirname, 'src-tauri/Cargo.toml');
if (fs.existsSync(cargoPath)) {
  const cargoContent = fs.readFileSync(cargoPath, 'utf8');
  const requiredDeps = ['tauri', 'tokio', 'serde', 'serde_json'];

  for (const dep of requiredDeps) {
    if (cargoContent.includes(dep)) {
      logSuccess(`Cargo dependency: ${dep}`);
    } else {
      logError(`Missing Cargo dependency: ${dep}`);
    }
  }

  try {
    execSync('cargo fmt --all -- --check', {
      cwd: path.join(__dirname, 'src-tauri'),
      encoding: 'utf8',
      stdio: 'pipe',
    });
    logSuccess('Rust formatting is clean');
  } catch (e) {
    logError('Rust formatting check failed. Run cargo fmt --all from src-tauri/.');
  }
}
console.log();

// 9. 检查 Tauri 配置
console.log('9. Checking tauri.conf.json configuration...');
const tauriConfigPath = path.join(__dirname, 'src-tauri/tauri.conf.json');
if (fs.existsSync(tauriConfigPath)) {
  try {
    const tauriConfig = JSON.parse(fs.readFileSync(tauriConfigPath, 'utf8'));

    const configuredIcons = tauriConfig.bundle?.icon ?? [];
    const missingIcons = configuredIcons.filter(icon => !fs.existsSync(path.join(__dirname, 'src-tauri', icon)));
    if (missingIcons.length === 0) {
      logSuccess(`Configured icons exist: ${configuredIcons.length}`);
    } else {
      for (const icon of missingIcons) {
        logError(`Configured icon missing: ${icon}`);
      }
    }

    if (tauriConfig.app?.windows?.[0]?.title) {
      logSuccess(`Window title: ${tauriConfig.app.windows[0].title}`);
    }

    if (tauriConfig.build?.frontendDist) {
      logSuccess(`Frontend dist: ${tauriConfig.build.frontendDist}`);
    }

    const bundledResources = tauriConfig.bundle?.resources ?? {};
    if (bundledResources['../../../package.json'] === 'package.json') {
      logSuccess('Theia runtime package manifest is bundled at Resources/package.json');
    } else {
      logError('The root package manifest must be bundled as Resources/package.json');
    }

    if (tauriConfig.app?.withGlobalTauri === false) {
      logSuccess('Global Tauri JavaScript API is disabled');
    } else {
      logError('app.withGlobalTauri must remain false');
    }

    const security = tauriConfig.app?.security ?? {};
    if (typeof security.csp === 'string' && security.csp.includes("default-src 'self'")) {
      logSuccess('Bootstrap content security policy is configured');
    } else {
      logError('A restrictive bootstrap content security policy is required');
    }

    if (security.assetProtocol?.enable === true) {
      logError('Global asset protocol access must remain disabled');
    } else {
      logSuccess('Global asset protocol access is disabled');
    }

    if (tauriConfig.build?.devUrl) {
      logError('build.devUrl reintroduces the Tauri/backend circular startup dependency');
    } else {
      logSuccess('Tauri development starts from the local bootstrap');
    }

    const capabilityPath = path.join(__dirname, 'src-tauri/capabilities/default.json');
    const capability = JSON.parse(fs.readFileSync(capabilityPath, 'utf8'));
    const remoteUrls = capability.remote?.urls ?? [];
    if (remoteUrls.length === 1 && remoteUrls[0] === 'http://127.0.0.1:3000') {
      logSuccess('Remote capability is restricted to the local backend');
    } else {
      logError('Remote capability must only allow http://127.0.0.1:3000');
    }

    const forbiddenPermissions = ['fs:', 'shell:', 'process:', 'dialog:', 'core:window:', 'core:menu:'];
    const permissions = capability.permissions ?? [];
    const broadPermissions = permissions.filter(permission =>
      forbiddenPermissions.some(prefix => permission.startsWith(prefix))
    );
    if (broadPermissions.length === 0) {
      logSuccess('No broad filesystem, process, shell, dialog, window, or menu permissions');
    } else {
      for (const permission of broadPermissions) {
        logError(`Forbidden broad capability: ${permission}`);
      }
    }

    const workspaceTauriBin = path.join(__dirname, '../../node_modules/.bin/tauri');
    if (commandExists('tauri')) {
      logSuccess('Tauri CLI available on PATH');
    } else if (fs.existsSync(path.join(__dirname, 'node_modules/.bin/tauri'))) {
      logSuccess('Tauri CLI available from local node_modules');
    } else if (fs.existsSync(workspaceTauriBin)) {
      logSuccess('Tauri CLI available from workspace node_modules');
    } else {
      logWarning('Tauri CLI not installed locally. Run yarn install from app/ before building.');
    }
  } catch (e) {
    logError(`Failed to parse tauri.conf.json: ${e.message}`);
  }
}
console.log();

// 9. 总结
console.log('====================================');
console.log('Summary');
console.log('====================================');

if (errors === 0 && warnings === 0) {
  console.log('✅ All checks passed! Ready to build.');
  console.log('\nTo build the Tauri application:');
  console.log('1. cd app/applications/tauri');
  console.log('2. npm run dev (for development) or npm run build (for production)');
} else if (errors === 0) {
  console.log(`✅ Build verification passed with ${warnings} warnings.`);
  console.log('\nYou can proceed with building, but consider fixing warnings for optimal results.');
} else {
  console.log(`❌ Build verification failed with ${errors} errors and ${warnings} warnings.`);
  console.log('\nPlease fix the errors above before attempting to build.');
  process.exit(1);
}
