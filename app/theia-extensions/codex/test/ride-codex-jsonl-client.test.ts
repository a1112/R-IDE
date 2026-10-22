/********************************************************************************
 * Copyright (C) 2026 R-IDE contributors.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RideCodexJsonlClient, RideCodexJsonlTransport } from '../src/node/ride-codex-jsonl-client';
import { RideCodexJsonlFramer } from '../src/node/ride-codex-jsonl-framer';
import type { RideCodexResponse } from '../src/node/ride-codex-message-validator';

test('framed output owns bytes independently of input and subsequent pushes', () => {
    for (const fragmented of [false, true]) {
        const framer = new RideCodexJsonlFramer(16);
        const first = Buffer.from(fragmented ? 'hel' : 'hello\r\nnext\n');
        const second = Buffer.from('lo\r\nnext\n');
        let lines = framer.push(first);
        if (fragmented) {
            first.fill(0);
            lines = framer.push(second);
        }
        first.fill(0);
        second.fill(0);
        framer.push(Buffer.from('later\n'));
        assert.deepEqual(lines.map(line => Buffer.from(line).toString()), ['hello', 'next']);
        lines[0].fill(0);
        assert.equal(Buffer.from(lines[1]).toString(), 'next');
    }
});

// @ts-expect-error A response must contain exactly one of result or error.
const missingResponsePayload: RideCodexResponse = { kind: 'response', id: 1 };
// @ts-expect-error A response cannot contain both result and error.
const ambiguousResponsePayload: RideCodexResponse = {
    kind: 'response',
    id: 1,
    result: true,
    error: { code: -32603, message: 'failure' }
};
void missingResponsePayload;
void ambiguousResponsePayload;

interface DisposableLike {
    dispose(): void;
}

class FakeTransport implements RideCodexJsonlTransport {
    closed = false;
    readonly writes: string[] = [];
    closeCalls = 0;
    protected readonly dataListeners = new Set<(chunk: Uint8Array) => void>();
    protected readonly exitListeners = new Set<(reason?: Error) => void>();

    write(data: string): void {
        if (this.closed) {
            throw new Error('write after close');
        }
        this.writes.push(data);
    }

    onData(listener: (chunk: Uint8Array) => void): DisposableLike {
        this.dataListeners.add(listener);
        return { dispose: () => this.dataListeners.delete(listener) };
    }

    onExit(listener: (reason?: Error) => void): DisposableLike {
        this.exitListeners.add(listener);
        return { dispose: () => this.exitListeners.delete(listener) };
    }

    close(): void {
        this.closeCalls += 1;
        this.closed = true;
    }

    emitData(data: string | Uint8Array): void {
        const chunk = typeof data === 'string' ? Buffer.from(data) : data;
        for (const listener of [...this.dataListeners]) {
            listener(chunk);
        }
    }

    exit(reason = new Error('transport exited')): void {
        this.closed = true;
        for (const listener of [...this.exitListeners]) {
            listener(reason);
        }
    }

    get listenerCount(): number {
        return this.dataListeners.size + this.exitListeners.size;
    }
}

class ThrowingWriteTransport extends FakeTransport {
    override write(_data: string): void {
        throw new Error('synchronous transport write failure');
    }
}

function parseWrite(transport: FakeTransport, index: number): Record<string, unknown> {
    return JSON.parse(transport.writes[index]) as Record<string, unknown>;
}

function wait(milliseconds: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
}

test('frames split and coalesced JSONL, CRLF, and split UTF-8 bytes', () => {
    const framer = new RideCodexJsonlFramer(128);
    const encoded = Buffer.from('{"text":"你"}\r\n{"second":true}\n');
    const character = encoded.indexOf(Buffer.from('你'));

    assert.deepEqual(framer.push(encoded.subarray(0, character + 1)), []);
    const lines = framer.push(encoded.subarray(character + 1));

    assert.deepEqual(lines.map(line => Buffer.from(line).toString('utf8')), [
        '{"text":"你"}',
        '{"second":true}'
    ]);
});

test('buffers many small fragments without materializing the whole line on every push', () => {
    const framer = new RideCodexJsonlFramer(16 * 1024);
    const internals = framer as unknown as {
        joinBuffered: (...args: unknown[]) => Buffer;
    };
    const originalJoin = internals.joinBuffered.bind(framer);
    let joinCalls = 0;
    internals.joinBuffered = (...args: unknown[]) => {
        joinCalls += 1;
        return originalJoin(...args);
    };

    for (let index = 0; index < 4_096; index += 1) {
        assert.deepEqual(framer.push(Buffer.from('x')), []);
    }
    assert.equal(joinCalls, 0, 'partial lines must not be repeatedly materialized');

    const lines = framer.push(Buffer.from('\n'));
    assert.equal(joinCalls, 1, 'a complete fragmented line is materialized once');
    assert.equal(Buffer.from(lines[0]).toString(), 'x'.repeat(4_096));
});

test('rejects an overlong byte line before it can be parsed', async () => {
    const framer = new RideCodexJsonlFramer(4);
    assert.throws(() => framer.push(Buffer.from('12345')), /maximum byte length/i);

    const transport = new FakeTransport();
    const client = new RideCodexJsonlClient(transport, { maxLineBytes: 8 });
    const pending = client.request('initialize', {});

    transport.emitData('{not-json-but-too-long}\n');

    await assert.rejects(pending, /maximum byte length/i);
    assert.equal(transport.closeCalls, 1);
    client.dispose();
});

test('uses monotonic IDs, enforces max pending, and correlates out-of-order responses', async () => {
    const transport = new FakeTransport();
    const client = new RideCodexJsonlClient(transport, { maxPending: 2 });

    const first = client.request('initialize', { clientInfo: { name: 'R-IDE' } });
    const second = client.request('account/read', {});
    await assert.rejects(client.request('model/list', {}), /maximum pending/i);

    assert.equal(parseWrite(transport, 0).id, 1);
    assert.equal(parseWrite(transport, 1).id, 2);
    assert.equal(transport.writes.length, 2);

    transport.emitData('{"id":2,"result":{"account":"ready"}}\n{"id":1,"result":{"initialized":true}}\n');
    assert.deepEqual(await second, { account: 'ready' });
    assert.deepEqual(await first, { initialized: true });
    client.dispose();
});

test('rejects non-reviewed client methods and never wraps request IDs', async () => {
    const transport = new FakeTransport();
    const client = new RideCodexJsonlClient(transport, { initialRequestId: Number.MAX_SAFE_INTEGER });
    const unsafeRequest = client.request as (method: string, params: unknown) => Promise<unknown>;

    await assert.rejects(unsafeRequest('experimentalFeature/list', {}), /unsupported client method/i);
    assert.equal(transport.writes.length, 0);

    const last = client.request('initialize', {});
    assert.equal(parseWrite(transport, 0).id, Number.MAX_SAFE_INTEGER);
    transport.emitData(`${JSON.stringify({ id: Number.MAX_SAFE_INTEGER, result: true })}\n`);
    assert.equal(await last, true);
    await assert.rejects(client.request('account/read', {}), /request ID space exhausted/i);
    assert.equal(transport.writes.length, 1);
    client.dispose();
});

test('dispatches reviewed notifications and bounds unknown diagnostics', async () => {
    const transport = new FakeTransport();
    const client = new RideCodexJsonlClient(transport, { maxDiagnostics: 2 });
    const notifications: Array<{ method: string; params: unknown }> = [];
    const diagnostics: Array<{ code: string; message: string }> = [];
    client.onNotification(notification => notifications.push(notification));
    client.onDiagnostic(diagnostic => diagnostics.push(diagnostic));

    transport.emitData(`${JSON.stringify({ method: 'thread/started', params: { thread: 'one' } })}\n`);
    transport.emitData(`${JSON.stringify({ method: 'experimental/secret', params: { apiKey: 'must-not-leak' } })}\n`);
    transport.emitData(`${JSON.stringify({ method: 'experimental/secret', params: { apiKey: 'must-not-leak' } })}\n`);
    transport.emitData(`${JSON.stringify({ method: 'future/one', params: { token: 'also-secret' } })}\n`);
    transport.emitData(`${JSON.stringify({ method: 'future/two', params: {} })}\n`);

    assert.deepEqual(notifications, [{ method: 'thread/started', params: { thread: 'one' } }]);
    assert.equal(diagnostics.length, 2);
    assert.ok(diagnostics.every(diagnostic => diagnostic.code === 'unknown-server-notification'));
    assert.ok(diagnostics.every(diagnostic => diagnostic.message.length <= 160));
    assert.ok(diagnostics.every(diagnostic => !/must-not-leak|also-secret|apiKey|token/.test(diagnostic.message)));

    const pending = client.request('account/read', {});
    transport.emitData(`${JSON.stringify({ id: parseWrite(transport, 0).id, result: { ok: true } })}\n`);
    assert.deepEqual(await pending, { ok: true });
    client.dispose();
});

test('confirmed notifications reuse the reviewed serializer and support synchronous transports', async () => {
    const transport = new FakeTransport();
    const client = new RideCodexJsonlClient(transport);

    await client.notifyConfirmed('initialized', { ready: true });
    assert.deepEqual(parseWrite(transport, 0), {
        method: 'initialized',
        params: { ready: true }
    });

    const unsafeNotify = client.notifyConfirmed.bind(client) as (method: string, params: unknown) => Promise<void>;
    await assert.rejects(unsafeNotify('future/unreviewed', {}), /unsupported client notification/i);
    assert.equal(transport.writes.length, 1);
    client.dispose();
});

test('confirmed notifications reject synchronous and asynchronous transport write failures without pending work', async t => {
    await t.test('synchronous fallback write', async () => {
        const transport = new ThrowingWriteTransport();
        const client = new RideCodexJsonlClient(transport);

        await assert.rejects(client.notifyConfirmed('initialized', {}), /transport write failed/i);
        assert.equal(client.pendingCount, 0);
        assert.equal(transport.listenerCount, 0);
        assert.equal(transport.closeCalls, 1);
    });

    await t.test('asynchronous confirmed write', async () => {
        class RejectingConfirmedTransport extends FakeTransport {
            writeConfirmed(data: string): Promise<void> {
                this.writes.push(data);
                return Promise.reject(new Error('asynchronous confirmed write failure'));
            }
        }
        const transport = new RejectingConfirmedTransport();
        const client = new RideCodexJsonlClient(transport);

        await assert.rejects(client.notifyConfirmed('initialized', {}), /transport write failed/i);
        assert.equal(client.pendingCount, 0);
        assert.equal(transport.listenerCount, 0);
        assert.equal(transport.closeCalls, 1);
    });
});

test('bounds unknown-notification diagnostics without retaining untrusted method strings', () => {
    const transport = new FakeTransport();
    const client = new RideCodexJsonlClient(transport, { maxDiagnostics: 1 });
    const diagnostics: Array<{ code: string; message: string }> = [];
    const longMethod = `future/${'sensitive-method-name-'.repeat(8_192)}`;
    client.onDiagnostic(diagnostic => diagnostics.push(diagnostic));

    for (let index = 0; index < 8; index += 1) {
        transport.emitData(`${JSON.stringify({ method: longMethod, params: { secret: `value-${index}` } })}\n`);
    }

    assert.equal(diagnostics.length, 1);
    assert.ok(diagnostics.every(diagnostic => !diagnostic.message.includes(longMethod)));
    const retainsMethodInASet = Object.values(client as unknown as Record<string, unknown>)
        .some(value => value instanceof Set && value.has(longMethod));
    assert.equal(retainsMethodInASet, false, 'the client must not retain untrusted method strings');
    client.dispose();
});

test('dispatches approved server requests and replies method-not-found to unknown requests', () => {
    const transport = new FakeTransport();
    const client = new RideCodexJsonlClient(transport);
    const requests: Array<{ id: string | number; method: string; params: unknown }> = [];
    client.onServerRequest(request => requests.push(request));

    transport.emitData(`${JSON.stringify({
        id: 'approval-1',
        method: 'item/commandExecution/requestApproval',
        params: { command: 'npm test' }
    })}\n`);
    transport.emitData(`${JSON.stringify({
        id: 'approval-2',
        method: 'item/fileChange/requestApproval',
        params: { path: 'README.md' }
    })}\n`);
    transport.emitData(`${JSON.stringify({ id: 42, method: 'item/tool/requestUserInput', params: { secret: 'hidden' } })}\n`);
    transport.emitData(`${JSON.stringify({
        id: 'approval-3',
        method: 'item/commandExecution/requestApproval',
        params: { command: 'npm run lint' }
    })}\n`);

    assert.deepEqual(requests, [
        {
            id: 'approval-1',
            method: 'item/commandExecution/requestApproval',
            params: { command: 'npm test' }
        },
        {
            id: 'approval-2',
            method: 'item/fileChange/requestApproval',
            params: { path: 'README.md' }
        },
        {
            id: 'approval-3',
            method: 'item/commandExecution/requestApproval',
            params: { command: 'npm run lint' }
        }
    ]);
    assert.deepEqual(parseWrite(transport, 0), {
        id: 42,
        error: { code: -32601, message: 'Method not found' }
    });

    client.respond('approval-1', { decision: 'accept' });
    client.respond('approval-2', { decision: 'acceptForSession' });
    client.respondError('approval-3', -32000, 'Approval unavailable');
    assert.deepEqual(parseWrite(transport, 1), { id: 'approval-1', result: { decision: 'accept' } });
    assert.deepEqual(parseWrite(transport, 2), {
        id: 'approval-2', result: { decision: 'acceptForSession' }
    });
    assert.deepEqual(parseWrite(transport, 3), {
        id: 'approval-3',
        error: { code: -32000, message: 'Approval unavailable' }
    });
    client.dispose();
});

test('owns inbound request IDs by exact JSON type and consumes each response authority once', () => {
    const transport = new FakeTransport();
    const client = new RideCodexJsonlClient(transport);
    const ownership = client as unknown as { ownsServerRequest(id: string | number): boolean };
    const requests: Array<string | number> = [];
    client.onServerRequest(request => requests.push(request.id));

    for (const id of ['7', 7] as const) {
        transport.emitData(`${JSON.stringify({
            id,
            method: 'item/commandExecution/requestApproval',
            params: { itemId: String(id) }
        })}\n`);
        assert.equal(ownership.ownsServerRequest(id), true);
    }
    assert.deepEqual(requests, ['7', 7]);

    client.respond('7', { decision: 'accept' });
    client.respondError(7, -32000, 'Approval unavailable');
    assert.equal(ownership.ownsServerRequest('7'), false);
    assert.equal(ownership.ownsServerRequest(7), false);
    assert.equal(transport.writes.length, 2);
    assert.deepEqual(parseWrite(transport, 0), { id: '7', result: { decision: 'accept' } });
    assert.deepEqual(parseWrite(transport, 1), {
        id: 7,
        error: { code: -32000, message: 'Approval unavailable' }
    });

    for (const id of ['7', 7, 'unknown'] as const) {
        assert.throws(() => client.respond(id, { decision: 'decline' }), /request|ownership|pending|response/i);
        assert.throws(() => client.respondError(id, -32603, 'replay'), /request|ownership|pending|response/i);
    }
    assert.equal(transport.writes.length, 2);
    client.dispose();
});

test('treats a duplicate still-pending inbound ID and inbound-capacity overflow as fatal', async t => {
    await t.test('duplicate ID', () => {
        const transport = new FakeTransport();
        const client = new RideCodexJsonlClient(transport);
        const requests: Array<string | number> = [];
        client.onServerRequest(request => requests.push(request.id));
        const envelope = `${JSON.stringify({
            id: 'duplicate', method: 'item/fileChange/requestApproval', params: {}
        })}\n`;

        transport.emitData(envelope);
        transport.emitData(envelope);

        assert.deepEqual(requests, ['duplicate']);
        assert.equal(transport.closeCalls, 1);
        assert.equal(transport.writes.length, 0);
        client.respond('duplicate', { decision: 'accept' });
        assert.equal(transport.writes.length, 0);
    });

    await t.test('bounded inbound registry', () => {
        const transport = new FakeTransport();
        const client = new RideCodexJsonlClient(transport, { maxPending: 1 });
        const requests: Array<string | number> = [];
        client.onServerRequest(request => requests.push(request.id));

        for (const id of ['first', 'second']) {
            transport.emitData(`${JSON.stringify({
                id, method: 'item/commandExecution/requestApproval', params: {}
            })}\n`);
        }

        assert.deepEqual(requests, ['first']);
        assert.equal(transport.closeCalls, 1);
        assert.equal(transport.writes.length, 0);
    });
});

test('registers unsupported requests before auto-response and rejects response replay', () => {
    const transport = new FakeTransport();
    const client = new RideCodexJsonlClient(transport);

    transport.emitData(`${JSON.stringify({
        id: 'unsupported', method: 'item/tool/requestUserInput', params: {}
    })}\n`);

    assert.deepEqual(parseWrite(transport, 0), {
        id: 'unsupported', error: { code: -32601, message: 'Method not found' }
    });
    assert.throws(
        () => client.respond('unsupported', { decision: 'accept' }),
        /request|ownership|pending|response/i
    );
    assert.equal(transport.writes.length, 1);
    client.dispose();
});

test('settles listener failures once and clears inbound ownership on exit', () => {
    const transport = new FakeTransport();
    const client = new RideCodexJsonlClient(transport);
    const ownership = client as unknown as { ownsServerRequest(id: string | number): boolean };
    const diagnostics: string[] = [];
    client.onDiagnostic(diagnostic => diagnostics.push(diagnostic.code));
    client.onServerRequest(() => {
        throw new Error('listener failed');
    });

    transport.emitData(`${JSON.stringify({
        id: 'listener-failure', method: 'item/fileChange/requestApproval', params: {}
    })}\n`);
    assert.deepEqual(parseWrite(transport, 0), {
        id: 'listener-failure', error: { code: -32603, message: 'Internal error' }
    });
    assert.deepEqual(diagnostics, ['server-request-listener-error']);
    assert.equal(ownership.ownsServerRequest('listener-failure'), false);

    transport.emitData(`${JSON.stringify({
        id: 'exit-owned', method: 'item/fileChange/requestApproval', params: {}
    })}\n`);
    assert.equal(ownership.ownsServerRequest('exit-owned'), false,
        'the throwing listener must settle every request before returning');
    transport.exit();
    assert.equal(ownership.ownsServerRequest('exit-owned'), false);
    assert.equal(transport.writes.length, 2);
});

test('settles an asynchronous inbound listener rejection without an unhandled replay', async () => {
    const transport = new FakeTransport();
    const client = new RideCodexJsonlClient(transport);
    const ownership = client as unknown as { ownsServerRequest(id: string | number): boolean };
    const diagnostics: string[] = [];
    client.onDiagnostic(diagnostic => diagnostics.push(diagnostic.code));
    client.onServerRequest(async () => {
        throw new Error('asynchronous listener failure');
    });

    transport.emitData(`${JSON.stringify({
        id: 'async-listener-failure', method: 'item/fileChange/requestApproval', params: {}
    })}\n`);
    await Promise.resolve();
    await Promise.resolve();

    assert.deepEqual(parseWrite(transport, 0), {
        id: 'async-listener-failure', error: { code: -32603, message: 'Internal error' }
    });
    assert.deepEqual(diagnostics, ['server-request-listener-error']);
    assert.equal(ownership.ownsServerRequest('async-listener-failure'), false);
    assert.equal(transport.writes.length, 1);
    client.dispose();
});

test('confirmed inbound responses consume ownership before exactly one write', async () => {
    const transport = new FakeTransport();
    const client = new RideCodexJsonlClient(transport);
    client.onServerRequest(() => undefined);
    transport.emitData(`${JSON.stringify({
        id: 'confirmed', method: 'item/commandExecution/requestApproval', params: {}
    })}\n`);

    await client.respondConfirmed('confirmed', { decision: 'cancel' });
    await assert.rejects(
        client.respondConfirmed('confirmed', { decision: 'accept' }),
        /request|ownership|pending|response/i
    );
    assert.equal(transport.writes.length, 1);
    assert.deepEqual(parseWrite(transport, 0), {
        id: 'confirmed', result: { decision: 'cancel' }
    });
    client.dispose();
});

test('validates outbound response IDs and errors before writing complete envelopes', () => {
    const transport = new FakeTransport();
    const client = new RideCodexJsonlClient(transport);
    client.onServerRequest(() => undefined);
    transport.emitData(`${JSON.stringify({
        id: 'approval-1', method: 'item/commandExecution/requestApproval', params: {}
    })}\n`);

    client.respond('approval-1', undefined);
    assert.deepEqual(parseWrite(transport, 0), { id: 'approval-1', result: null });

    const invalidIds: unknown[] = [NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, '', 'x'.repeat(8_192)];
    for (const id of invalidIds) {
        assert.throws(() => client.respond(id as string | number, true), /request ID/i);
        assert.throws(() => client.respondError(id as string | number, -32603, 'failure'), /request ID/i);
    }
    transport.emitData(`${JSON.stringify({
        id: 'approval-2', method: 'item/commandExecution/requestApproval', params: {}
    })}\n`);
    for (const code of [NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        assert.throws(() => client.respondError('approval-2', code, 'failure'), /error code/i);
    }
    assert.throws(
        () => client.respondError('approval-2', -32603, 42 as unknown as string),
        /error message/i
    );
    assert.throws(
        () => client.respondError('approval-2', -32603, 'x'.repeat(65_536)),
        /error message/i
    );
    assert.equal(transport.writes.length, 1);
    client.dispose();
});

test('rejects lossy request params without closing the connection', async t => {
    const cases: ReadonlyArray<readonly [string, unknown]> = [
        ['symbol', Symbol('must-not-leak')],
        ['function', function mustNotLeak(): void { /* no-op */ }],
        ['toJSON returning undefined', { toJSON: () => undefined, secret: 'must-not-leak' }]
    ];

    for (const [label, params] of cases) {
        await t.test(label, async () => {
            const transport = new FakeTransport();
            const client = new RideCodexJsonlClient(transport);
            let rejectionCount = 0;
            const invalid = client.request('initialize', params, 10).catch(error => {
                rejectionCount += 1;
                throw error;
            });

            await assert.rejects(invalid, error => {
                assert.match((error as Error).message, /serialize/i);
                assert.doesNotMatch((error as Error).message, /must-not-leak/i);
                return true;
            });
            await wait(20);
            assert.equal(rejectionCount, 1);
            assert.equal(client.pendingCount, 0);
            assert.equal(transport.writes.length, 0);

            const valid = client.request('initialize', { clientInfo: { name: 'R-IDE' } });
            const request = parseWrite(transport, 0);
            assert.deepEqual(request.params, { clientInfo: { name: 'R-IDE' } });
            transport.emitData(`${JSON.stringify({ id: request.id, result: { ready: true } })}\n`);
            assert.deepEqual(await valid, { ready: true });
            client.dispose();
        });
    }
});

