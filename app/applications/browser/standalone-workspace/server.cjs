// SPDX-License-Identifier: MIT
'use strict';

require('reflect-metadata');
const { timingSafeEqual } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { build } = require('esbuild');
const { Container } = require('@theia/core/shared/inversify');
const { BackendApplication, BackendApplicationServer } = require('@theia/core/lib/node');
const { EarlyExpressMiddleware } = require('@theia/core/lib/node/backend-application');
const { BackendApplicationConfigProvider } = require('@theia/core/lib/node/backend-application-config-provider');
const { backendApplicationModule } = require('@theia/core/lib/node/backend-application-module');
const { loggerBackendModule } = require('@theia/core/lib/node/logger-backend-module');
const { messagingBackendModule } = require('@theia/core/lib/node/messaging/messaging-backend-module');
const { BackendApplicationHosts } = require('@theia/core/lib/node/hosting/backend-application-hosts');
const backendHostingModule = require('@theia/core/lib/node/hosting/backend-hosting-module').default;
const { BrowserConnectionTokenBackendContribution } = require('@theia/core/lib/node/hosting/browser-connection-token');
const { WebsocketEndpoint } = require('@theia/core/lib/node/messaging/websocket-endpoint');
const { ConnectionContainerModule } = require('@theia/core/lib/node/messaging/connection-container-module');
const { WsRequestValidatorContribution } = require('@theia/core/lib/node/ws-request-validators');
const { ConnectionHandler } = require('@theia/core/lib/common/messaging/handler');
const { RpcConnectionHandler } = require('@theia/core/lib/common/messaging/proxy-factory');
const { EncodingService } = require('@theia/core/lib/common/encoding-service');
const { DiskFileSystemProvider } = require('@theia/filesystem/lib/node/disk-file-system-provider');
const { FileSystemWatcherServer } = require('@theia/filesystem/lib/common/filesystem-watcher-protocol');
const { MAX_FILE_BYTES, SERVICE_PATH } = require('./protocol.cjs');
const { createWorkspace } = require('./workspace.cjs');

const host = '127.0.0.1';

function sameLoopbackOrigin(request) {
    const authority = `${host}:${request.socket.localPort}`;
    return request.headers.host === authority &&
        (request.headers.origin === undefined || request.headers.origin === `http://${authority}`);
}

function createCredentialCheck(token) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token) ||
        Buffer.from(token, 'base64url').toString('base64url') !== token) {
        throw new Error('Set RIDE_WORKSPACE_TOKEN to 32 random bytes encoded as base64url.');
    }
    const credentials = [
        Buffer.from(`Bearer ${token}`),
        Buffer.from(`Basic ${Buffer.from(`ride:${token}`).toString('base64')}`),
    ];
    return header => {
        const supplied = Buffer.from(header ?? '');
        return credentials.some(expected => expected.length === supplied.length && timingSafeEqual(expected, supplied));
    };
}

function protectRoutes(browserToken, credentialMatches) {
    return (req, res, next) => {
        if (!sameLoopbackOrigin(req)) {
            return res.sendStatus(403);
        }
        if (!['/', '/client.js'].includes(req.path) || !['GET', 'HEAD'].includes(req.method)) {
            return res.sendStatus(404);
        }
        res.set({
            'Cache-Control': 'no-store',
            'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self' ws://${req.headers.host}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
            'Referrer-Policy': 'no-referrer',
            'X-Content-Type-Options': 'nosniff',
        });
        if (!credentialMatches(req.headers.authorization) && !browserToken.allowWsUpgrade(req)) {
            return res.set('WWW-Authenticate', `Basic realm="R-IDE workspace ${req.socket.localPort}"`).sendStatus(401);
        }
        next();
    };
}

async function main() {
    const { positionals, values } = parseArgs({
        allowPositionals: true,
        options: { port: { type: 'string', default: '0' } },
    });
    if (positionals.length !== 1 || !/^\d{1,5}$/.test(values.port) || Number(values.port) > 65535) {
        throw new Error('Usage: node server.cjs WORKSPACE_DIRECTORY [--port PORT]');
    }
    const credentialMatches = createCredentialCheck(process.env.RIDE_WORKSPACE_TOKEN);
    delete process.env.RIDE_WORKSPACE_TOKEN;
    BackendApplicationConfigProvider.set({ frontendConnectionTimeout: 0 });
    const container = new Container();
    container.load(backendApplicationModule, messagingBackendModule, loggerBackendModule, backendHostingModule);
    // In the scoped host, publish only the workspace service. Default Theia RPCs include OS facilities.
    container.unbind(ConnectionHandler);
    container.unbind(ConnectionContainerModule);
    container.bind(EncodingService).toSelf().inSingletonScope();
    // v1 refreshes reads on demand. No file-watch service or worker is exposed.
    container.bind(FileSystemWatcherServer).toConstantValue({ setClient() {}, dispose() {} });
    container.bind(DiskFileSystemProvider).toSelf().inSingletonScope();
    const disk = container.get(DiskFileSystemProvider);
    const workspace = await createWorkspace(positionals[0], disk);
    container.bind(ConnectionHandler).toConstantValue(new RpcConnectionHandler(SERVICE_PATH, () => workspace));
    container.bind(WsRequestValidatorContribution).toConstantValue({ allowWsUpgrade: sameLoopbackOrigin });
    // The scoped origin is fixed by the listening socket, independently of the normal workbench host list.
    container.rebind(BackendApplicationHosts).toConstantValue({ hasKnownHosts: () => false });
    const browserToken = container.get(BrowserConnectionTokenBackendContribution);
    container.get(EarlyExpressMiddleware).handlers.push(protectRoutes(browserToken, credentialMatches));
    container.get(WebsocketEndpoint).maxHttpBufferSize = MAX_FILE_BYTES + 65536;

    const html = await readFile(path.join(__dirname, 'index.html'), 'utf8');
    const { outputFiles: [script] } = await build({
        entryPoints: [path.join(__dirname, 'browser-client.cjs')],
        bundle: true,
        write: false,
        platform: 'browser',
        target: 'es2022',
        define: { 'process.env.NODE_ENV': '"production"' },
    });
    container.bind(BackendApplicationServer).toConstantValue({
        configure: app => {
            app.disable('x-powered-by');
            app.get('/', (_, res) => res.type('html').send(html));
            app.get('/client.js', (_, res) => res.type('application/javascript').send(script.text));
        },
        onStop: () => disk.dispose(),
    });
    const server = await container.get(BackendApplication).start(Number(values.port), host);
    process.stdout.write(`R-IDE workspace v1 http://${host}:${server.address().port}/\n`);
}

main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
