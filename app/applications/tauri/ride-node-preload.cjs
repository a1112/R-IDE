// Copyright (C) 2026 R-IDE contributors.
// SPDX-License-Identifier: MIT
'use strict';

const path = require('node:path');
const os = require('node:os');
const { enableCompileCache } = require('node:module');

// A forked plugin or workspace tool should see its original Node arguments.
const index = process.execArgv.findIndex((arg, i, args) => arg === '--require' && args[i + 1] === __filename);
if (index >= 0) {
  process.execArgv.splice(index, 2);
}

function cacheBase(home) {
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Caches');
  }
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA;
    return local && path.isAbsolute(local) ? local : path.join(home, 'AppData', 'Local');
  }
  const xdg = process.env.XDG_CACHE_HOME;
  return xdg && path.isAbsolute(xdg) ? xdg : path.join(home, '.cache');
}

if (typeof enableCompileCache === 'function' && !process.env.NODE_COMPILE_CACHE && process.env.NODE_DISABLE_COMPILE_CACHE !== '1') {
  try {
    const base = cacheBase(os.homedir());
    if (path.isAbsolute(base)) {
      enableCompileCache(path.join(base, 'R-IDE', 'node-compile-cache'));
    }
  } catch {
    // A service account without a home can still start the backend normally.
  }
}