test('rejects lossy response results without closing the connection', async t => {
    const cases: ReadonlyArray<readonly [string, unknown]> = [
        ['symbol', Symbol('must-not-leak')],
        ['function', function mustNotLeak(): void { /* no-op */ }],
        ['toJSON returning undefined', { toJSON: () => undefined, secret: 'must-not-leak' }]
    ];

    for (const [label, result] of cases) {
        await t.test(label, () => {
            const transport = new FakeTransport();
            const client = new RideCodexJsonlClient(transport);
            client.onServerRequest(() => undefined);
            for (const id of ['approval-lossy', 'approval-safe', 'approval-empty']) {
                transport.emitData(`${JSON.stringify({
                    id, method: 'item/commandExecution/requestApproval', params: {}
                })}\n`);
            }

            assert.throws(() => client.respond('approval-lossy', result), error => {
                assert.match((error as Error).message, /serialize/i);
                assert.doesNotMatch((error as Error).message, /must-not-leak/i);
                return true;
            });
            assert.equal(transport.writes.length, 0);

            client.respond('approval-safe', { decision: 'accept' });
            client.respond('approval-empty', undefined);
            assert.deepEqual(parseWrite(transport, 0), {
                id: 'approval-safe',
                result: { decision: 'accept' }
            });
            assert.deepEqual(parseWrite(transport, 1), {
                id: 'approval-empty',
                result: null
            });
            client.dispose();
        });
    }
});

