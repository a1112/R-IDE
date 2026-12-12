// SPDX-License-Identifier: MIT
'use strict';

require('reflect-metadata');
require('@theia/core/lib/common/message-rpc');
const { io } = require('socket.io-client');
const { servicesPath } = require('@theia/core/lib/common/messaging/handler');
const { ConnectionManagementMessages } = require('@theia/core/lib/common/messaging/connection-management');
const { ChannelMultiplexer, ForwardingChannel } = require('@theia/core/lib/common/message-rpc/channel');
const { Uint8ArrayReadBuffer, Uint8ArrayWriteBuffer } = require('@theia/core/lib/common/message-rpc/uint8-array-message-buffer');
const { RpcProxyFactory } = require('@theia/core/lib/common/messaging/proxy-factory');
const { SERVICE_PATH } = require('./protocol.cjs');

function withDeadline(operation, message) {
    let timer;
    const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), 5000);
    });
    return Promise.race([operation, deadline]).finally(() => clearTimeout(timer));
}

async function connectTheiaService(origin, servicePath, cookie, factory = new RpcProxyFactory()) {
    const socket = io(new URL(servicesPath, origin).href, {
        autoConnect: false,
        reconnection: false,
        transports: ['websocket'],
        ...(cookie ? { extraHeaders: { Cookie: cookie } } : {}),
    });
    const channel = new ForwardingChannel('ride-workspace', () => socket.disconnect(), () => {
        const buffer = new Uint8ArrayWriteBuffer();
        buffer.onCommit(message => socket.send(message));
        return buffer;
    });
    socket.on('message', message => {
        const bytes = message instanceof Uint8Array ? message : new Uint8Array(message);
        channel.onMessageEmitter.fire(() => new Uint8ArrayReadBuffer(bytes));
    });
    socket.on('disconnect', reason => channel.onCloseEmitter.fire({ reason }));
    const multiplexer = new ChannelMultiplexer(channel);
    try {
        const handshake = new Promise((resolve, reject) => {
            socket.once('connect_error', reject);
            socket.once('disconnect', () => reject(new Error('The workspace connection closed.')));
            socket.once(ConnectionManagementMessages.INITIAL_CONNECT, resolve);
            socket.once('connect', () => socket.emit(ConnectionManagementMessages.INITIAL_CONNECT, globalThis.crypto.randomUUID()));
            socket.connect();
        });
        const serviceChannel = await withDeadline(handshake.then(() => multiplexer.open(servicePath)), 'The workspace connection timed out.');
        factory.listen(serviceChannel);
        return { service: factory.createProxy(), close: () => channel.close() };
    } catch (error) {
        channel.close();
        throw error;
    }
}

function connectWorkspace(origin, cookie) {
    return connectTheiaService(origin, SERVICE_PATH, cookie);
}

module.exports = { connectTheiaService, connectWorkspace, withDeadline };
