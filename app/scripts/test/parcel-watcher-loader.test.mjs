import assert from 'node:assert/strict';
import test from 'node:test';

import { patchParcelWatcherBundleSource } from '../../applications/browser/tauri-src/parcel-watcher-loader.mjs';

const nativeRequire = 'require("./native/watcher.node")';

test('patches Theia 1.77 Parcel watcher dynamic native loader', () => {
    const source = `
var watcher_default;
var init_watcher = __esm({
  "node_modules/@parcel/watcher-darwin-arm64/watcher.node"() {
    watcher_default = "./native/watcher.node";
  }
});
var require_watcher = __commonJS({
  "node-file:/workspace/node_modules/@parcel/watcher-darwin-arm64/watcher.node"(exports2, module2) {
    init_watcher();
    try {
      module2.exports = require(watcher_default);
    } catch {
      throw new Error('Could not load native module from "watcher.node"');
    }
  }
});`;

    const patched = patchParcelWatcherBundleSource(source);

    assert.match(patched, /module2\.exports = require\("\.\/native\/watcher\.node"\)/);
    assert.doesNotMatch(patched, /module2\.exports = require\(watcher_default\)/);
});

test('patches the minified production Parcel watcher loader', () => {
    const source = 'var sCi,oCi=ce(()=>{sCi="./native/watcher.node"});var lCi=m((Tzl,aCi)=>{oCi();try{aCi.exports=require(sCi)}catch{throw new Error(\'Could not load native module from "watcher.node"\')}});';

    const patched = patchParcelWatcherBundleSource(source);

    assert.match(patched, /aCi\.exports=require\("\.\/native\/watcher\.node"\)/);
    assert.doesNotMatch(patched, /aCi\.exports=require\(sCi\)/);
});

test('patches the older direct Parcel watcher path export', () => {
    const source = 'module2.exports = "./native/watcher.node";';
    const patched = patchParcelWatcherBundleSource(source);

    assert.equal(patched, `module2.exports=${nativeRequire};`);
});

test('is idempotent after the backend bundle has been patched', () => {
    const source = `module2.exports = ${nativeRequire};`;

    assert.equal(patchParcelWatcherBundleSource(source), source);
});

test('fails closed for an unrecognized Parcel watcher loader', () => {
    assert.throws(
        () => patchParcelWatcherBundleSource('const watcherPath = "./native/watcher.node";'),
        /Unable to patch the Parcel watcher native module loader/,
    );
});

test('leaves bundles without a Parcel watcher native path unchanged', () => {
    const source = 'module.exports = require("some-other-native-module");';
    assert.equal(patchParcelWatcherBundleSource(source), source);
});