test('serialization and synchronous write failures clean pending requests and reject once', async t => {
    await t.test('circular and BigInt parameters', async () => {
        const transport = new FakeTransport();
        const client = new RideCodexJsonlClient(transport);
        const circular: Record<string, unknown> = { marker: 'must-not-appear-in-errors' };
        circular['must-not-appear-in-errors'] = circular;

        for (const params of [circular, { value: BigInt(1) }]) {
            let rejectionCount = 0;
            const request = client.request('initialize', params, 10).catch(error => {
                rejectionCount += 1;
                throw error;
            });
            await assert.rejects(request, error => {
                assert.doesNotMatch((error as Error).message, /must-not-appear-in-errors/);
                return true;
            });
            await wait(20);
            assert.equal(rejectionCount, 1);
            assert.equal(client.pendingCount, 0);
        }
        assert.equal(transport.writes.length, 0);
        client.dispose();
    });

    await t.test('transport write throws synchronously', async () => {
        const transport = new ThrowingWriteTransport();
        const client = new RideCodexJsonlClient(transport);
        let rejectionCount = 0;
        const request = client.request('initialize', {}, 10).catch(error => {
            rejectionCount += 1;
            throw error;
        });

        await assert.rejects(request, /transport write failed/i);
        await wait(20);
        assert.equal(rejectionCount, 1);
        assert.equal(client.pendingCount, 0);
        assert.equal(transport.listenerCount, 0);
        assert.equal(transport.closeCalls, 1);
    });
});

