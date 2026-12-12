/********************************************************************************
 * Copyright (C) 2026 R-IDE contributors.
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const requiredPlugins = new Map([
  ['ms-ceintl.vscode-language-pack-zh-hans', {}],
  ['vscode.git', { main: true, command: 'git.refresh' }],
  ['vscode.git-base', { main: true }],
  ['vscode.markdown-language-features', { main: true, command: 'markdown.showPreview' }],
]);

function listPluginDirectories(root) {
  return fs.readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(entry => entry.name)
    .sort();
}

function isWithin(directory, candidate) {
  const relative = path.relative(directory, candidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function resolvesPluginEntry(directory, resolve, declaredEntry) {
  const candidate = path.resolve(directory, declaredEntry);
  if (!isWithin(directory, candidate)) {
    return false;
  }
  try {
    const resolved = fs.realpathSync(resolve(candidate));
    return isWithin(directory, resolved) && fs.statSync(resolved).isFile();
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND' || error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

function verifyPluginPayload(root, directories = listPluginDirectories(root)) {
  const errors = [];
  const bundledIds = new Set();
  const entryCounts = { main: 0, browser: 0 };

  for (const name of directories) {
    const id = name.toLowerCase();
    const directory = path.join(root, name, 'extension');
    const manifestPath = path.join(directory, 'package.json');
    if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()
        || !fs.lstatSync(manifestPath, { throwIfNoEntry: false })?.isFile()) {
      errors.push(`${name}: missing regular extension/package.json`);
      continue;
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (`${manifest?.publisher}.${manifest?.name}`.toLowerCase() !== id || bundledIds.has(id)) {
      errors.push(`${name}: duplicated or mismatched plugin identity`);
      continue;
    }
    bundledIds.add(id);

    const required = requiredPlugins.get(id);
    if (required?.main && (typeof manifest.main !== 'string' || !manifest.main)) {
      errors.push(`${name}: missing main declaration`);
    }
    const commands = manifest.contributes?.commands;
    if (required?.command && (!Array.isArray(commands) || !commands.some(entry => entry?.command === required.command))) {
      errors.push(`${name}: missing contributed command ${required.command}`);
    }

    const resolve = createRequire(manifestPath).resolve;
    const realDirectory = fs.realpathSync(directory);
    for (const kind of ['main', 'browser']) {
      const declaredEntry = manifest[kind];
      if (typeof declaredEntry !== 'string' || !declaredEntry) {
        continue;
      }
      if (!resolvesPluginEntry(realDirectory, resolve, declaredEntry)) {
        errors.push(`${name}: ${kind} entry ${JSON.stringify(declaredEntry)} does not resolve inside the extension`);
      }
      entryCounts[kind]++;
    }
  }

  for (const id of requiredPlugins.keys()) {
    if (!bundledIds.has(id)) {
      errors.push(`${id}: required plugin is missing`);
    }
  }
  if (errors.length) {
    throw new Error(`Incomplete VS Code plugins in ${root}:\n  ${errors.join('\n  ')}`);
  }
  return { pluginCount: bundledIds.size, ...entryCounts };
}

module.exports = { listPluginDirectories, verifyPluginPayload };
