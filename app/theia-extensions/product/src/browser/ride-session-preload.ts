// Copyright (C) 2026 R-IDE contributors.
// SPDX-License-Identifier: MIT

import { Preloader } from '@theia/core/lib/browser/preload/preloader';
import { EnvVariablesServer } from '@theia/core/lib/common/env-variables';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { ContainerModule, injectable } from '@theia/core/shared/inversify';

interface DesktopStartup {
    waitForBackendSession(): Promise<void>;
}

const startup = (globalThis as typeof globalThis & { __rideStartup?: DesktopStartup }).__rideStartup;
const desktop = (globalThis as typeof globalThis & { __rideDesktopContext?: { configDirectory?: string } }).__rideDesktopContext;

@injectable()
class DesktopPreloader extends Preloader {
    override async initialize(): Promise<void> {
        // Resolving Theia's preload contributions opens the first RPC connection.
        // Import and initialize the local module graph while the sidecar starts.
        await startup?.waitForBackendSession();
        await super.initialize();
    }
}

export default new ContainerModule((_bind, _unbind, _isBound, rebind, _unbindAsync, onActivation) => {
    if (startup) {
        rebind(Preloader).to(DesktopPreloader).inSingletonScope();
        if (desktop?.configDirectory) {
            // The bundled backend returns FileUri.create(THEIA_CONFIG_DIR) verbatim.
            const uri = FileUri.create(desktop.configDirectory).toString();
            onActivation<EnvVariablesServer>(EnvVariablesServer, (_context, server) => new Proxy(server, {
                get: (target, property) => property === 'getConfigDirUri' ? async () => uri : Reflect.get(target, property)
            }));
        }
    }
});
