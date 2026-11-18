const PARCEL_WATCHER_NATIVE_PATH = './native/watcher.node';
const PARCEL_WATCHER_NATIVE_REQUIRE = `require("${PARCEL_WATCHER_NATIVE_PATH}")`;

/**
 * Keep the Parcel watcher native loader relative to the bundled backend.
 *
 * Parcel 2.6 (used by Theia 1.77) emits a small ESM initializer which stores
 * the relative native path in a variable before the CommonJS wrapper calls
 * require(variable). Older esbuild output assigned the path directly to
 * module.exports. Both forms must resolve from lib/backend/native at runtime,
 * including when the backend is copied into the Tauri resources directory.
 */
export function patchParcelWatcherBundleSource(source) {
    if (typeof source !== 'string') {
        throw new TypeError('Parcel watcher bundle source must be a string.');
    }

    const directPathExport = /(\b[\w$]+\.exports)\s*=\s*(["'])\.\/native\/watcher\.node\2/g;
    let patched = source.replace(
        directPathExport,
        (_match, exportsExpression) => `${exportsExpression}=${PARCEL_WATCHER_NATIVE_REQUIRE}`,
    );

    // Theia 1.77 uses esbuild's generated __esm/__commonJS pair. Production
    // minification removes the original node_modules path and renames every
    // binding, so identify the exact native path first and then only redirect
    // an exports object which requires that binding.
    const nativeBindings = new Set(
        [...source.matchAll(/(?<![\w$.])([\w$]+)\s*=\s*(["'])\.\/native\/watcher\.node\2/g)]
            .map(match => match[1]),
    );
    const dynamicNativeLoader = /(\b[\w$]+\.exports\s*=\s*)require\(\s*([\w$]+)\s*\)/g;
    patched = patched.replace(
        dynamicNativeLoader,
        (match, exportsExpression, binding) => nativeBindings.has(binding)
            ? `${exportsExpression}${PARCEL_WATCHER_NATIVE_REQUIRE}`
            : match,
    );

    if (source.includes(PARCEL_WATCHER_NATIVE_PATH)) {
        const directNativeLoader = /\b[\w$]+\.exports\s*=\s*require\(\s*["']\.\/native\/watcher\.node["']\s*\)/;
        if (!directNativeLoader.test(patched)) {
            throw new Error('Unable to patch the Parcel watcher native module loader.');
        }
    }

    return patched;
}
