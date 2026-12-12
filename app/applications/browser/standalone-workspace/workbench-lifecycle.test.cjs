// SPDX-License-Identifier: MIT
'use strict';

const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const { connectTheiaService } = require('./connection.cjs');
const { remoteFileSystemPath } = require('@theia/filesystem/lib/common/remote-file-system-provider');

const execute = promisify(execFile);
const chromePath = process.env.RIDE_WORKSPACE_CHROME;
const name = 'workbench-handoff.txt';

function describe(bytes) {
    return { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

function processExists(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        if (error.code !== 'ESRCH') {
            throw error;
        }
        return false;
    }
}

async function processIdentity(child) {
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    const { stdout } = await execute('ps', ['-p', String(child.pid), '-o', 'lstart=']);
    const started = stdout.trim();
    assert.ok(started);
    return { pid: child.pid, started };
}

async function startProduct(main, fixture, workspace) {
    const home = path.join(fixture, 'home');
    const settings = path.join(home, 'theia');
    const temp = path.join(fixture, 'tmp');
    const plugins = path.join(fixture, 'plugins');
    await Promise.all([
        fs.mkdir(path.join(settings, 'deployedPlugins'), { recursive: true }),
        fs.mkdir(path.join(settings, 'plugins'), { recursive: true }),
        fs.mkdir(temp),
        fs.mkdir(plugins),
    ]);
    const command = [process.execPath, main, '--hostname', '127.0.0.1', '--port', '0', '--no-cluster', '--log-level=debug', `--plugins=local-dir:${plugins}`, workspace];
    const child = spawn(command[0], command.slice(1), {
        cwd: path.resolve(path.dirname(main), '../..'),
        env: {
            PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}`,
            LANG: process.env.LANG ?? 'en_US.UTF-8', HOME: home, TMPDIR: temp, THEIA_CONFIG_DIR: settings,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stopped = once(child, 'exit');
    let log = '';
    child.stderr.on('data', chunk => { log += chunk.toString(); });
    const ready = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Product Browser backend timed out.\n${log.slice(-4000)}`)), 15000);
        child.once('error', error => { clearTimeout(timer); reject(error); });
        child.once('exit', () => { clearTimeout(timer); reject(new Error(`Product Browser backend exited.\n${log.slice(-4000)}`)); });
        child.stdout.on('data', chunk => {
            log += chunk.toString();
            const found = /Theia app listening on (http:\/\/127\.0\.0\.1:\d+)\./.exec(log);
            if (found) {
                clearTimeout(timer);
                resolve(`${found[1]}/`);
            }
        });
    });
    return { child, command, ready, stopped, log: () => log };
}

