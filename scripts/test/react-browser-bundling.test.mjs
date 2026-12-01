import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { browserReactAliases } from '../../app/applications/browser/ride-esbuild-dedupe.mjs';

const browserDirectory = path.resolve(import.meta.dirname, '../../app/applications/browser');
const browserRequire = createRequire(path.join(browserDirectory, 'package.json'));
const esbuild = browserRequire('esbuild');

test('browser React aliases share one runtime and retain the browser server export', async t => {
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'ride-react-browser-'));
    t.after(() => fs.rm(temporary, { recursive: true, force: true }));
    const nestedReact = path.join(temporary, 'node_modules/react');
    await fs.mkdir(nestedReact, { recursive: true });
    await fs.writeFile(path.join(nestedReact, 'package.json'), JSON.stringify({ name: 'react', main: 'index.js' }));
    await fs.writeFile(path.join(nestedReact, 'index.js'), "throw new Error('nested React must not load');\n");

    const result = await esbuild.build({
        absWorkingDir: browserDirectory,
        stdin: {
            contents: `
                import React from 'react';
                import { renderToStaticMarkup } from 'react-dom/server';
                function Component() {
                    const [text] = React.useState('ready');
                    return React.createElement('p', null, text);
                }
                globalThis.rendered = renderToStaticMarkup(React.createElement(Component));
            `,
            resolveDir: temporary,
            loader: 'js',
        },
        alias: browserReactAliases,
        platform: 'browser',
        mainFields: ['browser', 'module', 'main'],
        bundle: true,
        format: 'iife',
        write: false,
        metafile: true,
    });

    const inputs = Object.keys(result.metafile.inputs).map(file => file.replaceAll('\\', '/'));
    assert.ok(inputs.some(file => file.endsWith('/react-dom/server.browser.js')));
    assert.equal(inputs.some(file => file.endsWith('/react-dom/server.node.js')), false);
    assert.equal(inputs.some(file => file.includes('async_hooks')), false);
    assert.equal(inputs.some(file => file.startsWith(temporary.replaceAll('\\', '/')) && file.includes('/node_modules/react/')), false);

    class TestMessageChannel {
        port1 = {};
        port2 = { postMessage() {} };
    }
    const context = { globalThis: {}, MessageChannel: TestMessageChannel, TextEncoder, ReadableStream };
    runInNewContext(result.outputFiles[0].text, context);
    assert.equal(context.globalThis.rendered, '<p>ready</p>');
});
