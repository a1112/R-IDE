// SPDX-License-Identifier: MIT
'use strict';

const { connectWorkspace, withDeadline } = require('./connection.cjs');

const workspaceName = document.querySelector('#workspace-name');
const form = document.querySelector('#open-file');
const relativePath = document.querySelector('#file-path');
const editor = document.querySelector('#file-content');
const save = document.querySelector('#save-file');
const refresh = document.querySelector('#refresh-file');
const status = document.querySelector('#status');
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

let service;
let current;
let busy = false;

function updateControls() {
    const activeFile = current?.path === relativePath.value;
    relativePath.disabled = !service || busy;
    form.querySelector('button').disabled = !service || busy;
    editor.readOnly = !activeFile || busy;
    save.disabled = refresh.disabled = !activeFile || busy;
}

function setStatus(message, state) {
    status.textContent = message;
    status.dataset.state = state;
}

async function run(operation) {
    if (busy) {
        return;
    }
    busy = true;
    updateControls();
    try {
        await operation();
    } catch (error) {
        setStatus(error.message, 'error');
    } finally {
        busy = false;
        updateControls();
    }
}

async function readFile(file) {
    const result = await withDeadline(service.readFile(file), '读取超时。');
    const text = decoder.decode(result.bytes);
    editor.value = text;
    current = {
        ...result,
        editorValue: editor.value,
        crlf: text.includes('\r\n') && !/[\r\n]/.test(text.replaceAll('\r\n', '')),
    };
    sessionStorage.setItem('ride-workspace-file-v1', file);
    setStatus(`已读取 ${result.bytes.byteLength} 字节`, 'read');
}

form.addEventListener('submit', event => {
    event.preventDefault();
    void run(() => readFile(relativePath.value));
});
relativePath.addEventListener('input', updateControls);
refresh.addEventListener('click', () => void run(() => readFile(current.path)));
save.addEventListener('click', () => void run(async () => {
    const text = editor.value;
    const bytes = text === current.editorValue ? current.bytes : encoder.encode(current.crlf ? text.replaceAll('\n', '\r\n') : text);
    const result = await withDeadline(service.saveFile(current.path, current.revision, bytes), '保存超时。重读文件后再试。');
    current = { ...current, ...result, bytes, editorValue: text };
    setStatus(`已保存 ${result.byteLength} 字节`, 'saved');
}));

void run(async () => {
    const connection = await connectWorkspace(window.location.origin);
    window.addEventListener('pagehide', () => connection.close(), { once: true });
    service = connection.service;
    const info = await withDeadline(service.openWorkspace(), '工作区打开超时。');
    workspaceName.textContent = info.name;
    setStatus('工作区已打开', 'open');
    const lastPath = sessionStorage.getItem('ride-workspace-file-v1');
    if (lastPath) {
        relativePath.value = lastPath;
        await readFile(lastPath);
    }
});