async function openProductFile(browser, origin, workspace, marker, screenshot) {
    const page = await browser.newPage();
    const errors = [];
    const methods = new Set();
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', entry => {
        if (entry.type() === 'error') {
            errors.push(entry.text());
        }
    });
    const network = await page.createCDPSession();
    await network.send('Network.enable');
    network.on('Network.webSocketFrameSent', ({ response }) => {
        if (response.opcode === 2) {
            const frame = Buffer.from(response.payloadData, 'base64').toString();
            if (frame.includes(name)) {
                for (const match of frame.matchAll(/readFileStream|readFile|stat/g)) {
                    methods.add(match[0]);
                }
            }
        }
    });
    await page.setViewport({ width: 1280, height: 850 });
    const address = `${origin}#${encodeURI(workspace)}`;
    assert.equal((await page.goto(address)).status(), 200);
    try {
        await page.waitForSelector('.theia-ApplicationShell', { timeout: 15000 });
        await page.waitForFunction(fileName => Array.from(document.querySelectorAll('#files .theia-FileStatNode'))
            .some(node => node.textContent.trim() === fileName && node.getClientRects().length > 0), { timeout: 10000 }, name);
        await page.keyboard.down('Meta');
        try {
            await page.keyboard.press('p');
        } finally {
            await page.keyboard.up('Meta');
        }
        const query = await page.waitForSelector('.quick-input-widget input', { visible: true, timeout: 7500 });
        await query.type(name);
        await page.waitForFunction(fileName => Array.from(document.querySelectorAll('.quick-input-widget .monaco-list-row'))
            .some(row => row.textContent.includes(fileName)), { timeout: 7500 }, name);
        await page.keyboard.press('Enter');
        await page.waitForFunction(text => Array.from(document.querySelectorAll('.monaco-editor .view-line'))
            .some(line => line.textContent.includes(text)), { timeout: 8000 }, marker);
    } catch (error) {
        const state = await page.evaluate(() => ({
            navigator: document.querySelector('#files')?.innerText,
            quickInput: document.querySelector('.quick-input-widget')?.innerText,
            editors: Array.from(document.querySelectorAll('.monaco-editor .view-line')).map(line => line.textContent),
            tabs: Array.from(document.querySelectorAll('.lm-TabBar-tabLabel')).map(tab => tab.textContent),
        }));
        if (screenshot) {
            await page.screenshot({ path: screenshot.replace(/\.png$/, '-failure.png') });
        }
        throw new Error(`${error.message}\nProduct UI errors: ${errors.join(' | ')}\n${JSON.stringify(state)}`, { cause: error });
    }
    const title = await page.title();
    assert.ok(title.includes(name) && title.includes(path.basename(workspace)), title);
    if (screenshot) {
        await page.screenshot({ path: screenshot });
    }
    return {
        title, address: page.url(), marker, observedFileRpc: Array.from(methods),
    };
}

async function closeChrome(browser) {
    const child = browser.process();
    assert.ok(child?.pid);
    const exit = once(child, 'exit');
    await browser.close();
    const [exitCode, signal] = await exit;
    assert.equal(processExists(child.pid), false);
    return { pid: child.pid, exitCode, signal, processGone: true };
}