test('rolls back transport listener registration failures', () => {
    let dataListenerCount = 0;
    let dataDisposeCalls = 0;
    const transport: RideCodexJsonlTransport = {
        write: () => undefined,
        onData: () => {
            dataListenerCount += 1;
            return {
                dispose: () => {
                    dataDisposeCalls += 1;
                    dataListenerCount -= 1;
                }
            };
        },
        onExit: () => {
            throw new Error('exit listener registration failed');
        },
        close: () => undefined
    };

    assert.throws(() => new RideCodexJsonlClient(transport), /exit listener registration failed/i);
    assert.equal(dataDisposeCalls, 1);
    assert.equal(dataListenerCount, 0);
});

test('immediately disposes listeners returned after synchronous close callbacks', async t => {
    await t.test('synchronous data callback', async () => {
        let listenerCount = 0;
        let exitRegistrations = 0;
        let closeCalls = 0;
        const transport: RideCodexJsonlTransport = {
            write: () => undefined,
            onData: listener => {
                listenerCount += 1;
                listener(Buffer.from('{malformed}\n'));
                return { dispose: () => { listenerCount -= 1; } };
            },
            onExit: () => {
                exitRegistrations += 1;
                listenerCount += 1;
                return { dispose: () => { listenerCount -= 1; } };
            },
            close: () => { closeCalls += 1; }
        };

        const client = new RideCodexJsonlClient(transport);
        assert.equal(listenerCount, 0);
        assert.equal(exitRegistrations, 0);
        assert.equal(closeCalls, 1);
        await assert.rejects(client.request('initialize', {}), /closed|protocol/i);
    });

    await t.test('synchronous exit callback', async () => {
        let listenerCount = 0;
        const transport: RideCodexJsonlTransport = {
            write: () => undefined,
            onData: () => {
                listenerCount += 1;
                return { dispose: () => { listenerCount -= 1; } };
            },
            onExit: listener => {
                listenerCount += 1;
                listener(new Error('synchronous exit'));
                return { dispose: () => { listenerCount -= 1; } };
            },
            close: () => undefined
        };

        const client = new RideCodexJsonlClient(transport);
        assert.equal(listenerCount, 0);
        await assert.rejects(client.request('initialize', {}), /synchronous exit/i);
    });
});

