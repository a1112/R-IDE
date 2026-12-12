// SPDX-License-Identifier: MIT
'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { connectTheiaService, withDeadline } = require('./connection.cjs');
const { FileUri } = require('@theia/core/lib/common/file-uri');
const { RemoteFileSystemProxyFactory, remoteFileSystemPath } = require('@theia/filesystem/lib/common/remote-file-system-provider');

function describe(bytes) {
    return { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

async function main() {
    const [origin, workspaceFile, expected, input, ...excess] = process.argv.slice(2);
    if (!origin || !workspaceFile || !path.isAbsolute(workspaceFile) || !/^[a-f0-9]{64}$/.test(expected) || !input || excess.length) {
        throw new Error('Usage: node workbench-roundtrip.cjs ORIGIN ABSOLUTE_FILE SHA256 INPUT_FILE');
    }
    const url = new URL(origin);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/' ||
        url.username || url.password || url.search || url.hash) {
        throw new Error('Use the isolated product Browser loopback origin.');
    }
    const cookie = process.env.RIDE_WORKBENCH_CONNECTION_COOKIE;
    if (!/^theia-connection-token=[a-z0-9-]+$/i.test(cookie ?? '')) {
        throw new Error('Supply the isolated Browser connection cookie.');
    }
    delete process.env.RIDE_WORKBENCH_CONNECTION_COOKIE;
    const resource = FileUri.create(workspaceFile).toString();
    const bytes = await fs.readFile(input);
    const startedAt = new Date().toISOString();
    const { service, close } = await connectTheiaService(url, remoteFileSystemPath, cookie, new RemoteFileSystemProxyFactory());
    try {
        const before = Buffer.from(await withDeadline(service.readFile(resource), 'Product file read timed out.'));
        if (describe(before).sha256 !== expected) {
            throw new Error('The test file changed before the independent save.');
        }
        await withDeadline(service.writeFile(resource, bytes, { create: false, overwrite: true }), 'Product file save timed out.');
        const after = Buffer.from(await withDeadline(service.readFile(resource), 'Product file reread timed out.'));
        if (!after.equals(bytes)) {
            throw new Error('The product file reread differs from the bytes sent.');
        }
        console.log(JSON.stringify({
            pid: process.pid, startedAt, completedAt: new Date().toISOString(), channel: remoteFileSystemPath,
            resource, calls: ['readFile', 'writeFile', 'readFile'], before: describe(before), after: describe(after),
        }));
    } finally {
        close();
    }
}

main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