test('main R-IDE workbench exits before a separate process uses its original file RPC on the same backend', {
    skip: !chromePath, timeout: 65000,
}, async t => {
    const puppeteer = require('puppeteer');
    const main = path.resolve(process.env.RIDE_WORKBENCH_BACKEND ?? path.join(__dirname, '../lib/backend/main.js'));
    const frontend = path.resolve(path.dirname(main), '../frontend/bundle.js');
    const output = process.env.RIDE_WORKBENCH_RECEIPT_DIR && path.resolve(process.env.RIDE_WORKBENCH_RECEIPT_DIR);
    if (output) {
        await fs.mkdir(output, { recursive: true });
    }
    const fixture = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ride-workbench-lifecycle-')));
    const workspace = path.join(fixture, 'RIDE Closing Fixture');
    const currentFile = path.join(workspace, name);
    const replacementFile = path.join(fixture, 'replacement.txt');
    const initial = Buffer.from('RIDE_MAIN_WORKBENCH_UI_BEFORE\r\n临时工程，退出工作台后交给协议客户端。\r\n');
    const changed = Buffer.from('RIDE_MAIN_WORKBENCH_RPC_AFTER\r\n独立进程通过 Theia 保存，原工作台重开可见。\r\n');
    await fs.mkdir(workspace);
    await Promise.all([fs.writeFile(currentFile, initial), fs.writeFile(replacementFile, changed)]);
    const receipt = { timeline: [] };
    function event(action, data) {
        receipt.timeline.push({ action, at: new Date().toISOString(), ...data });
    }
    const backend = await startProduct(main, fixture, workspace);
    t.after(async () => {
        if (processExists(backend.child.pid)) {
            backend.child.kill('SIGTERM');
            const watchdog = setTimeout(() => backend.child.kill('SIGKILL'), 6000);
            try {
                await backend.stopped;
            } finally {
                clearTimeout(watchdog);
            }
        }
        await fs.rm(fixture, { recursive: true, force: true });
        if (output) {
            await fs.writeFile(path.join(output, 'workbench-backend.log'), backend.log());
        }
    });
    const origin = await backend.ready;
    const identity = await processIdentity(backend.child);
    const browserOptions = { headless: true, executablePath: chromePath, userDataDir: path.join(fixture, 'chrome') };
    receipt.backend = {
        ...identity, origin, command: backend.command,
        artifacts: {
            backend: { path: main, ...describe(await fs.readFile(main)) },
            frontend: { path: frontend, ...describe(await fs.readFile(frontend)) },
        },
    };
    let cookie;
    const first = await puppeteer.launch(browserOptions);
    try {
        const ui = await openProductFile(first, origin, workspace, 'RIDE_MAIN_WORKBENCH_UI_BEFORE', output && path.join(output, 'workbench-before-close.png'));
        assert.ok(ui.observedFileRpc.some(method => method.startsWith('readFile')), JSON.stringify(ui));
        const token = (await first.defaultBrowserContext().cookies()).find(item => item.name === 'theia-connection-token');
        assert.equal(token?.httpOnly, true);
        cookie = `${token.name}=${token.value}`;
        event('real-workbench-opened-file', { ...ui, browserPid: first.process().pid, bytes: describe(initial) });
    } finally {
        const exit = await closeChrome(first);
        assert.deepEqual(await processIdentity(backend.child), identity);
        event('browser-exited-backend-still-running', { browser: exit, backend: identity });
    }

    await assert.rejects(connectTheiaService(origin, remoteFileSystemPath), /websocket error/i);
    event('unauthenticated-product-rpc-rejected', { channel: remoteFileSystemPath });
    const independent = [process.execPath, path.join(__dirname, 'workbench-roundtrip.cjs'), origin, currentFile, describe(initial).sha256, replacementFile];
    const { stdout } = await execute(independent[0], independent.slice(1), {
        env: { ...process.env, RIDE_WORKBENCH_CONNECTION_COOKIE: cookie }, timeout: 18000,
    });
    const rpc = JSON.parse(stdout);
    const closed = receipt.timeline.find(item => item.action === 'browser-exited-backend-still-running');
    assert.notEqual(rpc.pid, closed.browser.pid);
    assert.ok(Date.parse(rpc.startedAt) >= Date.parse(closed.at));
    assert.equal(rpc.channel, remoteFileSystemPath);
    assert.deepEqual(rpc.before, describe(initial));
    assert.deepEqual(rpc.after, describe(changed));
    assert.deepEqual(await fs.readFile(currentFile), changed);
    assert.deepEqual(await processIdentity(backend.child), identity);
    event('independent-rpc-read-save-reread', { command: independent, result: rpc, diskBytesMatch: true, backend: identity });

    const reopened = await puppeteer.launch(browserOptions);
    try {
        const ui = await openProductFile(reopened, origin, workspace, 'RIDE_MAIN_WORKBENCH_RPC_AFTER', output && path.join(output, 'workbench-after-reopen.png'));
        event('real-workbench-reopened-new-bytes', { ...ui, browserPid: reopened.process().pid, bytes: describe(changed) });
    } finally {
        await closeChrome(reopened);
    }
    assert.deepEqual(await processIdentity(backend.child), identity);
    assert.ok(!backend.log().includes(cookie.split('=')[1]));
    if (output) {
        await fs.writeFile(path.join(output, 'workbench-lifecycle.json'), `${JSON.stringify(receipt, null, 2)}\n`);
        await Promise.all([
            fs.writeFile(path.join(output, 'before.txt'), initial),
            fs.copyFile(currentFile, path.join(output, 'after.txt')),
        ]);
    }
    t.diagnostic(`Browser ${closed.browser.pid} exited, backend ${identity.pid} stayed online, independent Node ${rpc.pid} wrote and verified ${rpc.after.size} bytes with SHA-256 ${rpc.after.sha256}`);
});