test('treats reviewed server messages without params as fatal malformed envelopes', async t => {
    const cases: ReadonlyArray<{
        name: string;
        data: string;
        subscribe(client: RideCodexJsonlClient): () => number;
    }> = [
        {
            name: 'reviewed notification',
            data: '{"method":"thread/started"}\n',
            subscribe: client => {
                const notifications: unknown[] = [];
                client.onNotification(notification => notifications.push(notification));
                return () => notifications.length;
            }
        },
        {
            name: 'approved server request',
            data: '{"id":"approval-1","method":"item/commandExecution/requestApproval"}\n',
            subscribe: client => {
                const requests: unknown[] = [];
                client.onServerRequest(request => requests.push(request));
                return () => requests.length;
            }
        }
    ];

    for (const entry of cases) {
        await t.test(entry.name, async () => {
            const transport = new FakeTransport();
            const client = new RideCodexJsonlClient(transport);
            const dispatchCount = entry.subscribe(client);
            const pending = client.request('initialize', {});

            transport.emitData(entry.data);

            await assert.rejects(pending, /protocol|envelope|params/i);
            assert.equal(dispatchCount(), 0);
            assert.equal(client.pendingCount, 0);
            assert.equal(transport.closeCalls, 1);
            assert.equal(transport.listenerCount, 0);
            client.dispose();
            assert.equal(transport.closeCalls, 1);
        });
    }
});

