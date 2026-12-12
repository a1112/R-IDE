// SPDX-License-Identifier: MIT
'use strict';

const { createHash } = require('node:crypto');
const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { ApplicationError } = require('@theia/core/lib/common/application-error');
const { FileUri } = require('@theia/core/lib/common/file-uri');
const { MAX_FILE_BYTES, VERSION } = require('./protocol.cjs');

function workspaceError(code, message) {
    return ApplicationError.fromJson(-32061, { message, data: { code }, stack: 'R-IDE workspace v1' });
}

function revisionOf(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

async function fileOperation(run) {
    try {
        return await run();
    } catch (error) {
        if (ApplicationError.is(error)) {
            throw error;
        }
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
            throw workspaceError('NOT_FOUND', 'The requested file does not exist.');
        }
        if (['EACCES', 'EPERM', 'ELOOP', 'EROFS'].includes(error.code)) {
            throw workspaceError('ACCESS_DENIED', 'The requested file is not accessible.');
        }
        throw workspaceError('IO_ERROR', 'The workspace file operation failed.');
    }
}

async function createWorkspace(rootArgument, disk) {
    const root = await fs.realpath(rootArgument);
    const rootStat = await fs.stat(root);
    if (!rootStat.isDirectory()) {
        throw new Error('Pass a workspace directory to the server.');
    }

    async function checkRoot() {
        const currentRoot = await fs.lstat(root);
        if (currentRoot.dev !== rootStat.dev || currentRoot.ino !== rootStat.ino || !currentRoot.isDirectory()) {
            throw workspaceError('ACCESS_DENIED', 'The workspace root has changed.');
        }
    }

    async function checkFile(relativePath) {
        if (typeof relativePath !== 'string' || /[\\:\x00-\x1f\x7f]/.test(relativePath) ||
            relativePath.split('/').some(segment => !segment || segment === '.' || segment === '..')) {
            throw workspaceError('INVALID_PATH', 'Use a relative file path inside the workspace.');
        }
        await checkRoot();
        const file = path.join(root, relativePath);
        if (await fs.realpath(file) !== file) {
            throw workspaceError('ACCESS_DENIED', 'Linked paths are outside this file grant.');
        }
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.nlink !== 1) {
            throw workspaceError('ACCESS_DENIED', 'Only regular files with a single link can be opened.');
        }
        if (stat.size > MAX_FILE_BYTES) {
            throw workspaceError('FILE_TOO_LARGE', 'The file exceeds the workspace byte limit.');
        }
        return { file, stat };
    }

    async function read(relativePath) {
        const checked = await checkFile(relativePath);
        const handle = await disk.open(FileUri.create(checked.file), { create: false });
        const buffer = Buffer.alloc(checked.stat.size + 1);
        try {
            let length = 0;
            while (length < buffer.byteLength) {
                const count = await disk.read(handle, length, buffer, length, buffer.byteLength - length);
                if (count === 0) {
                    break;
                }
                length += count;
            }
            const after = await checkFile(relativePath);
            if (after.stat.dev !== checked.stat.dev || after.stat.ino !== checked.stat.ino ||
                after.stat.mtimeMs !== checked.stat.mtimeMs || after.stat.ctimeMs !== checked.stat.ctimeMs ||
                after.stat.size !== length) {
                throw workspaceError('REVISION_CONFLICT', 'The file changed while it was being read. Refresh and retry.');
            }
            const bytes = new Uint8Array(buffer.subarray(0, length));
            return { ...checked, bytes, revision: revisionOf(bytes) };
        } finally {
            await disk.close(handle);
        }
    }

    let pendingSave = Promise.resolve();
    function saveFile(relativePath, expectedRevision, bytes) {
        const save = pendingSave.then(() => fileOperation(async () => {
            if (typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision) || !(bytes instanceof Uint8Array)) {
                throw workspaceError('INVALID_ARGUMENT', 'Supply the current SHA-256 revision and file bytes.');
            }
            if (bytes.byteLength > MAX_FILE_BYTES) {
                throw workspaceError('FILE_TOO_LARGE', 'The file exceeds the workspace byte limit.');
            }
            const nextRevision = revisionOf(bytes);
            const current = await read(relativePath);
            if (current.revision !== expectedRevision) {
                throw workspaceError('REVISION_CONFLICT', 'The file has changed. Refresh before saving.');
            }
            await fs.access(current.file, constants.W_OK);
            const staging = await fs.mkdtemp(path.join(path.dirname(current.file), '.ride-save-'));
            try {
                const output = path.join(staging, 'content');
                await disk.writeFile(FileUri.create(output), bytes, { create: true, overwrite: false });
                if (revisionOf(await disk.readFile(FileUri.create(output))) !== nextRevision) {
                    throw workspaceError('IO_ERROR', 'The staged bytes could not be verified.');
                }
                await fs.chmod(output, current.stat.mode & 0o777);
                const beforeCommit = await read(relativePath);
                if (beforeCommit.revision !== expectedRevision || beforeCommit.stat.dev !== current.stat.dev ||
                    beforeCommit.stat.ino !== current.stat.ino) {
                    throw workspaceError('REVISION_CONFLICT', 'The file has changed. Refresh before saving.');
                }
                await fs.rename(output, current.file);
                return { path: relativePath, revision: nextRevision, byteLength: bytes.byteLength };
            } finally {
                await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
            }
        }));
        pendingSave = save.catch(() => undefined);
        return save;
    }

    return Object.freeze(Object.assign(Object.create(null), {
        openWorkspace: () => fileOperation(async () => {
            await checkRoot();
            return { version: VERSION, name: path.basename(root) || root, maxFileBytes: MAX_FILE_BYTES };
        }),
        readFile: relativePath => fileOperation(async () => {
            const { bytes, revision } = await read(relativePath);
            return { path: relativePath, bytes, revision };
        }),
        saveFile,
    }));
}

module.exports = { createWorkspace };
