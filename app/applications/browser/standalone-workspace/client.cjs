// SPDX-License-Identifier: MIT
'use strict';

const fs = require('node:fs/promises');
const { parseArgs } = require('node:util');
const { connectWorkspace, withDeadline } = require('./connection.cjs');

async function main() {
    const { positionals: [base, command, file, ...excess], values } = parseArgs({
        allowPositionals: true,
        options: { revision: { type: 'string' }, input: { type: 'string' } },
    });
    if (excess.length || !base || !['open', 'read', 'save'].includes(command) ||
        (command === 'open' ? file !== undefined : !file) ||
        (command === 'save' ? !values.revision || !values.input : values.revision || values.input)) {
        throw new Error('Usage: node client.cjs ORIGIN open | read FILE | save FILE --revision SHA256 --input FILE');
    }
    const url = new URL(base);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/' ||
        url.username || url.password || url.search || url.hash) {
        throw new Error('Use the http://127.0.0.1:PORT/ origin printed by the server.');
    }
    const token = process.env.RIDE_WORKSPACE_TOKEN;
    if (!token) {
        throw new Error('Set RIDE_WORKSPACE_TOKEN to the workspace grant.');
    }
    const session = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
    });
    await session.body?.cancel();
    if (!session.ok) {
        throw new Error(`Workspace authorization failed (HTTP ${session.status}).`);
    }
    const cookie = session.headers.getSetCookie().find(value => value.startsWith('theia-connection-token='))?.split(';')[0];
    if (!cookie) {
        throw new Error('Theia did not issue a connection cookie.');
    }
    const { service, close } = await connectWorkspace(url, cookie);
    try {
        if (command === 'read') {
            const result = await withDeadline(service.readFile(file), 'The file read timed out.');
            process.stdout.write(result.bytes);
        } else if (command === 'save') {
            const bytes = await fs.readFile(values.input);
            const result = await withDeadline(service.saveFile(file, values.revision, bytes), 'The save timed out. Read the file before retrying.');
            console.log(JSON.stringify(result));
        } else {
            console.log(JSON.stringify(await withDeadline(service.openWorkspace(), 'Opening the workspace timed out.')));
        }
    } finally {
        close();
    }
}

main().catch(error => {
    console.error(error.data?.code ? `${error.data.code}: ${error.message}` : error.message);
    process.exitCode = 1;
});