test('rejects remote errors and cleans the pending request', async () => {
    const transport = new FakeTransport();
    const client = new RideCodexJsonlClient(transport);
    const pending = client.request('account/read', {});

    transport.emitData(`${JSON.stringify({ id: 1, error: { code: -32001, message: 'not signed in' } })}\n`);

    await assert.rejects(pending, error => {
        assert.equal((error as { code?: number }).code, -32001);
        assert.match((error as Error).message, /not signed in/);
        return true;
    });
    assert.equal(client.pendingCount, 0);
    client.dispose();
});

test('times out one request without closing the connection or retaining its timer', async () => {
    const transport = new FakeTransport();
    const client = new RideCodexJsonlClient(transport);
    const timedOut = client.request('initialize', {}, 10);
    await assert.rejects(timedOut, /timed out/i);
    assert.equal(client.pendingCount, 0);

    const next = client.request('account/read', {});
    const id = parseWrite(transport, 1).id;
    transport.emitData(`${JSON.stringify({ id, result: 'alive' })}\n`);
    assert.equal(await next, 'alive');
    client.dispose();
});

test('treats malformed JSON, invalid UTF-8, and invalid envelopes as fatal connection data', async t => {
    const cases: ReadonlyArray<{ name: string; data: string | Uint8Array }> = [
        { name: 'malformed JSON', data: '{bad-json}\n' },
        { name: 'invalid UTF-8', data: Uint8Array.from([0xc3, 0x28, 0x0a]) },
        { name: 'missing response payload', data: '{"id":1}\n' },
        { name: 'ambiguous response', data: '{"id":1,"result":true,"error":{"code":1,"message":"bad"}}\n' },
        { name: 'invalid error', data: '{"id":1,"error":{"code":"bad","message":1}}\n' },
        { name: 'unsafe error code', data: '{"id":1,"error":{"code":9007199254740992,"message":"bad"}}\n' },
        { name: 'invalid method', data: '{"method":1,"params":{}}\n' }
    ];

    for (const entry of cases) {
        await t.test(entry.name, async () => {
            const transport = new FakeTransport();
            const client = new RideCodexJsonlClient(transport);
            const pending = client.request('initialize', {});
            transport.emitData(entry.data);
            await assert.rejects(pending, /protocol|JSON|UTF-8|envelope/i);
            assert.equal(transport.closeCalls, 1);
            assert.equal(client.pendingCount, 0);
            assert.equal(transport.listenerCount, 0);
            client.dispose();
            assert.equal(transport.closeCalls, 1);
        });
    }
});

