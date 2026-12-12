/********************************************************************************
 * Copyright (C) 2020 TypeFox, EclipseSource and others.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import '../../src/browser/style/index.css';

import { AIRegistryConfiguration } from '@theia/ai-registry/lib/common/ai-registry-configuration';
import { isTauri } from '@tauri-apps/api/core';
import { ApplicationShell, FrontendApplication, WidgetFactory } from '@theia/core/lib/browser';
import { FrontendApplicationStateService } from '@theia/core/lib/browser/frontend-application-state';
import { StopReason } from '@theia/core/lib/common/frontend-application-state';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { AboutDialog } from '@theia/core/lib/browser/about-dialog';
import { applyBranding } from './theia-ide-config';
import { CommandContribution, CommandRegistry } from '@theia/core/lib/common/command';
import { ContainerModule, injectable } from '@theia/core/shared/inversify';
import { GettingStartedWidget } from '@theia/getting-started/lib/browser/getting-started-widget';
import { MessageService } from '@theia/core/lib/common/message-service';
import { MenuContribution, MenuModelRegistry } from '@theia/core/lib/common/menu';
import { KeybindingRegistry } from '@theia/core/lib/browser/keybinding';
import { TabBarToolbarRegistry } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { OpenerService } from '@theia/core/lib/browser/opener-service';
import { EditorWidget } from '@theia/editor/lib/browser/editor-widget';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { HostedPluginSupport } from '@theia/plugin-ext/lib/hosted/browser/hosted-plugin';
import { TheiaIDEAboutDialog } from './theia-ide-about-dialog';
import { TheiaIDEAIRegistryConfiguration } from './theia-ide-ai-registry-configuration';
import { TheiaIDEContribution } from './theia-ide-contribution';
import { TheiaIDEGettingStartedWidget } from './theia-ide-getting-started-widget';
import { bindRideOpenRequestContribution } from './ride-open-request-bindings';
import { RideWorkbenchContribution } from './ride-workbench-contribution';
import { bindRidePerformanceContribution } from './ride-performance-contribution';
import { bindRideDeferredFeatureLoader } from './ride-deferred-feature-loader';
import {
    bindRidePackagedSmokeContribution
} from './ride-packaged-smoke-bindings';
import { RideCodexPackagedSmokeDriver } from './ride-packaged-smoke';
import { bindRideTerminalFrontendContribution } from './ride-terminal-frontend-contribution';

@injectable()
class RideDesktopWorkspaceService extends WorkspaceService {
    protected override shouldPreserveWindow(): boolean {
        // The desktop gateway has one workbench window. Switching projects
        // must use Theia's reload and dirty-editor confirmation in that window.
        return true;
    }

    protected override async reloadWindow(workspacePath: string): Promise<void> {
        if (await this.windowService.isSafeToShutDown(StopReason.Reload)) {
            this.windowService.setSafeToShutDown();
            super.reloadWindow(workspacePath);
        }
    }
}

export default new ContainerModule((bind, _unbind, isBound, rebind) => {
    applyBranding();

    if (isTauri()) {
        rebind(WorkspaceService).to(RideDesktopWorkspaceService).inSingletonScope();
    }

    bind(TheiaIDEGettingStartedWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(context => ({
        id: GettingStartedWidget.ID,
        createWidget: () => context.container.get<TheiaIDEGettingStartedWidget>(TheiaIDEGettingStartedWidget),
    })).inSingletonScope();
    if (isBound(AboutDialog)) {
        rebind(AboutDialog).to(TheiaIDEAboutDialog).inSingletonScope();
    } else {
        bind(AboutDialog).to(TheiaIDEAboutDialog).inSingletonScope();
    }

    bindRideTerminalFrontendContribution(bind, isBound, rebind);

    bind(TheiaIDEContribution).toSelf().inSingletonScope();
    [CommandContribution, MenuContribution].forEach(serviceIdentifier =>
        bind(serviceIdentifier).toService(TheiaIDEContribution)
    );

    bind(RideWorkbenchContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(RideWorkbenchContribution);
    bind(CommandContribution).toService(RideWorkbenchContribution);

    bindRidePerformanceContribution(bind);

    bindRidePackagedSmokeContribution(bind, {
        applicationState: FrontendApplicationStateService,
        contribution: FrontendApplicationContribution,
        codexSmoke: RideCodexPackagedSmokeDriver
    });

    bindRideDeferredFeatureLoader(bind, {
        commands: CommandRegistry,
        menus: MenuModelRegistry,
        keybindings: KeybindingRegistry,
        toolbar: TabBarToolbarRegistry,
        application: FrontendApplication,
        messages: MessageService,
        frontendContribution: FrontendApplicationContribution
    });

    bindRideOpenRequestContribution(bind, {
        applicationShell: ApplicationShell,
        applicationState: FrontendApplicationStateService,
        contribution: FrontendApplicationContribution,
        hostedPlugins: HostedPluginSupport,
        messageService: MessageService,
        openerService: OpenerService,
        workspaceService: WorkspaceService,
        getEditableWidgetFocus: widget => widget instanceof EditorWidget ? {
            onFocusChanged: widget.editor.onFocusChanged,
            isFocused: () => widget.isAttached && widget.isVisible
                && 'valid' in widget.editor.document && widget.editor.document.valid === true
                && !widget.editor.isReadonly && widget.editor.isFocused()
        } : undefined
    });

    if (isBound(AIRegistryConfiguration)) {
        rebind(AIRegistryConfiguration).to(TheiaIDEAIRegistryConfiguration).inSingletonScope();
    } else {
        bind(AIRegistryConfiguration).to(TheiaIDEAIRegistryConfiguration).inSingletonScope();
    }
});
