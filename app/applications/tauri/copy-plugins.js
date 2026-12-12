/********************************************************************************
 * Copyright (C) 2026 R-IDE contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

/**
 * 插件目录复制脚本
 *
 * 从主项目复制 VSCode 插件到 Tauri 应用资源目录
 */

const fs = require('fs');
const path = require('path');
const { copyRegularTree, publishDirectoryAtomic } = require('./copy-build-tree');
const { listPluginDirectories, verifyPluginPayload } = require('./verify-plugin-payload');

// 源插件目录（相对于项目根目录）
const sourcePluginsDir = path.resolve(__dirname, '../../plugins');
const copyPluginsValue = (process.env.RIDE_COPY_PLUGINS || '').trim().toLowerCase();
const bundle = process.argv.includes('--bundle');
const shouldCopyPlugins = bundle || (copyPluginsValue !== '0' && copyPluginsValue !== 'false');
const pluginProfile = (process.env.RIDE_PLUGIN_PROFILE || 'lean').trim().toLowerCase();

// 目标插件目录
const targetPluginsDir = path.resolve(__dirname, 'resources/plugins');

const leanPluginAllowList = new Set([
  'ms-ceintl.vscode-language-pack-zh-hans',
  'ms-vscode.js-debug',
  'ms-vscode.vscode-js-profile-table',
  'vscode.bat',
  'vscode.builtin-notebook-renderers',
  'vscode.coffeescript',
  'vscode.configuration-editing',
  'vscode.cpp',
  'vscode.css',
  'vscode.csharp',
  'vscode.clojure',
  'vscode.dart',
  'vscode.debug-auto-launch',
  'vscode.debug-server-ready',
  'vscode.diff',
  'vscode.docker',
  'vscode.dotenv',
  'vscode.emmet',
  'vscode.fsharp',
  'vscode.git',
  'vscode.git-base',
  'vscode.github',
  'vscode.github-authentication',
  'vscode.go',
  'vscode.groovy',
  'vscode.handlebars',
  'vscode.hlsl',
  'vscode.html',
  'vscode.ini',
  'vscode.ipynb',
  'vscode.jake',
  'vscode.java',
  'vscode.javascript',
  'vscode.julia',
  'vscode.json',
  'vscode.latex',
  'vscode.less',
  'vscode.log',
  'vscode.lua',
  'vscode.make',
  'vscode.markdown',
  'vscode.markdown-language-features',
  'vscode.markdown-math',
  'vscode.merge-conflict',
  'vscode.npm',
  'vscode.objective-c',
  'vscode.perl',
  'vscode.php',
  'vscode.powershell',
  'vscode.pug',
  'vscode.python',
  'vscode.r',
  'vscode.razor',
  'vscode.references-view',
  'vscode.restructuredtext',
  'vscode.ruby',
  'vscode.rust',
  'vscode.search-result',
  'vscode.scss',
  'vscode.shaderlab',
  'vscode.shellscript',
  'vscode.simple-browser',
  'vscode.sql',
  'vscode.swift',
  'vscode.terminal-suggest',
  'vscode.theme-defaults',
  'vscode.typescript',
  'vscode.vb',
  'vscode.vscode-theme-seti',
  'vscode.xml',
  'vscode.yaml',
]);

function parsePluginList(value) {
  return new Set((value || '')
    .split(',')
    .map(item => item.trim().toLowerCase())
    .filter(Boolean));
}

const forcedIncludes = parsePluginList(process.env.RIDE_PLUGIN_INCLUDE);
const forcedExcludes = parsePluginList(process.env.RIDE_PLUGIN_EXCLUDE);

function writeGitKeep(directory) {
  fs.writeFileSync(path.join(directory, '.gitkeep'), '\n');
}

// 检查源目录是否存在
if (!fs.existsSync(sourcePluginsDir)) {
  if (bundle) {
    console.error(`Source plugins directory not found: ${sourcePluginsDir}. Run yarn download:plugins from app/.`);
    process.exit(1);
  }
  console.warn('⚠ Source plugins directory not found:', sourcePluginsDir);
  console.warn('Plugins will not be included in the Tauri build.');
  console.warn('Make sure to run "yarn download:plugins" from the project root first.');
  process.exit(0);
}

if (!shouldCopyPlugins) {
  publishDirectoryAtomic(targetPluginsDir, writeGitKeep);
  console.log('Skipping plugin copy for faster Tauri runs.');
  console.log('Source:', sourcePluginsDir);
  console.log('Target:', targetPluginsDir);
  console.log('Set RIDE_COPY_PLUGINS=1 or leave it unset when building with VS Code plugin support.');
  console.log('Set RIDE_COPY_PLUGINS=0 only for fast smoke builds without bundled syntax plugins.');
  process.exit(0);
}

function selectPlugins() {
  const plugins = listPluginDirectories(sourcePluginsDir);
  if (pluginProfile === 'full') {
    return plugins.filter(plugin => !forcedExcludes.has(plugin.toLowerCase()));
  }
  if (pluginProfile !== 'lean') {
    console.error(`Unsupported RIDE_PLUGIN_PROFILE: ${pluginProfile}`);
    console.error('Supported profiles: lean, full');
    process.exit(1);
  }

  return plugins.filter(plugin => {
    const normalizedPlugin = plugin.toLowerCase();
    if (forcedExcludes.has(normalizedPlugin)) {
      return false;
    }
    return leanPluginAllowList.has(normalizedPlugin) || forcedIncludes.has(normalizedPlugin);
  });
}

// 开始复制
console.log('Copying VSCode plugins...');
console.log('Source:', sourcePluginsDir);
console.log('Target:', targetPluginsDir);
console.log('Profile:', pluginProfile);

try {
  const selectedPlugins = selectPlugins();
  if (bundle) {
    verifyPluginPayload(sourcePluginsDir, selectedPlugins);
  }
  publishDirectoryAtomic(targetPluginsDir, stagingDirectory => {
    for (const plugin of selectedPlugins) {
      copyRegularTree(path.join(sourcePluginsDir, plugin), path.join(stagingDirectory, plugin), { includeSourceMaps: true });
    }
    if (bundle) {
      verifyPluginPayload(stagingDirectory);
    }
    writeGitKeep(stagingDirectory);
  });

  // 计算目录大小
  function getDirectorySize(dir) {
    let size = 0;
    const entries = fs.readdirSync(dir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        size += getDirectorySize(fullPath);
      } else {
        const stats = fs.statSync(fullPath);
        size += stats.size;
      }
    }

    return size;
  }

  const totalSize = getDirectorySize(targetPluginsDir);
  const sizeMB = (totalSize / (1024 * 1024)).toFixed(2);

  console.log('✓ Plugins copied successfully!');
  console.log(`  - ${selectedPlugins.length} plugins`);
  console.log(`  - ${sizeMB} MB`);
  console.log(`  - Target: ${targetPluginsDir}`);
  if (pluginProfile === 'lean') {
    console.log('  - Set RIDE_PLUGIN_PROFILE=full to include every downloaded plugin.');
  }
  console.log('  - Bundled plugins are supported by both RIDE_TAURI_FRONTEND_PROFILE=tauri-critical and full.');

} catch (error) {
  console.error('✗ Failed to copy plugins:', error.message);
  process.exit(1);
}