test('duplicate and unknown response IDs are fatal and reject remaining pending requests once', async t => {
    await t.test('duplicate response', async () => {
        const transport = new FakeTransport();
        const client = new RideCodexJsonlClient(transport);
        const first = client.request('initialize', {});
        const second = client.request('account/read', {});
        transport.emitData('{"id":1,"result":"first"}\n');
        assert.equal(await first, 'first');
        transport.emitData('{"id":1,"result":"duplicate"}\n');
        await assert.rejects(second, /unknown or duplicate response ID/i);
        assert.equal(transport.closeCalls, 1);
        client.dispose();
    });

    await t.test('unknown response', async () => {
        const transport = new FakeTransport();
        const client = new RideCodexJsonlClient(transport);
        const pending = client.request('initialize', {});
        transport.emitData('{"id":999,"result":true}\n');
        await assert.rejects(pending, /unknown or duplicate response ID/i);
        assert.equal(transport.closeCalls, 1);
        client.dispose();
    });
});

test('transport exit and idempotent disposal reject all pending and prevent later writes', async () => {
    const transport = new FakeTransport();
    const client = new RideCodexJsonlClient(transport);
    const first = client.request('initialize', {});
    const second = client.request('account/read', {});

    transport.exit(new Error('exit code: 1'));
    await assert.rejects(first, /exit code: 1/);
    await assert.rejects(second, /exit code: 1/);
    assert.equal(client.pendingCount, 0);
    assert.equal(transport.listenerCount, 0);

    client.dispose();
    client.dispose();
    client.respond('late', {});
    client.respondError('late', -32603, 'late');
    transport.emitData('{"method":"thread/started","params":{}}\n');
    await assert.rejects(client.request('model/list', {}), /closed|disposed/i);
    assert.equal(transport.writes.length, 2);
});

test('dispose rejects pending exactly once, clears listeners, and closes the transport once', async () => {
    const transport = new FakeTransport();
    const client = new RideCodexJsonlClient(transport);
    const pending = client.request('initialize', {}, 20);

    client.dispose();
    client.dispose();
    transport.exit();
    await wait(30);

    await assert.rejects(pending, /disposed/i);
    assert.equal(client.pendingCount, 0);
    assert.equal(transport.listenerCount, 0);
    assert.equal(transport.closeCalls, 1);
});
