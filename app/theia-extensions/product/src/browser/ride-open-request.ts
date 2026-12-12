/********************************************************************************
 * Copyright (C) 2026 R-IDE contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import type { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import { invoke, isTauri as isTauriRuntime } from '@tauri-apps/api/core';
import type { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import type { FrontendApplicationStateService } from '@theia/core/lib/browser/frontend-application-state';
import { open } from '@theia/core/lib/browser/opener-service';
import type { OpenerService } from '@theia/core/lib/browser/opener-service';
import type { WidgetOpenerOptions } from '@theia/core/lib/browser/widget-open-handler';
import type { Disposable } from '@theia/core/lib/common/disposable';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { FileUri } from '@theia/core/lib/common/file-uri';
import type { MessageService } from '@theia/core/lib/common/message-service';
import type { WorkspaceService } from '@theia/workspace/lib/browser';
import type { HostedPluginSupport } from '@theia/plugin-ext/lib/hosted/browser/hosted-plugin';
import { PluginType } from '@theia/plugin-ext/lib/common/plugin-protocol';
import type { PluginServer } from '@theia/plugin-ext/lib/common/plugin-protocol';
import type { RideNativeChrome } from './ride-native-chrome';

const MAX_U64_ID = '18446744073709551615';
const MAX_PENDING_REQUESTS = 64;
const MAX_STATE_CHARS = 262_144;

export const RIDE_OPEN_REQUEST_STATE_KEY = 'r-ide.open-request.state.v2';
const LEGACY_PENDING_KEY = 'r-ide.open-request.pending.v1';
const LEGACY_LAST_CONSUMED_KEY = 'r-ide.open-request.last-consumed.v1';

export type RideOpenRequestSource = 'initial' | 'singleInstance' | 'openedUrl';
export type RideStartupMilestone =
    | 'frontend_shell_attached'
    | 'target_file_opened'
    | 'plugins_started'
    | 'plugins_ready';

export type RideStartupDiagnosticPhase =
    | 'frontend_initialization_started'
    | 'attached_shell_resolved'
    | 'workspace_ready'
    | 'native_listener_installed'
    | 'initial_request_selected'
    | 'target_open_started'
    | 'target_model_resolved'
    | 'target_widget_activated'
    | 'target_milestone_requested';

type StartupMilestoneReporter = (milestone: RideStartupMilestone) => Promise<void>;
type StartupDiagnosticReporter = (phase: RideStartupDiagnosticPhase) => Promise<void>;

export interface RideDeferredWorkScheduler {
    yield(): Promise<void>;
    setTimeout(callback: () => void, delayMs: number): unknown;
    clearTimeout(handle: unknown): void;
}

export const DEFAULT_RIDE_DEFERRED_WORK_SCHEDULER: RideDeferredWorkScheduler = {
    yield: () => new Promise<void>(resolve => globalThis.setTimeout(resolve, 0)),
    setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
    clearTimeout: handle => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>)
};

const NO_FILE_PLUGIN_FALLBACK_DELAY_MS = 1_500;

export class RidePluginDeploymentScheduler implements Disposable {
    protected disposed = false;
    protected deployment: Promise<boolean> | undefined;
    protected readonly resolvedPluginServer: Promise<Pick<PluginServer, 'install'>>;

    constructor(
        pluginServer: Pick<PluginServer, 'install'> | Promise<Pick<PluginServer, 'install'>>,
        protected readonly pluginDirectories: () => Promise<readonly string[]>,
        protected readonly startPluginServerResolution: () => void = () => undefined
    ) {
        this.resolvedPluginServer = Promise.resolve(pluginServer);
        this.resolvedPluginServer.catch(() => undefined);
    }

    deployNow(): Promise<boolean> {
        if (this.deployment) {
            return this.deployment;
        }
        if (this.disposed) {
            return Promise.resolve(false);
        }
        this.deployment = this.deploy().then(
            () => true,
            error => {
                console.warn('[R-IDE] Failed to deploy bundled plugins.', error);
                return false;
            }
        );
        return this.deployment;
    }

    dispose(): void {
        this.disposed = true;
    }

    protected async deploy(): Promise<void> {
        this.startPluginServerResolution();
        const pluginServer = await this.resolvedPluginServer;
        for (const directory of await this.pluginDirectories()) {
            const entry = FileUri.create(directory).withScheme('local-dir').toString();
            await pluginServer.install(entry, PluginType.System);
        }
    }
}

type ObservedPluginPromise =
    | { readonly succeeded: true }
    | { readonly succeeded: false; readonly error: unknown };

export interface RideOpenRequest {
    id: string;
    source: RideOpenRequestSource;
    workspace: string;
    files: string[];
    explicitWorkspace?: true;
}

export interface RideOpenRequestObservation {
    readonly source: RideOpenRequestSource;
    readonly relativePath: string;
}

export interface RideEditableWidgetFocus {
    readonly onFocusChanged: Event<boolean>;
    isFocused(): boolean;
}

interface RideOpenRequestState {
    readonly version: 2;
    readonly lastConsumed: string;
    readonly requests: RideOpenRequest[];
}

type RideOpenRequestStateRead =
    | { readonly kind: 'missing' }
    | { readonly kind: 'invalid' }
    | { readonly kind: 'valid'; readonly state: RideOpenRequestState };

interface NormalizedNativePath {
    readonly comparisonPath: string;
    readonly fileSystemPath: string;
    readonly windows: boolean;
}

export class RideOpenRequestContribution implements FrontendApplicationContribution, Disposable {
    protected readonly didOpenRequestEmitter = new Emitter<RideOpenRequestObservation>();
    readonly onDidOpenRequest: Event<RideOpenRequestObservation> = this.didOpenRequestEmitter.event;
    protected readonly storage: Storage;
    protected readonly initializationComplete: Promise<void>;
    protected resolveInitializationComplete!: () => void;
    protected initializationCompleted = false;
    protected restoreAttempted = false;
    protected started = false;
    protected disposed = false;
    protected unlisten: (() => void) | undefined;
    protected requestChain = Promise.resolve();
    protected diagnosticChain = Promise.resolve();
    protected shellMilestone = Promise.resolve();
    protected targetMilestone = Promise.resolve();
    protected readonly scheduledDiagnosticPhases = new Set<RideStartupDiagnosticPhase>();
    protected acceptedOpenRequest = false;
    protected targetFileOpened = false;
    protected pluginObservationStarted = false;
    protected hostedPluginResolutionStarted = false;
    protected pluginActivationScheduled = false;
    protected dispatchingPendingTargets = false;
    protected pluginFallbackTimer: unknown | undefined;
    protected pluginActivation: Promise<boolean> | undefined;
    protected readonly pluginWillStart: Promise<ObservedPluginPromise>;
    protected readonly pluginDidStart: Promise<ObservedPluginPromise>;

    constructor(
        protected readonly workspaceService: WorkspaceService,
        protected readonly openerService: OpenerService,
        protected readonly messageService: MessageService,
        protected readonly shell: ApplicationShell,
        protected readonly nativeChrome: RideNativeChrome,
        protected readonly applicationState: FrontendApplicationStateService,
        hostedPlugins: HostedPluginSupport | Promise<HostedPluginSupport>,
        storage?: Storage,
        protected readonly startupMilestoneReporter: StartupMilestoneReporter = reportRideStartupMilestone,
        protected readonly startHostedPluginResolution: () => void = () => undefined,
        protected readonly pluginDeployment?: RidePluginDeploymentScheduler,
        protected readonly deferredWorkScheduler: RideDeferredWorkScheduler = DEFAULT_RIDE_DEFERRED_WORK_SCHEDULER,
        protected readonly startupDiagnosticReporter: StartupDiagnosticReporter = reportRideStartupDiagnostic,
        protected readonly getEditableWidgetFocus?: (widget: object) => RideEditableWidgetFocus | undefined
    ) {
        this.storage = storage ?? window.sessionStorage;
        this.initializationComplete = new Promise(resolve => {
            this.resolveInitializationComplete = resolve;
        });
        this.pluginWillStart = observePluginPromise(Promise.resolve(hostedPlugins).then(support => support.willStart));
        this.pluginDidStart = observePluginPromise(Promise.resolve(hostedPlugins).then(support => support.didStart));
    }

    onStart(): void {
        if (this.started || this.disposed) {
            return;
        }
        this.started = true;
        this.reportStartupDiagnostic('frontend_initialization_started');
        const listener = this.installOpenRequestListener();
        this.initializeAfterShellAttached(listener).catch(error => this.reportInitializationFailure(error));
    }

    protected async initializeAfterShellAttached(listener: Promise<void>): Promise<void> {
        await this.applicationState.reachedState('attached_shell');
        if (this.disposed) {
            return;
        }
        this.reportStartupDiagnostic('attached_shell_resolved');
        this.shellMilestone = this.reportStartupMilestone('frontend_shell_attached');
        await Promise.all([
            this.workspaceService.ready.then(() => this.reportStartupDiagnostic('workspace_ready')),
            listener
        ]);
        if (this.disposed) {
            return;
        }
        let nativeReady: Promise<void> | undefined;
        if (this.unlisten) {
            this.reportStartupDiagnostic('native_listener_installed');
            nativeReady = this.nativeChrome.notifyFrontendReady().catch(error => this.reportInitializationFailure(error));
        }
        // Native requests are dispatched before the ready invocation replies. A
        // delivered request only needs to wait for any stored requests to finish.
        let restoredPending = false;
        try {
            restoredPending = await this.restorePendingRequest();
        } finally {
            this.finishInitialization();
        }
        if (this.disposed) {
            return;
        }
        if (!restoredPending) {
            if (nativeReady) {
                await nativeReady;
                await this.nativeChrome.waitForFrontendReadyNotification();
            }
            if (!this.disposed && !this.acceptedOpenRequest) {
                this.schedulePluginFallback();
            }
        }
    }

    protected async installOpenRequestListener(): Promise<void> {
        try {
            const unlisten = await this.nativeChrome.listenForOpenRequests(request => this.enqueueAfterInitialization(request));
            if (this.disposed) {
                unlisten();
                return;
            }
            this.unlisten = unlisten;
        } catch (error) {
            await this.reportErrorSafely(
                `R-IDE could not listen for file-open requests: ${errorMessage(error)}`,
                '[R-IDE] Failed to report a file-open listener failure.'
            );
        }
    }

    protected reportInitializationFailure(error: unknown): void {
        this.dispose();
        try {
            this.messageService
                .error(`R-IDE could not initialize file-open activation: ${errorMessage(error)}`)
                .catch(notificationError => {
                    console.warn('[R-IDE] Failed to report file-open initialization failure.', notificationError);
                });
        } catch (notificationError) {
            console.warn('[R-IDE] Failed to report file-open initialization failure.', notificationError);
        }
    }

    onStop(): void {
        this.dispose();
    }

    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.finishInitialization();
        this.cancelPluginFallback();
        this.pluginDeployment?.dispose();
        this.didOpenRequestEmitter.dispose();
        this.unlisten?.();
        this.unlisten = undefined;
    }

    async handleOpenRequest(payload: unknown): Promise<void> {
        const request = this.validateRequest(payload);
        if (!request) {
            await this.messageService.error('R-IDE rejected an invalid file-open request.');
            return;
        }
        const stateRead = await this.readState();
        if (stateRead.kind === 'invalid') {
            return;
        }
        const state = stateRead.kind === 'valid' ? stateRead.state : undefined;
        if (state && compareDecimalIds(request.id, state.lastConsumed) <= 0) {
            return;
        }

        if (state && state.requests.length > 0) {
            const committed = await this.commitState({
                version: 2,
                lastConsumed: request.id,
                requests: [...state.requests, request]
            });
            if (committed) {
                this.acceptedOpenRequest = true;
                this.cancelPluginFallback();
            }
            return;
        }

        const currentWorkspace = this.isCurrentWorkspace(request);
        const nextState: RideOpenRequestState = {
            version: 2,
            lastConsumed: request.id,
            requests: currentWorkspace ? [] : [request]
        };
        if (!await this.commitState(nextState)) {
            return;
        }

        this.acceptedOpenRequest = true;
        this.cancelPluginFallback();
        if (!currentWorkspace) {
            if (!await this.openWorkspaceForHandoff(request.workspace)) {
                this.schedulePluginFallback();
            }
            return;
        }

        await this.openFiles(request);
    }

    async restorePendingRequest(): Promise<boolean> {
        if (this.restoreAttempted) {
            return false;
        }
        this.restoreAttempted = true;

        const stateRead = await this.readState();
        if (stateRead.kind !== 'valid' || stateRead.state.requests.length === 0) {
            return false;
        }
        await this.dispatchPendingRequests(stateRead.state);
        return true;
    }

    protected enqueueOpenRequest(request: RideOpenRequest): void {
        this.requestChain = this.requestChain
            .then(() => this.handleOpenRequest(request))
            .catch(error => {
                this.messageService.error(`R-IDE could not process a file-open request: ${errorMessage(error)}`).catch(console.warn);
            });
    }

    protected enqueueAfterInitialization(request: RideOpenRequest): void {
        this.initializationComplete.then(() => {
            if (!this.disposed) {
                this.enqueueOpenRequest(request);
            }
        });
    }

    protected finishInitialization(): void {
        if (!this.initializationCompleted) {
            this.initializationCompleted = true;
            this.resolveInitializationComplete();
        }
    }

    protected async openFiles(request: RideOpenRequest): Promise<void> {
        if (request.files.length === 0) {
            this.schedulePluginFallback();
            return;
        }
        this.cancelPluginFallback();
        this.reportStartupDiagnostic('initial_request_selected');
        this.reportStartupDiagnostic('target_open_started');
        let targetWidget: { id: string } | undefined;
        let targetFile: string | undefined;
        let activatedTargetFile: string | undefined;
        let editableTarget = false;
        const options: WidgetOpenerOptions = { mode: 'open' };
        try {
            for (const file of request.files) {
                try {
                    const opened = await open(this.openerService, FileUri.create(file), options);
                    if (hasWidgetId(opened)) {
                        targetWidget = opened;
                        targetFile = file;
                    }
                } catch (error) {
                    await this.reportErrorSafely(
                        `R-IDE could not open ${file}: ${errorMessage(error)}`,
                        '[R-IDE] Failed to report a file-open failure.'
                    );
                }
            }
            if (targetWidget) {
                this.reportStartupDiagnostic('target_model_resolved');
                let focusListener: Disposable | undefined;
                try {
                    const focus = this.getEditableWidgetFocus?.(targetWidget);
                    let hadEditableFocus = false;
                    // Shell activation also waits for panel updates. Text focus
                    // can have been reached before that promise settles.
                    focusListener = focus?.onFocusChanged(focused => {
                        if (focused && focus.isFocused()) {
                            hadEditableFocus = true;
                        }
                    });
                    const widget = await this.shell.activateWidget(targetWidget.id);
                    if (!widget) {
                        throw new Error('The editor did not become active.');
                    }
                    editableTarget = !this.getEditableWidgetFocus || hadEditableFocus || focus?.isFocused() === true;
                    activatedTargetFile = targetFile;
                    this.reportStartupDiagnostic('target_widget_activated');
                } catch (error) {
                    await this.reportErrorSafely(
                        `R-IDE could not activate the opened target: ${errorMessage(error)}`,
                        '[R-IDE] Failed to report a target-activation failure.'
                    );
                } finally {
                    focusListener?.dispose();
                }
            }
            if (activatedTargetFile) {
                this.targetFileOpened = true;
                if (editableTarget) {
                    this.reportStartupDiagnostic('target_milestone_requested');
                    this.targetMilestone = this.reportStartupMilestone('target_file_opened');
                }
                queueMicrotask(() => this.schedulePluginActivationAfterYield());
                await this.targetMilestone;
                const observation = createOpenRequestObservation(request, activatedTargetFile);
                if (observation && !this.disposed) {
                    this.didOpenRequestEmitter.fire(observation);
                }
            }
        } finally {
            if (!activatedTargetFile) {
                this.schedulePluginFallback();
            }
        }
    }

    requestPluginDeployment(): Promise<boolean> {
        if (this.disposed) {
            return Promise.resolve(false);
        }
        this.cancelPluginFallback();
        if (!this.pluginActivation) {
            this.startHostedPluginResolutionOnce();
            this.startPluginObservation();
            this.pluginActivation = this.pluginDeployment?.deployNow() ?? Promise.resolve(true);
        }
        return this.pluginActivation;
    }

    protected schedulePluginActivationAfterYield(): void {
        this.cancelPluginFallback();
        if (this.disposed || this.pluginActivation || this.pluginActivationScheduled) {
            return;
        }
        this.pluginActivationScheduled = true;
        const activate = (): void => {
            this.pluginActivationScheduled = false;
            if (!this.disposed) {
                this.requestPluginDeployment();
            }
        };
        const activateAfterFailure = (error: unknown): void => {
            console.warn('[R-IDE] Failed to yield before plugin activation.', error);
            activate();
        };
        try {
            Promise.resolve(this.deferredWorkScheduler.yield()).then(activate, activateAfterFailure);
        } catch (error) {
            activateAfterFailure(error);
        }
    }

    protected schedulePluginFallback(): void {
        if (this.disposed || this.dispatchingPendingTargets || this.pluginFallbackTimer !== undefined
            || this.pluginActivation || this.pluginActivationScheduled) {
            return;
        }
        this.pluginFallbackTimer = this.deferredWorkScheduler.setTimeout(() => {
            this.pluginFallbackTimer = undefined;
            if (!this.disposed) {
                this.requestPluginDeployment();
            }
        }, NO_FILE_PLUGIN_FALLBACK_DELAY_MS);
    }

    protected cancelPluginFallback(): void {
        if (this.pluginFallbackTimer !== undefined) {
            this.deferredWorkScheduler.clearTimeout(this.pluginFallbackTimer);
            this.pluginFallbackTimer = undefined;
        }
    }

    protected startHostedPluginResolutionOnce(): void {
        if (this.hostedPluginResolutionStarted || this.disposed) {
            return;
        }
        this.hostedPluginResolutionStarted = true;
        try {
            this.startHostedPluginResolution();
        } catch (error) {
            console.warn('[R-IDE] Failed to start hosted plugin resolution.', error);
        }
    }

    protected startPluginObservation(): void {
        if (this.pluginObservationStarted || this.disposed) {
            return;
        }
        this.pluginObservationStarted = true;
        this.observePluginLifecycle().catch(error => {
            console.warn('[R-IDE] Failed to observe the plugin lifecycle.', error);
        });
    }

    protected async observePluginLifecycle(): Promise<void> {
        const willStart = await this.pluginWillStart;
        if (this.disposed) {
            return;
        }
        if (!willStart.succeeded) {
            console.warn('[R-IDE] Failed to observe plugins starting.', willStart.error);
            return;
        }
        await this.reportStartupMilestone('plugins_started');

        const didStart = await this.pluginDidStart;
        if (this.disposed) {
            return;
        }
        if (!didStart.succeeded) {
            console.warn('[R-IDE] Failed to observe plugins becoming ready.', didStart.error);
            return;
        }
        await this.reportStartupMilestone('plugins_ready');
    }

    protected async reportStartupMilestone(milestone: RideStartupMilestone): Promise<void> {
        try {
            if (milestone !== 'frontend_shell_attached') {
                await this.shellMilestone;
            }
            if (milestone === 'plugins_started' || milestone === 'plugins_ready') {
                await this.targetMilestone;
            }
            await this.startupMilestoneReporter(milestone);
        } catch (error) {
            console.warn(`[R-IDE] Failed to report startup milestone ${milestone}.`, error);
        }
    }

    protected reportStartupDiagnostic(phase: RideStartupDiagnosticPhase): void {
        if (this.disposed || this.scheduledDiagnosticPhases.has(phase)) {
            return;
        }
        this.scheduledDiagnosticPhases.add(phase);
        this.diagnosticChain = this.diagnosticChain
            .then(() => this.startupDiagnosticReporter(phase))
            .catch(error => {
                console.warn(`[R-IDE] Failed to report startup diagnostic ${phase}.`, error);
            });
    }

    protected async readState(): Promise<RideOpenRequestStateRead> {
        const serialized = this.storage.getItem(RIDE_OPEN_REQUEST_STATE_KEY) ?? undefined;
        if (serialized === undefined) {
            return this.clearLegacyState();
        }
        if (serialized.length > MAX_STATE_CHARS) {
            return this.rejectInvalidState('R-IDE discarded an oversized file-open state.');
        }

        let payload: unknown;
        try {
            payload = JSON.parse(serialized);
        } catch {
            return this.rejectInvalidState('R-IDE discarded a corrupt file-open state.');
        }
        if (!isRecord(payload)
            || payload.version !== 2
            || !isCanonicalU64(payload.lastConsumed)
            || !Array.isArray(payload.requests)
            || payload.requests.length > MAX_PENDING_REQUESTS) {
            return this.rejectInvalidState('R-IDE discarded an invalid file-open state.');
        }

        const requests: RideOpenRequest[] = [];
        for (const candidate of payload.requests) {
            const request = this.validateRequest(candidate);
            const previous = requests[requests.length - 1];
            if (!request || previous && compareDecimalIds(request.id, previous.id) <= 0) {
                return this.rejectInvalidState('R-IDE discarded an invalid file-open state.');
            }
            requests.push(request);
        }
        if (requests.length > 0 && requests[requests.length - 1].id !== payload.lastConsumed) {
            return this.rejectInvalidState('R-IDE discarded an unauthorized file-open state.');
        }
        return {
            kind: 'valid',
            state: { version: 2, lastConsumed: payload.lastConsumed, requests }
        };
    }

    protected async clearLegacyState(): Promise<RideOpenRequestStateRead> {
        const legacyPending = this.storage.getItem(LEGACY_PENDING_KEY) ?? undefined;
        const legacyLastConsumed = this.storage.getItem(LEGACY_LAST_CONSUMED_KEY) ?? undefined;
        if (legacyPending === undefined && legacyLastConsumed === undefined) {
            return { kind: 'missing' };
        }
        try {
            this.storage.removeItem(LEGACY_PENDING_KEY);
            this.storage.removeItem(LEGACY_LAST_CONSUMED_KEY);
        } catch (error) {
            await this.messageService.error(`R-IDE could not clear legacy file-open state: ${errorMessage(error)}`);
            return { kind: 'invalid' };
        }
        await this.messageService.error('R-IDE discarded unpublished legacy file-open state.');
        return { kind: 'invalid' };
    }

    protected async rejectInvalidState(message: string): Promise<RideOpenRequestStateRead> {
        try {
            this.storage.removeItem(RIDE_OPEN_REQUEST_STATE_KEY);
        } catch (error) {
            await this.messageService.error(`R-IDE could not clear invalid file-open state: ${errorMessage(error)}`);
            return { kind: 'invalid' };
        }
        await this.messageService.error(message);
        return { kind: 'invalid' };
    }

    protected async commitState(state: RideOpenRequestState): Promise<boolean> {
        if (state.requests.length > MAX_PENDING_REQUESTS) {
            await this.reportErrorSafely(
                `R-IDE cannot queue more than ${MAX_PENDING_REQUESTS} file-open requests.`,
                '[R-IDE] Failed to report a file-open state error.'
            );
            return false;
        }
        let serialized: string;
        try {
            serialized = JSON.stringify(state);
        } catch (error) {
            await this.reportErrorSafely(
                `R-IDE could not serialize file-open state: ${errorMessage(error)}`,
                '[R-IDE] Failed to report a file-open state error.'
            );
            return false;
        }
        if (serialized.length > MAX_STATE_CHARS) {
            await this.reportErrorSafely(
                'R-IDE could not save an oversized file-open state.',
                '[R-IDE] Failed to report a file-open state error.'
            );
            return false;
        }
        try {
            this.storage.setItem(RIDE_OPEN_REQUEST_STATE_KEY, serialized);
        } catch (error) {
            await this.reportErrorSafely(
                `R-IDE could not save file-open state: ${errorMessage(error)}`,
                '[R-IDE] Failed to report a file-open state error.'
            );
            return false;
        }
        return true;
    }

    protected async openWorkspaceForHandoff(workspace: string): Promise<boolean> {
        try {
            await this.workspaceService.openWorkspace(FileUri.create(workspace), { preserveWindow: true });
            return true;
        } catch (error) {
            await this.reportErrorSafely(
                `R-IDE could not switch workspace: ${errorMessage(error)}`,
                '[R-IDE] Failed to report a workspace-switch failure.'
            );
            return false;
        }
    }

    protected async reportErrorSafely(message: string, warning: string): Promise<void> {
        try {
            await this.messageService.error(message);
        } catch (error) {
            console.warn(warning, error);
        }
    }

    protected async dispatchPendingRequests(initialState: RideOpenRequestState): Promise<void> {
        let state = initialState;
        let attemptedTarget = false;
        let queueExhausted = false;
        let currentWindowFailure = false;
        this.dispatchingPendingTargets = true;
        this.cancelPluginFallback();
        try {
            while (state.requests.length > 0) {
                if (this.disposed) {
                    return;
                }
                const request = state.requests[0];
                if (!this.isCurrentWorkspace(request)) {
                    currentWindowFailure = !await this.openWorkspaceForHandoff(request.workspace);
                    return;
                }

                const nextState: RideOpenRequestState = {
                    ...state,
                    requests: state.requests.slice(1)
                };
                if (!await this.commitState(nextState)) {
                    currentWindowFailure = true;
                    return;
                }
                attemptedTarget = true;
                await this.openFiles(request);
                state = nextState;
            }
            queueExhausted = true;
        } finally {
            this.dispatchingPendingTargets = false;
            if (!this.targetFileOpened && (currentWindowFailure || queueExhausted && attemptedTarget)) {
                this.schedulePluginFallback();
            }
        }
    }

    protected validateRequest(payload: unknown): RideOpenRequest | undefined {
        if (!isRecord(payload)
            || !isCanonicalU64(payload.id)
            || !isRideOpenRequestSource(payload.source)
            || typeof payload.workspace !== 'string'
            || payload.explicitWorkspace !== undefined && payload.explicitWorkspace !== true
            || !isStringArray(payload.files)
            || payload.files.some(hasTrailingDirectorySeparator)) {
            return undefined;
        }

        const workspace = normalizeNativePath(payload.workspace);
        const files = payload.files.map(normalizeNativePath);
        if (!workspace || !files.every(isNormalizedNativePath)) {
            return undefined;
        }
        const explicitWorkspace = payload.explicitWorkspace === true;
        if (explicitWorkspace
            ? files.some(file => relativeToWorkspace(workspace, file) === undefined)
            : !files[0] || !isImmediateParentPath(workspace, files[0])) {
            return undefined;
        }

        return {
            id: payload.id,
            source: payload.source,
            workspace: workspace.fileSystemPath,
            files: files.map(file => file.fileSystemPath),
            ...(explicitWorkspace ? { explicitWorkspace: true } : {})
        };
    }

    protected isCurrentWorkspace(request: RideOpenRequest): boolean {
        const workspace = this.workspaceService.workspace;
        const current = workspace?.resource;
        if (!current || current.scheme !== 'file') {
            return false;
        }
        const requestedWorkspace = normalizeNativePath(request.workspace);
        const currentWorkspace = requestedWorkspace
            ? normalizeNativePath(requestedWorkspace.windows ? FileUri.fsPath(current) : current.path.toString())
            : undefined;
        if (!requestedWorkspace || !currentWorkspace || requestedWorkspace.windows !== currentWorkspace.windows) {
            return false;
        }
        if (requestedWorkspace.comparisonPath === currentWorkspace.comparisonPath) {
            return true;
        }
        // A forwarded file under an already open project does not switch the
        // window to its containing subfolder. Explicit folder requests still do.
        return !request.explicitWorkspace && workspace?.isDirectory === true && request.files.every(file => {
            const normalized = normalizeNativePath(file);
            return normalized && relativeToWorkspace(currentWorkspace, normalized) !== undefined;
        });
    }

}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && !!value && !Array.isArray(value);
}

function isRideOpenRequestSource(value: unknown): value is RideOpenRequestSource {
    return value === 'initial' || value === 'singleInstance' || value === 'openedUrl';
}

function isStringArray(value: unknown): value is string[] {
    if (!Array.isArray(value)) {
        return false;
    }
    for (let index = 0; index < value.length; index++) {
        if (typeof value[index] !== 'string') {
            return false;
        }
    }
    return true;
}

function isCanonicalU64(value: unknown): value is string {
    return typeof value === 'string'
        && /^[1-9][0-9]*$/.test(value)
        && (value.length < MAX_U64_ID.length
            || value.length === MAX_U64_ID.length && value <= MAX_U64_ID);
}

function compareDecimalIds(left: string, right: string): number {
    return left.length === right.length ? left.localeCompare(right) : left.length - right.length;
}

function hasTrailingDirectorySeparator(value: string): boolean {
    return value.endsWith('/') || value.endsWith('\\') && isFullyQualifiedWindowsPath(value);
}

function isFullyQualifiedWindowsPath(value: string): boolean {
    return /^[A-Za-z]:[\\/]/.test(value)
        || /^\\\\/.test(value)
        || /^\/\/(?:\?\/|[^/]+\/[^/]+(?:\/|$))/.test(value);
}

function normalizeNativePath(value: string): NormalizedNativePath | undefined {
    if (!value || /[\0-\x1f]/.test(value)) {
        return undefined;
    }
    if (/^\\(?!\\)/.test(value)) {
        return undefined;
    }

    const windows = isFullyQualifiedWindowsPath(value);
    let normalized = windows ? value.replace(/\\/g, '/') : value;
    if (/^\/\/\?\/UNC\//i.test(normalized)) {
        normalized = `//${normalized.slice(8)}`;
    } else if (/^\/\/\?\/[A-Za-z]:\//.test(normalized)) {
        normalized = normalized.slice(4);
    }
    if (/^[A-Za-z]:\/+$/i.test(normalized)) {
        normalized = `${normalized.slice(0, 2)}/`;
    }

    if (windows) {
        if (!/^[A-Za-z]:\//.test(normalized) && !/^\/\/[^/]+\/[^/]+(?:\/|$)/.test(normalized)) {
            return undefined;
        }
    } else if (!normalized.startsWith('/') || normalized.startsWith('//')) {
        return undefined;
    }

    const isDriveRoot = windows && /^[a-zA-Z]:\/$/.test(normalized);
    const rootLength = isDriveRoot ? 3 : normalized === '/' ? 1 : 0;
    while (normalized.length > rootLength && normalized.endsWith('/')) {
        normalized = normalized.slice(0, -1);
    }
    const pathSegments = normalized === '/' || isDriveRoot ? [] : normalized.replace(/^\/\/?/, '').split('/');
    if (pathSegments.some(segment => !segment || segment === '.' || segment === '..')) {
        return undefined;
    }

    return {
        comparisonPath: windows ? normalized.toLowerCase() : normalized,
        fileSystemPath: normalized,
        windows
    };
}

function isNormalizedNativePath(value: NormalizedNativePath | undefined): value is NormalizedNativePath {
    return value !== undefined;
}

function relativeToWorkspace(parent: NormalizedNativePath, child: NormalizedNativePath): string | undefined {
    if (parent.windows !== child.windows) {
        return undefined;
    }
    const prefix = parent.comparisonPath.endsWith('/') ? parent.comparisonPath : `${parent.comparisonPath}/`;
    if (!child.comparisonPath.startsWith(prefix) || child.comparisonPath.length === prefix.length) {
        return undefined;
    }
    return child.fileSystemPath.slice(parent.fileSystemPath.endsWith('/') ? parent.fileSystemPath.length : parent.fileSystemPath.length + 1);
}

function isImmediateParentPath(parent: NormalizedNativePath, child: NormalizedNativePath): boolean {
    const relativePath = relativeToWorkspace(parent, child);
    return relativePath !== undefined && !relativePath.includes('/');
}

function createOpenRequestObservation(
    request: RideOpenRequest,
    targetFile: string
): RideOpenRequestObservation | undefined {
    const workspace = normalizeNativePath(request.workspace);
    const file = normalizeNativePath(targetFile);
    const relativePath = workspace && file ? relativeToWorkspace(workspace, file) : undefined;
    if (!relativePath || (!request.explicitWorkspace && relativePath.includes('/'))) {
        return undefined;
    }
    return {
        source: request.source,
        relativePath
    };
}

function hasWidgetId(value: object | undefined): value is { id: string } {
    return !!value && 'id' in value && typeof value.id === 'string';
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export async function reportRideStartupMilestone(milestone: RideStartupMilestone): Promise<void> {
    if (desktopTiming()?.metrics === false || typeof window !== 'object' || !isTauriRuntime()) {
        return;
    }
    await invoke('ride_record_startup_milestone', { milestone });
}

export async function reportRideStartupDiagnostic(phase: RideStartupDiagnosticPhase): Promise<void> {
    if (desktopTiming()?.diagnostics === false || typeof window !== 'object' || !isTauriRuntime()) {
        return;
    }
    await invoke('ride_record_startup_diagnostic', { phase });
}

function desktopTiming(): { metrics: boolean; diagnostics: boolean } | undefined {
    return (globalThis as typeof globalThis & {
        __rideDesktopContext?: { metrics: boolean; diagnostics: boolean }
    }).__rideDesktopContext;
}

function observePluginPromise(promise: Promise<void>): Promise<ObservedPluginPromise> {
    return promise.then<ObservedPluginPromise, ObservedPluginPromise>(
        () => ({ succeeded: true }),
        error => ({ succeeded: false, error })
    );
}
