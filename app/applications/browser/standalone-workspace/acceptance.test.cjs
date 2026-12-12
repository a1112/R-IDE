// SPDX-License-Identifier: MIT
'use strict';

const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { after, before, test } = require('node:test');
const { connectWorkspace } = require('./connection.cjs');

const execute = promisify(execFile);
const token = randomBytes(32).toString('base64url');
let fixture;
let workspace;
let env;
let origin;
let backend;
let exited;
let backendLog = '';

function sha256(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

async function client(...args) {
    const result = await execute(process.execPath, [path.join(__dirname, 'client.cjs'), origin, ...args], {
        env, encoding: 'buffer', timeout: 8000,
    });
    return result.stdout;
}

before(async () => {
    fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'ride-workspace-v1-'));
    workspace = path.join(fixture, 'project');
    const home = path.join(fixture, 'home');
    await Promise.all([fs.mkdir(path.join(workspace, 'docs'), { recursive: true }), fs.mkdir(home)]);
    env = { ...process.env, HOME: home, RIDE_WORKSPACE_TOKEN: token };
    backend = spawn(process.execPath, [path.join(__dirname, 'server.cjs'), workspace, '--port', '0'], {
        env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    exited = once(backend, 'exit');
    backend.stderr.on('data', chunk => { backendLog += chunk.toString(); });
    origin = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Workspace server timed out.\n${backendLog}`)), 15000);
        backend.once('error', reject);
        backend.once('exit', () => {
            clearTimeout(timer);
            reject(new Error(`Workspace server exited.\n${backendLog}`));
        });
        backend.stdout.on('data', chunk => {
            backendLog += chunk.toString();
            const ready = /^R-IDE workspace v1 (http:\/\/127\.0\.0\.1:\d+\/)$/m.exec(backendLog);
            if (ready) {
                clearTimeout(timer);
                resolve(ready[1]);
            }
        });
    });
});

after(async () => {
    if (backend?.exitCode === null) {
        backend.kill('SIGTERM');
        const watchdog = setTimeout(() => backend.kill('SIGKILL'), 6000);
        try {
            await exited;
        } finally {
            clearTimeout(watchdog);
        }
    }
    if (fixture) {
        await fs.rm(fixture, { recursive: true, force: true });
    }
    assert.doesNotMatch(backendLog, /Uncaught Exception|Could not initialize contribution/);
    assert.ok(!backendLog.includes(token));
});

test('denies unauthenticated HTTP and RPC and rejects an unrelated origin', async () => {
    for (const authorization of [undefined, 'Bearer invalid']) {
        const response = await fetch(origin, { headers: authorization ? { Authorization: authorization } : {} });
        assert.equal(response.status, 401);
        assert.deepEqual(response.headers.getSetCookie(), []);
    }
    const foreign = await fetch(origin, { headers: { Authorization: `Bearer ${token}`, Origin: 'http://127.0.0.1:1' } });
    assert.equal(foreign.status, 403);
    assert.deepEqual(foreign.headers.getSetCookie(), []);
    await assert.rejects(connectWorkspace(origin), /websocket error/i);

    const unsupported = await fetch(new URL('/files', origin), { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(unsupported.status, 404);
});

test('Node consumer opens the grant, reads and saves binary bytes, and refuses stale or out-of-scope writes', async t => {
    const outside = path.join(fixture, 'sentinel.txt');
    const file = path.join(workspace, 'docs', 'protocol.bin');
    const input = path.join(fixture, 'incoming.bin');
    const initial = Buffer.from([0, 1, 127, 255]);
    const changed = Buffer.from([255, 0, 128, 11, 10]);
    await fs.writeFile(outside, 'keep outside\n');
    await fs.symlink(outside, path.join(workspace, 'link.txt'));
    await fs.link(outside, path.join(workspace, 'hardlink.txt'));
    await fs.writeFile(file, initial, { mode: 0o640 });
    await fs.writeFile(input, changed);

    assert.deepEqual(JSON.parse(await client('open')), { version: 1, name: 'project', maxFileBytes: 1048576 });
    assert.deepEqual(await client('read', 'docs/protocol.bin'), initial);
    const result = JSON.parse(await client('save', 'docs/protocol.bin', '--revision', sha256(initial), '--input', input));
    assert.equal(result.revision, sha256(changed));
    assert.equal(result.byteLength, changed.length);
    assert.deepEqual(await client('read', 'docs/protocol.bin'), changed);
    assert.equal((await fs.stat(file)).mode & 0o777, 0o640);

    await assert.rejects(client('save', 'docs/protocol.bin', '--revision', sha256(initial), '--input', input), /REVISION_CONFLICT/);
    await assert.rejects(client('read', '../sentinel.txt'), /INVALID_PATH/);
    await assert.rejects(client('read', outside), /INVALID_PATH/);
    await assert.rejects(client('read', 'link.txt'), /ACCESS_DENIED/);
    await assert.rejects(client('save', 'hardlink.txt', '--revision', sha256(Buffer.from('keep outside\n')), '--input', input), /ACCESS_DENIED/);
    await assert.rejects(client('save', 'missing.txt', '--revision', sha256(initial), '--input', input), /NOT_FOUND/);
    assert.deepEqual(await fs.readFile(file), changed);
    assert.equal(await fs.readFile(outside, 'utf8'), 'keep outside\n');
    t.diagnostic(`protocol binary SHA-256 ${result.revision}`);
});

test('Chrome and the independent Node process read the same file before and after one browser save', {
    skip: !process.env.RIDE_WORKSPACE_CHROME,
}, async t => {
    const puppeteer = require('puppeteer');
    const file = path.join(workspace, 'docs', 'browser.txt');
    const initial = Buffer.from('R-IDE 工作区\r\n初始内容\r\n');
    const changed = Buffer.from('R-IDE 工作区\r\nChrome 保存一次 ✓\r\n');
    await fs.writeFile(file, initial);

    const browser = await puppeteer.launch({
        executablePath: process.env.RIDE_WORKSPACE_CHROME,
        headless: true,
        userDataDir: path.join(fixture, 'chrome-profile'),
    });
    try {
        const page = await browser.newPage();
        await page.authenticate({ username: 'ride', password: token });
        assert.equal((await page.goto(origin)).status(), 200);
        await page.waitForSelector('#status[data-state="open"]', { timeout: 8000 });
        assert.equal(await page.$eval('#workspace-name', node => node.textContent), 'project');
        await page.type('#file-path', 'docs/browser.txt');
        await page.click('#open-file button');
        await page.waitForSelector('#status[data-state="read"]', { timeout: 8000 });
        assert.equal(await page.$eval('#file-content', node => node.value), initial.toString().replaceAll('\r\n', '\n'));
        assert.deepEqual(await client('read', 'docs/browser.txt'), initial);

        await page.locator('#file-content').fill(changed.toString().replaceAll('\r\n', '\n'));
        await page.click('#save-file');
        await page.waitForSelector('#status[data-state="saved"]', { timeout: 8000 });
        assert.equal((await page.reload()).status(), 200);
        await page.waitForSelector('#status[data-state="read"]', { timeout: 8000 });
        assert.equal(await page.$eval('#file-content', node => node.value), changed.toString().replaceAll('\r\n', '\n'));
        assert.deepEqual(await client('read', 'docs/browser.txt'), changed);
        assert.deepEqual(await fs.readFile(file), changed);
        t.diagnostic(`browser PID ${browser.process().pid}, backend PID ${backend.pid}, before ${initial.length} bytes SHA-256 ${sha256(initial)}, after ${changed.length} bytes SHA-256 ${sha256(changed)}`);
    } finally {
        await browser.close();
    }
});
