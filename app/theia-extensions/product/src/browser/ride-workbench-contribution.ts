/********************************************************************************
 * Copyright (C) 2026 R-IDE contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import { ApplicationShell, BoxLayout, BoxPanel, open, OpenerService, SplitPanel, TheiaSplitPanel, Widget, WidgetManager } from '@theia/core/lib/browser';
import { CommonCommands } from '@theia/core/lib/browser/common-frontend-contribution';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { FrontendApplicationStateService } from '@theia/core/lib/browser/frontend-application-state';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { CommandContribution, CommandRegistry, CommandService, environment, nls } from '@theia/core/lib/common';
import { getThemeMode } from '@theia/core/lib/common/theme';
import { inject, injectable } from '@theia/core/shared/inversify';
import { TerminalWidget } from '@theia/terminal/lib/browser/base/terminal-widget';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import {
    getRideMainMenu,
    getStoredRideLanguage,
    normalizeRideLanguage,
    RideLanguage,
    RIDE_LANGUAGE_COMMANDS,
    RIDE_LANGUAGE_STORAGE_KEY,
    RideNativeChrome,
    RideWindowControlAction,
    rideText,
    RideTextKey,
    getRideWindowControls
} from './ride-native-chrome';
import { shouldRestoreDemoWorkbench } from './ride-workbench-startup';

const GETTING_STARTED_WIDGET_ID = 'getting.started.widget';

type RideChromeSwitchKind = 'left' | 'right' | 'bottom';

interface RideChromeSwitchAction {
    label: string;
    command?: string;
    icon: string;
    panel?: 'left' | 'right' | 'bottom';
    widgetId?: string;
    rank?: number;
}

const LEFT_VIEW_IDS = {
    explorer: 'explorer-view-container',
    search: 'search-view-container',
    sourceControl: 'scm-view-container',
    runAndDebug: 'debug',
    extensions: 'vsx-extensions-view-container',
    testExplorer: 'test-view-container'
} as const;

@injectable()
export class RideWorkbenchContribution implements FrontendApplicationContribution, CommandContribution {

    protected readonly nativeChrome = new RideNativeChrome();

    protected fallbackMenu?: HTMLElement;
    protected fallbackMenuAnchor?: HTMLElement;

    @inject(CommandService)
    protected readonly commandService: CommandService;

    @inject(OpenerService)
    protected readonly openerService: OpenerService;

    @inject(WorkspaceService)
    protected readonly workspaceService: WorkspaceService;

    @inject(FrontendApplicationStateService)
    protected readonly applicationState: FrontendApplicationStateService;

    @inject(ApplicationShell)
    protected readonly shell: ApplicationShell;

    @inject(WidgetManager)
    protected readonly widgetManager: WidgetManager;

    @inject(WindowService)
    protected readonly windowService: WindowService;

    @inject(ThemeService)
    protected readonly themeService: ThemeService;

    onStart(): void {
        document.body.dataset.productShell = 'r-ide';
        document.body.dataset.rideRuntime = this.nativeChrome.isTauri ? 'tauri' : 'browser';
        document.body.dataset.ridePlatform = this.nativeChrome.platform;
        document.body.dataset.rideWorkbenchLayout = environment.electron.is() ? 'top-panel' : 'continuous';
        if (this.nativeChrome.isTauri && this.nativeChrome.platform === 'macos') {
            const applyGlassTheme = (): void => {
                const mode = getThemeMode(this.themeService.getCurrentTheme().type);
                document.body.dataset.rideGlassTheme = mode;
                void this.nativeChrome.setMacosGlassTheme(mode === 'light');
            };
            applyGlassTheme();
            this.themeService.onDidColorThemeChange(applyGlassTheme);
        }
        this.applyRideLanguage();
        this.nativeChrome.listenForNativeMenuCommands(command => this.handleMenuCommand(command)).catch(console.warn);
        if (!environment.electron.is()) {
            this.installWorkbenchControls();
        }
        this.applicationState.onStateChanged(state => {
            if (state === 'attached_shell' || state === 'initialized_layout') {
                this.releaseStartupOverlay();
                this.installWorkbenchControls();
                this.applyRideLanguage();
            }
        });
        this.applicationState.reachedState('ready').then(() => {
            this.releaseStartupOverlay();
            this.installWorkbenchControls();
            if (this.shouldRestoreDemoWorkbench()) {
                this.restoreDemoWorkbench().catch(console.warn);
                window.setTimeout(() => this.restoreDemoWorkbench().catch(console.warn), 1500);
            } else {
                this.configureLeanStartup().catch(console.warn);
            }
        });
    }

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand({
            id: RIDE_LANGUAGE_COMMANDS.SET_CHINESE,
            label: rideText('zh-cn', 'languageChinese')
        }, {
            execute: () => this.setRideLanguage('zh-cn')
        });
        commands.registerCommand({
            id: RIDE_LANGUAGE_COMMANDS.SET_ENGLISH,
            label: rideText('en', 'languageEnglish')
        }, {
            execute: () => this.setRideLanguage('en')
        });
        commands.registerCommand({
            id: RIDE_LANGUAGE_COMMANDS.TOGGLE,
            label: 'Toggle R-IDE Language'
        }, {
            execute: () => this.setRideLanguage(this.getRideLanguage() === 'en' ? 'zh-cn' : 'en')
        });
    }

    protected installWorkbenchControls(): void {
        if (this.shell.node.querySelector('.ride-brand') || (environment.electron.is() && !this.shell.node.isConnected)) {
            return;
        }

        const brand = document.createElement('button');
        brand.type = 'button';
        brand.className = 'ride-brand ride-menu-button';
        brand.setAttribute('aria-label', this.t('openRideMenu'));
        brand.setAttribute('aria-haspopup', 'menu');
        brand.setAttribute('data-no-drag', 'true');
        brand.appendChild(this.createIcon('codicon-menu'));
        brand.addEventListener('click', event => this.openMainMenu(event, brand));

        const commandCenter = document.createElement('button');
        commandCenter.type = 'button';
        commandCenter.className = 'ride-command-center';
        commandCenter.setAttribute('data-no-drag', 'true');
        commandCenter.setAttribute('aria-label', this.t('openCommandPalette'));
        commandCenter.appendChild(this.createIcon('codicon-search'));
        const searchCommand = environment.electron.is() ? 'workbench.action.showCommands' : 'file-search.openFile';
        commandCenter.addEventListener('click', () => this.execute(searchCommand));

        const runButton = document.createElement('button');
        runButton.type = 'button';
        runButton.className = 'ride-run-button';
        runButton.setAttribute('data-no-drag', 'true');
        runButton.setAttribute('aria-label', this.t('run'));
        runButton.title = this.t('run');
        const runLabel = document.createElement('span');
        runLabel.className = 'ride-run-label';
        runLabel.textContent = this.t('run');
        runButton.append(this.createIcon('codicon-play'), runLabel, this.createIcon('codicon-chevron-down'));
        runButton.addEventListener('click', () => this.execute('workbench.action.debug.run'));

        const layoutActions = document.createElement('div');
        layoutActions.className = 'ride-layout-actions';
        layoutActions.setAttribute('data-no-drag', 'true');
        const bottomPanelControl = this.createPanelSplitButton({
            containerClass: 'ride-bottom-panel-control',
            iconClass: 'codicon-layout-panel',
            label: this.t('toggleBottomPanel'),
            menuLabel: this.t('selectBottomPanelMenu'),
            toggleCommand: 'core.toggle.bottom.panel',
            switchKind: 'bottom'
        });
        const rightSidebarControl = this.createPanelSplitButton({
            containerClass: 'ride-right-sidebar-control',
            iconClass: 'codicon-layout-sidebar-right',
            label: this.t('toggleRightSidebar'),
            menuLabel: this.t('selectRightSidebarMenu'),
            toggleCommand: 'core.toggle.right.panel',
            switchKind: 'right'
        });

        layoutActions.append(
            bottomPanelControl,
            rightSidebarControl
        );

        const windowControls = this.createWindowControls();
        if (!environment.electron.is()) {
            const terminal = this.createIconButton('codicon-terminal', this.t('terminal'));
            terminal.classList.add('ride-terminal-control');
            terminal.addEventListener('click', () => this.toggleWorkbenchTerminal().catch(console.warn));
            const rightSidebar = this.createIconButton('codicon-layout-sidebar-right', this.t('toggleRightSidebar'), 'core.toggle.right.panel');
            rightSidebar.classList.add('ride-right-panel-control');
            const rightTabBar = this.shell.rightPanelHandler.tabBar;
            const updateRightSidebar = () => rightSidebar.setAttribute('aria-pressed', String(Boolean(rightTabBar.currentTitle)));
            rightTabBar.currentChanged.connect(updateRightSidebar);
            this.shell.disposed.connect(() => rightTabBar.currentChanged.disconnect(updateRightSidebar));
            updateRightSidebar();
            layoutActions.replaceChildren(terminal, rightSidebar);
            this.installWideWorkbench(windowControls, brand, commandCenter, runButton, layoutActions);
            return;
        }
        const leftSidebarControl = this.createPanelSplitButton({
            containerClass: 'ride-left-sidebar-control',
            iconClass: 'codicon-layout-sidebar-left',
            label: this.t('toggleLeftSidebar'),
            menuLabel: this.t('selectLeftSidebarMenu'),
            toggleCommand: 'core.toggle.left.panel',
            switchKind: 'left'
        });
        const topPanel = this.shell.topPanel.node;
        if (windowControls.dataset.placement === 'left') {
            topPanel.prepend(windowControls, brand, leftSidebarControl);
            topPanel.append(commandCenter, runButton, layoutActions);
        } else {
            topPanel.prepend(brand, leftSidebarControl);
            topPanel.append(commandCenter, runButton, layoutActions, windowControls);
        }
    }

    protected installWideWorkbench(
        windowControls: HTMLElement,
        brand: HTMLButtonElement,
        commandCenter: HTMLButtonElement,
        runButton: HTMLButtonElement,
        layoutActions: HTMLElement
    ): void {
        const left = this.shell.leftPanelHandler.container;
        const center = left.parent;
        const root = this.shell.layout;
        const leftLayout = left.layout;
        if (!(root instanceof BoxLayout) || !(center instanceof SplitPanel) || !(leftLayout instanceof BoxLayout)) {
            throw new Error('Cannot attach R-IDE controls to the Theia workbench layout.');
        }
        const statusBar = root.widgets.find(widget => widget.id === 'theia-statusBar');
        const toolbar = root.widgets.find(widget => widget.id === 'main-toolbar');
        if (!statusBar) {
            throw new Error('Cannot locate the Theia status bar.');
        }

        const activityRail = new Widget({ node: document.createElement('aside') });
        activityRail.id = 'ride-activity-rail';
        activityRail.addClass('ride-activity-rail');
        const trafficRow = document.createElement('div');
        trafficRow.className = 'ride-sidebar-traffic';
        if (windowControls.dataset.placement === 'left') {
            trafficRow.appendChild(windowControls);
        }
        this.bindWindowDrag(trafficRow);

        const sidebar = new Widget({ node: document.createElement('header') });
        sidebar.addClass('ride-sidebar-header');
        this.bindWindowDrag(sidebar.node);
        const workspaceName = document.createElement('span');
        workspaceName.className = 'ride-workspace-name';
        brand.append(workspaceName, this.createIcon('codicon-chevron-down'));
        if (this.nativeChrome.isTauri) {
            const icon = document.createElement('img');
            icon.className = 'ride-workspace-icon';
            icon.alt = '';
            icon.addEventListener('load', () => brand.classList.add('ride-brand-icon-ready'), { once: true });
            brand.prepend(icon);
            icon.src = './ride-app-icon.png';
        }
        const searchLabel = document.createElement('span');
        searchLabel.className = 'ride-workspace-search-label';
        const shortcut = document.createElement('kbd');
        shortcut.textContent = this.nativeChrome.platform === 'macos' ? '⌘ P' : 'Ctrl+P';
        commandCenter.append(searchLabel, shortcut);

        const navigation = document.createElement('nav');
        navigation.className = 'ride-workspace-nav';
        navigation.setAttribute('aria-label', this.t('leftSidebar'));
        const tabBar = this.shell.leftPanelHandler.tabBar;
        const viewActions = this.getChromeSwitchActions('left');
        const views = viewActions.map(action => {
            const button = this.createIconButton(action.icon, action.label);
            button.classList.add('ride-activity-button');
            button.addEventListener('click', () => this.toggleSidebarView(action).catch(console.warn));
            navigation.appendChild(button);
            return button;
        });
        const updateNavigation = () => {
            const current = tabBar.currentTitle?.owner.id;
            viewActions.forEach((action, index) => views[index].setAttribute('aria-pressed', String(current === action.widgetId)));
            this.applySidePanelTitles();
        };
        tabBar.currentChanged.connect(updateNavigation);
        updateNavigation();
        activityRail.disposed.connect(() => tabBar.currentChanged.disconnect(updateNavigation));
        sidebar.node.append(brand, commandCenter);

        const railFooter = document.createElement('footer');
        railFooter.className = 'ride-activity-footer';
        const settings = this.createIconButton('codicon-settings-gear', this.t('settings'), CommonCommands.OPEN_PREFERENCES.id);
        settings.classList.add('ride-activity-button');
        railFooter.appendChild(settings);
        activityRail.node.append(trafficRow, navigation, railFooter);

        const contentHeader = new Widget({ node: document.createElement('header') });
        contentHeader.addClass('ride-content-header');
        const location = document.createElement('span');
        location.className = 'ride-content-location';
        const contentActions = document.createElement('div');
        contentActions.className = 'ride-content-actions';
        contentActions.setAttribute('role', 'group');
        contentActions.setAttribute('aria-label', this.t('editorTools'));
        const moreTools = this.createIconButton('codicon-ellipsis', this.t('moreTools'));
        moreTools.classList.add('ride-editor-tools-overflow');
        moreTools.setAttribute('aria-haspopup', 'menu');
        moreTools.addEventListener('click', event => {
            event.stopPropagation();
            this.openEditorToolsMenu(moreTools);
        });
        contentActions.append(runButton, layoutActions, moreTools);
        if (windowControls.dataset.placement === 'right') {
            contentActions.append(windowControls);
        }
        contentHeader.node.append(location, contentActions);
        this.bindWindowDrag(contentHeader.node);
        const updateWorkspace = () => {
            const workspace = this.workspaceService.workspace;
            const name = workspace?.resource.path.base || this.t('noWorkspace');
            workspaceName.textContent = name;
            location.textContent = name;
            location.title = workspace?.resource.path.toString() ?? name;
        };
        const workspaceListener = this.workspaceService.onWorkspaceLocationChanged(updateWorkspace);
        sidebar.disposed.connect(() => workspaceListener.dispose());
        updateWorkspace();
        void this.workspaceService.ready.then(updateWorkspace);

        leftLayout.direction = 'top-to-bottom';
        leftLayout.insertWidget(0, sidebar);
        left.addClass('ride-wide-sidebar');
        this.shell.topPanel.hide();

        // Keep the left pane as the first child of its native split so Theia
        // can restore its width. The activity rail stays visible on collapse.
        center.id = 'ride-content-split';
        const children = [contentHeader, ...(toolbar ? [toolbar] : []), center, statusBar];
        const content = new BoxPanel({
            layout: this.createContentLayout(children, center)
        });
        content.addClass('ride-wide-content');
        const outer = new TheiaSplitPanel({ orientation: 'horizontal', spacing: 0 });
        outer.id = 'theia-left-right-split-panel';
        outer.addWidget(left);
        outer.addWidget(content);
        SplitPanel.setStretch(left, 0);
        SplitPanel.setStretch(content, 1);
        const workbench = new BoxPanel({ layout: new BoxLayout({ direction: 'left-to-right', spacing: 0 }) });
        workbench.addWidget(activityRail);
        workbench.addWidget(outer);
        BoxPanel.setStretch(outer, 1);
        root.addWidget(workbench);
        BoxPanel.setStretch(workbench, 1);
        // Set the initial size while the dock is hidden. Layout restoration can
        // replace it with the saved size without a second resize at readiness.
        this.shell.resize(this.getPanelSize('left'), 'left');
        this.bindEditorTools(contentHeader, contentActions);
    }

    protected bindEditorTools(fallbackHeader: Widget, actions: HTMLElement): void {
        const panel = this.shell.mainPanel;
        let frame = 0;
        const observed = new Set<HTMLElement>();
        const reconcile = () => {
            frame = 0;
            const visibleBars = this.shell.mainAreaTabBars
                .filter(tabBar => tabBar.node.isConnected && tabBar.isVisible && tabBar.titles.length > 0)
                .map(tabBar => tabBar.node);
            for (const bar of observed) {
                if (!visibleBars.includes(bar)) {
                    resize.unobserve(bar);
                    observed.delete(bar);
                }
            }
            for (const bar of visibleBars) {
                if (!observed.has(bar)) {
                    resize.observe(bar);
                    observed.add(bar);
                }
            }
            const rows = visibleBars.flatMap(bar => {
                const row = bar.querySelector<HTMLElement>(':scope > .theia-tabBar-tab-row');
                return row ? [{ row, top: bar.offsetTop, left: bar.offsetLeft }] : [];
            }).sort((a, b) => a.top - b.top || b.left - a.left);
            const topRight = rows[0];
            const host = topRight && (rows.find(candidate =>
                candidate.top - topRight.top <= 1 && candidate.row.clientWidth >= 180) ?? topRight);
            const destination = host?.row ?? fallbackHeader.node;
            if (destination !== actions.parentElement) {
                if (this.fallbackMenuAnchor && actions.contains(this.fallbackMenuAnchor)) {
                    this.closeFallbackMenu();
                }
                const focused = document.activeElement;
                destination.appendChild(actions);
                if (focused instanceof HTMLElement && actions.contains(focused)) {
                    focused.focus({ preventScroll: true });
                }
            }
            fallbackHeader.setHidden(Boolean(host));
        };
        const schedule = () => {
            if (!frame) {
                frame = window.requestAnimationFrame(reconcile);
            }
        };
        const resize = new ResizeObserver(schedule);
        resize.observe(panel.node);
        panel.layoutModified.connect(schedule);
        const newTabBar = this.shell.mainPanelRenderer.onDidCreateTabBar(schedule);
        const maximized = this.shell.onDidToggleMaximized(schedule);
        fallbackHeader.disposed.connect(() => {
            resize.disconnect();
            panel.layoutModified.disconnect(schedule);
            newTabBar.dispose();
            maximized.dispose();
            window.cancelAnimationFrame(frame);
        });
        schedule();
    }

    protected createContentLayout(widgets: Widget[], stretch: Widget): BoxLayout {
        const layout = new BoxLayout({ direction: 'top-to-bottom', spacing: 0 });
        for (const widget of widgets) {
            BoxPanel.setStretch(widget, widget === stretch ? 1 : 0);
            layout.addWidget(widget);
        }
        return layout;
    }

    protected async toggleWorkbenchTerminal(): Promise<void> {
        const terminals = this.shell.getWidgets('bottom').filter(widget => widget instanceof TerminalWidget);
        const activeTerminal = terminals.find(terminal => terminal === this.shell.activeWidget);
        if (activeTerminal && this.shell.isExpanded('bottom')) {
            await this.shell.collapsePanel('bottom');
            return;
        }
        const terminal = terminals.find(candidate => candidate === this.shell.bottomPanel.currentTitle?.owner) ?? terminals[0];
        if (terminal) {
            this.shell.expandPanel('bottom');
            await this.shell.activateWidget(terminal.id);
        } else {
            await this.execute('terminal:new');
        }
    }

    protected bindWindowDrag(surface: HTMLElement): void {
        if (!this.nativeChrome.isTauri) {
            return;
        }
        surface.addEventListener('mousedown', event => this.nativeChrome.startWindowDrag(event));
        surface.addEventListener('dblclick', event => {
            if (event.button === 0 && event.target instanceof HTMLElement && !event.target.closest('button, [data-no-drag]')) {
                this.nativeChrome.runWindowAction('toggleMaximize').catch(console.warn);
            }
        });
    }

    protected releaseStartupOverlay(): void {
        document.body.classList.add('ride-shell-interactive');
        if (this.nativeChrome.isTauri && document.getElementById('theia-app-shell')?.isConnected) {
            // The desktop shell is already interactive. Removing its hidden splash
            // also releases Theia's ready state from the splash transition timer.
            document.querySelector('.theia-preload')?.remove();
        }
        for (const overlay of Array.from(document.querySelectorAll<HTMLElement>('.theia-preload, .spinner-container'))) {
            overlay.setAttribute('aria-hidden', 'true');
        }
    }

    protected createIconButton(iconClass: string, label: string, command?: string): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'ride-icon-button';
        button.title = label;
        button.setAttribute('aria-label', label);
        button.setAttribute('data-no-drag', 'true');
        button.appendChild(this.createIcon(iconClass));
        if (command) {
            button.addEventListener('click', () => this.execute(command));
        }
        return button;
    }

    protected createWindowControls(): HTMLElement {
        const layout = getRideWindowControls(this.nativeChrome.platform);
        const controls = document.createElement('div');
        controls.className = 'ride-window-controls';
        controls.dataset.placement = layout.placement;
        controls.setAttribute('role', 'group');
        controls.setAttribute('aria-label', this.t('window'));
        controls.setAttribute('data-no-drag', 'true');

        const icons: Record<RideWindowControlAction, string> = {
            close: 'codicon-chrome-close',
            minimize: 'codicon-chrome-minimize',
            toggleMaximize: 'codicon-chrome-maximize'
        };
        for (const action of layout.actions) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = `ride-window-control ${action}`;
            button.title = this.t(action);
            button.setAttribute('aria-label', this.t(action));
            button.setAttribute('data-no-drag', 'true');
            button.appendChild(this.createIcon(icons[action]));
            button.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                this.nativeChrome.runWindowAction(action).catch(error => {
                    console.warn(`[R-IDE] Window action failed: ${action}`, error);
                });
            });
            controls.appendChild(button);
        }
        return controls;
    }

    protected createIcon(iconClass: string): HTMLSpanElement {
        const icon = document.createElement('span');
        icon.classList.add('codicon', iconClass);
        icon.setAttribute('aria-hidden', 'true');
        return icon;
    }

    protected createPanelSplitButton(options: {
        containerClass: string;
        iconClass: string;
        label: string;
        menuLabel: string;
        toggleCommand: string;
        switchKind: RideChromeSwitchKind;
    }): HTMLElement {
        const group = document.createElement('div');
        group.className = `ride-split-control ${options.containerClass}`;
        group.setAttribute('data-no-drag', 'true');

        const toggle = this.createIconButton(options.iconClass, options.label, options.toggleCommand);
        toggle.classList.add('ride-split-main');

        const menu = this.createIconButton('codicon-chevron-down', options.menuLabel);
        menu.classList.add('ride-split-menu');
        menu.setAttribute('aria-haspopup', 'menu');
        menu.addEventListener('click', event => this.openChromeSwitchMenu(event, menu, options.switchKind));

        group.append(toggle, menu);
        return group;
    }

    protected async openMainMenu(event: MouseEvent, anchor: HTMLElement): Promise<void> {
        event.preventDefault();
        event.stopPropagation();
        this.closeFallbackMenu();

        if (await this.nativeChrome.showNativeMenu(anchor, this.getRideLanguage())) {
            return;
        }

        this.openFallbackMenu(anchor);
    }

    protected openFallbackMenu(anchor: HTMLElement): void {
        const menu = document.createElement('div');
        menu.className = 'ride-fallback-menu';
        menu.setAttribute('role', 'menu');
        menu.setAttribute('data-no-drag', 'true');

        for (const group of getRideMainMenu(this.getRideLanguage())) {
            const section = document.createElement('section');
            section.className = 'ride-fallback-menu-section';
            const header = document.createElement('div');
            header.className = 'ride-fallback-menu-heading';
            header.textContent = group.label;
            section.appendChild(header);

            for (const action of group.actions) {
                const item = document.createElement('button');
                item.type = 'button';
                item.className = 'ride-fallback-menu-item';
                item.setAttribute('role', 'menuitem');
                const label = document.createElement('span');
                label.textContent = action.label;
                item.appendChild(label);
                item.addEventListener('click', () => {
                    this.closeFallbackMenu();
                    this.handleMenuCommand(action.command);
                });
                section.appendChild(item);
            }

            menu.appendChild(section);
        }

        this.mountChromePopup(menu, anchor);
    }

    protected openChromeSwitchMenu(event: MouseEvent, anchor: HTMLElement, kind: RideChromeSwitchKind): void {
        event.preventDefault();
        event.stopPropagation();
        this.closeFallbackMenu();

        const menu = document.createElement('div');
        menu.className = 'ride-fallback-menu ride-switch-menu';
        menu.setAttribute('role', 'menu');
        menu.setAttribute('data-no-drag', 'true');
        menu.dataset.switchKind = kind;

        menu.appendChild(this.createChromeSwitchSection(kind));
        this.mountChromePopup(menu, anchor);
    }

    protected openEditorToolsMenu(anchor: HTMLElement): void {
        this.closeFallbackMenu();
        const menu = document.createElement('div');
        menu.className = 'ride-fallback-menu ride-editor-tools-menu';
        menu.setAttribute('role', 'menu');
        const actions = this.createChromeMenuSection(this.t('moreTools'));
        actions.append(
            this.createChromeMenuItem(this.t('run'), 'codicon-play', () => this.execute('workbench.action.debug.run')),
            this.createChromeMenuItem(this.t('terminal'), 'codicon-terminal', () => this.toggleWorkbenchTerminal())
        );
        menu.append(actions, this.createChromeSwitchSection('left', true), this.createChromeSwitchSection('bottom'), this.createChromeSwitchSection('right'));
        this.mountChromePopup(menu, anchor);
    }

    protected createChromeSwitchSection(kind: RideChromeSwitchKind, addToggle = false): HTMLElement {
        const label = kind === 'left' ? this.t('leftSidebar') : kind === 'right' ? this.t('rightSidebar') : this.t('bottomPanel');
        const section = this.createChromeMenuSection(label);
        if (addToggle) {
            section.appendChild(this.createChromeMenuItem(this.t('toggleLeftSidebar'), 'codicon-layout-sidebar-left',
                () => this.execute('core.toggle.left.panel')));
        }
        for (const action of this.getChromeSwitchActions(kind)) {
            section.appendChild(this.createChromeMenuItem(action.label, action.icon, () => this.activateChromeSwitchAction(action)));
        }
        return section;
    }

    protected createChromeMenuSection(label: string): HTMLElement {
        const section = document.createElement('section');
        section.className = 'ride-fallback-menu-section';
        const header = document.createElement('div');
        header.className = 'ride-fallback-menu-heading';
        header.textContent = label;
        section.appendChild(header);
        return section;
    }

    protected createChromeMenuItem(label: string, icon: string, execute: () => Promise<unknown>): HTMLButtonElement {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'ride-fallback-menu-item ride-switch-menu-item';
        item.setAttribute('role', 'menuitem');
        const title = document.createElement('span');
        title.textContent = label;
        item.append(this.createIcon(icon), title);
        item.addEventListener('click', () => {
            this.closeFallbackMenu();
            execute().catch(console.warn);
        });
        return item;
    }

    protected mountChromePopup(menu: HTMLElement, anchor: HTMLElement): void {
        document.body.appendChild(menu);
        this.positionChromePopup(menu, anchor);
        this.fallbackMenu = menu;
        this.fallbackMenuAnchor = anchor;
        anchor.setAttribute('aria-expanded', 'true');
        document.addEventListener('mousedown', this.closeFallbackMenuOnOutsideClick, { capture: true });
        document.addEventListener('keydown', this.closeFallbackMenuOnEscape, { capture: true });
        menu.querySelector('button')?.focus({ preventScroll: true });
    }

    protected getChromeSwitchActions(kind: RideChromeSwitchKind): RideChromeSwitchAction[] {
        if (kind === 'left') {
            return [
                { label: this.t('explorer'), command: 'fileNavigator:toggle', icon: 'codicon-files', panel: 'left', widgetId: LEFT_VIEW_IDS.explorer },
                { label: this.t('search'), command: 'search-in-workspace.toggle', icon: 'codicon-search', panel: 'left', widgetId: LEFT_VIEW_IDS.search },
                { label: this.t('sourceControl'), command: 'scmView:toggle', icon: 'codicon-source-control', panel: 'left', widgetId: LEFT_VIEW_IDS.sourceControl },
                { label: this.t('runAndDebug'), command: 'debug:toggle', icon: 'codicon-debug-alt', panel: 'left', widgetId: LEFT_VIEW_IDS.runAndDebug },
                { label: this.t('extensions'), command: 'vsxExtensions.toggle', icon: 'codicon-extensions', panel: 'left', widgetId: LEFT_VIEW_IDS.extensions },
                { label: this.t('testExplorer'), icon: 'codicon-beaker', panel: 'left', widgetId: LEFT_VIEW_IDS.testExplorer, rank: 600 }
            ];
        }

        if (kind === 'right') {
            return [
                { label: this.t('aiAssistant'), command: 'aiChat:toggle', icon: 'codicon-comment-discussion', panel: 'right' },
                { label: this.t('outline'), command: 'outlineView:toggle', icon: 'codicon-list-tree', panel: 'right' },
                { label: this.t('memoryInspector'), command: 'memory-inspector-command', icon: 'codicon-symbol-number', panel: 'right' },
                { label: this.t('toggleRightSidebar'), command: 'core.toggle.right.panel', icon: 'codicon-layout-sidebar-right' }
            ];
        }

        return [
            { label: this.t('terminal'), command: 'workbench.action.terminal.toggleTerminal', icon: 'codicon-terminal', panel: 'bottom' },
            { label: this.t('problems'), command: 'problemsView:toggle', icon: 'codicon-warning', panel: 'bottom' },
            { label: this.t('output'), command: 'output:toggle', icon: 'codicon-output', panel: 'bottom' },
            { label: this.t('debugConsole'), command: 'debug:console:toggle', icon: 'codicon-debug-console', panel: 'bottom' },
            { label: this.t('toggleBottomPanel'), command: 'core.toggle.bottom.panel', icon: 'codicon-layout-panel' }
        ];
    }

    protected async activateChromeSwitchAction(action: RideChromeSwitchAction): Promise<void> {
        if (action.panel === 'left' && !environment.electron.is()) {
            await this.revealSidebarView(action);
            return;
        }
        if (action.command) {
            await this.execute(action.command, true);
        } else if (action.widgetId && action.panel) {
            await this.openChromeSwitchWidget(action);
        }
        if (action.panel) {
            this.shell.expandPanel(action.panel);
            this.shell.resize(this.getPanelSize(action.panel), action.panel);
            this.applySidePanelTitles();
        }
    }

    protected async toggleSidebarView(action: RideChromeSwitchAction): Promise<void> {
        if (this.shell.leftPanelHandler.tabBar.currentTitle?.owner.id === action.widgetId) {
            await this.shell.collapsePanel('left');
        } else {
            await this.revealSidebarView(action);
        }
    }

    protected async revealSidebarView(action: RideChromeSwitchAction): Promise<void> {
        const tabBar = this.shell.leftPanelHandler.tabBar;
        const existing = tabBar.titles.find(title => title.owner.id === action.widgetId);
        if (existing) {
            await this.shell.activateWidget(existing.owner.id);
        } else if (action.command) {
            await this.execute(action.command, true);
        } else {
            await this.openChromeSwitchWidget(action);
        }
        this.applySidePanelTitles();
    }

    protected async openChromeSwitchWidget(action: RideChromeSwitchAction): Promise<void> {
        if (!action.widgetId || !action.panel) {
            return;
        }
        const widget = await this.widgetManager.getOrCreateWidget(action.widgetId);
        if (!widget.isAttached) {
            await this.shell.addWidget(widget, { area: action.panel, rank: action.rank });
        }
        await this.shell.activateWidget(widget.id);
    }

    protected getPanelSize(panel: 'left' | 'right' | 'bottom'): number {
        if (panel === 'left') {
            return environment.electron.is() ? 292 : 224;
        }
        if (panel === 'right') {
            return 330;
        }
        return 220;
    }

    protected positionChromePopup(menu: HTMLElement, anchor: HTMLElement): void {
        const rect = anchor.getBoundingClientRect();
        const margin = 8;
        const rail = anchor.closest('.ride-wide-sidebar');
        if (rail) {
            const railRight = rail.getBoundingClientRect().right;
            const left = Math.min(railRight + margin, window.innerWidth - menu.offsetWidth - margin);
            const top = Math.min(rect.top, window.innerHeight - menu.offsetHeight - margin);
            menu.style.left = `${Math.round(Math.max(margin, left))}px`;
            menu.style.top = `${Math.round(Math.max(margin, top))}px`;
            return;
        }
        const top = Math.min(rect.bottom + 7, window.innerHeight - menu.offsetHeight - margin);
        const preferredLeft = rect.left > window.innerWidth / 2 ? rect.right - menu.offsetWidth : rect.left;
        const left = Math.max(margin, Math.min(preferredLeft, window.innerWidth - menu.offsetWidth - margin));
        menu.style.left = `${Math.round(left)}px`;
        menu.style.top = `${Math.round(Math.max(margin, top))}px`;
    }

    protected closeFallbackMenuOnOutsideClick = (event: MouseEvent): void => {
        if (event.target instanceof Node && this.fallbackMenu?.contains(event.target)) {
            return;
        }
        this.closeFallbackMenu();
    };

    protected closeFallbackMenuOnEscape = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') {
            const anchor = this.fallbackMenuAnchor;
            event.preventDefault();
            event.stopPropagation();
            this.closeFallbackMenu();
            anchor?.focus({ preventScroll: true });
        }
    };

    protected closeFallbackMenu(): void {
        this.fallbackMenu?.remove();
        this.fallbackMenu = undefined;
        this.fallbackMenuAnchor?.setAttribute('aria-expanded', 'false');
        this.fallbackMenuAnchor = undefined;
        document.removeEventListener('mousedown', this.closeFallbackMenuOnOutsideClick, { capture: true });
        document.removeEventListener('keydown', this.closeFallbackMenuOnEscape, { capture: true });
    }

    protected handleMenuCommand(command: string): void {
        if (command === 'ride.window.minimize') {
            this.nativeChrome.runWindowAction('minimize').catch(console.warn);
            return;
        }
        if (command === 'ride.window.toggleMaximize') {
            this.nativeChrome.runWindowAction('toggleMaximize').catch(console.warn);
            return;
        }
        if (command === RIDE_LANGUAGE_COMMANDS.SET_ENGLISH) {
            this.setRideLanguage('en');
            return;
        }
        if (command === RIDE_LANGUAGE_COMMANDS.SET_CHINESE) {
            this.setRideLanguage('zh-cn');
            return;
        }
        if (command === RIDE_LANGUAGE_COMMANDS.TOGGLE) {
            this.setRideLanguage(this.getRideLanguage() === 'en' ? 'zh-cn' : 'en');
            return;
        }
        this.execute(command, true);
    }

    protected getRideLanguage(): RideLanguage {
        return getStoredRideLanguage();
    }

    protected t(key: RideTextKey): string {
        return rideText(this.getRideLanguage(), key);
    }

    protected setRideLanguage(language: RideLanguage): void {
        const target = normalizeRideLanguage(language);
        const previous = window.localStorage.getItem(RIDE_LANGUAGE_STORAGE_KEY);
        const alreadyStored = previous ? normalizeRideLanguage(previous) === target : false;
        window.localStorage.setItem(RIDE_LANGUAGE_STORAGE_KEY, target);
        nls.setLocale(target);
        document.documentElement.setAttribute('lang', target === 'zh-cn' ? 'zh-CN' : 'en');
        this.applyRideLanguage();
        if (!alreadyStored) {
            this.windowService.setSafeToShutDown();
            this.windowService.reload();
        }
    }

    protected applyRideLanguage(): void {
        const language = this.getRideLanguage();
        document.body.dataset.rideLanguage = language;
        document.documentElement.setAttribute('lang', language === 'zh-cn' ? 'zh-CN' : 'en');
        this.updateButtonLabel('.ride-brand.ride-menu-button', this.t('openRideMenu'));
        const searchLabel = document.querySelector('.ride-workspace-search-label');
        if (searchLabel) {
            searchLabel.textContent = this.t('searchFiles');
        }
        this.updateButtonLabel('.ride-command-center', searchLabel ? this.t('searchFilesOrCommands') : this.t('openCommandPalette'));
        this.updateButtonLabel('.ride-run-button', this.t('run'));
        this.updateButtonLabel('.ride-editor-tools-overflow', this.t('moreTools'));
        this.updateButtonLabel('.ride-terminal-control', this.t('terminal'));
        this.updateButtonLabel('.ride-right-panel-control', this.t('toggleRightSidebar'));
        this.updateButtonLabel('.ride-left-sidebar-control .ride-split-main', this.t('toggleLeftSidebar'));
        this.updateButtonLabel('.ride-left-sidebar-control .ride-split-menu', this.t('selectLeftSidebarMenu'));
        this.updateButtonLabel('.ride-bottom-panel-control .ride-split-main', this.t('toggleBottomPanel'));
        this.updateButtonLabel('.ride-bottom-panel-control .ride-split-menu', this.t('selectBottomPanelMenu'));
        this.updateButtonLabel('.ride-right-sidebar-control .ride-split-main', this.t('toggleRightSidebar'));
        this.updateButtonLabel('.ride-right-sidebar-control .ride-split-menu', this.t('selectRightSidebarMenu'));
        const runLabel = document.querySelector<HTMLElement>('.ride-run-label');
        if (runLabel) {
            runLabel.textContent = this.t('run');
        }
        this.applyMenuLabels();
        this.applySidePanelTitles();
    }

    protected updateButtonLabel(selector: string, label: string): void {
        const button = document.querySelector<HTMLElement>(selector);
        if (button) {
            button.title = label;
            button.setAttribute('aria-label', label);
        }
    }

    protected menuBarLabel(key: RideTextKey, mnemonic: string): string {
        return this.getRideLanguage() === 'zh-cn' ? `${this.t(key)}(${mnemonic})` : this.t(key);
    }

    protected applyMenuLabels(): void {
        const labels = new Map<string, string>([
            ['File', this.menuBarLabel('file', 'F')],
            ['文件(F)', this.menuBarLabel('file', 'F')],
            ['Edit', this.menuBarLabel('edit', 'E')],
            ['编辑(E)', this.menuBarLabel('edit', 'E')],
            ['Selection', this.getRideLanguage() === 'zh-cn' ? '选择(S)' : 'Selection'],
            ['选择(S)', this.getRideLanguage() === 'zh-cn' ? '选择(S)' : 'Selection'],
            ['View', this.menuBarLabel('view', 'V')],
            ['查看(V)', this.menuBarLabel('view', 'V')],
            ['Go', this.menuBarLabel('go', 'G')],
            ['跳转(G)', this.menuBarLabel('go', 'G')],
            ['Run', this.menuBarLabel('run', 'R')],
            ['运行(R)', this.menuBarLabel('run', 'R')],
            ['Terminal', this.menuBarLabel('terminal', 'T')],
            ['终端(T)', this.menuBarLabel('terminal', 'T')],
            ['Help', this.menuBarLabel('help', 'H')],
            ['帮助(H)', this.menuBarLabel('help', 'H')]
        ]);
        const relabel = () => {
            for (const label of Array.from(document.querySelectorAll<HTMLElement>('.lm-MenuBar-itemLabel'))) {
                const text = label.textContent?.trim();
                const translated = text ? labels.get(text) : undefined;
                if (translated && label.textContent !== translated) {
                    label.textContent = translated;
                }
            }
        };
        relabel();
        const menuBar = document.getElementById('theia:menubar');
        if (menuBar && !menuBar.dataset.rideMenuLocalized) {
            menuBar.dataset.rideMenuLocalized = 'true';
            new MutationObserver(relabel).observe(menuBar, { childList: true, subtree: true, characterData: true });
        }
    }

    protected async restoreDemoWorkbench(): Promise<void> {
        await this.ensureNavigatorVisible();
        await this.openDemoEditors();
        await this.execute('terminal:new', true);
        this.shell.expandPanel('bottom');
        this.shell.resize(220, 'bottom');
        await this.ensurePanelVisible('theia-right-side-panel', 'aiChat:toggle');
        this.shell.expandPanel('right');
        this.shell.resize(330, 'right');
        this.applySidePanelTitles();
    }

    protected shouldRestoreDemoWorkbench(): boolean {
        return shouldRestoreDemoWorkbench(window);
    }

    protected async configureLeanStartup(): Promise<void> {
        await this.ensureNavigatorVisible();
        await this.shell.closeWidget(GETTING_STARTED_WIDGET_ID, { save: false }).catch(() => undefined);
        await this.shell.collapsePanel('bottom').catch(() => undefined);
        await this.shell.collapsePanel('right').catch(() => undefined);
        this.applySidePanelTitles();
    }

    protected async ensurePanelVisible(panelId: string, command: string): Promise<void> {
        const panel = document.getElementById(panelId);
        if (!panel || panel.classList.contains('lm-mod-hidden')) {
            await this.execute(command, true);
        }
    }

    protected async ensureNavigatorVisible(): Promise<void> {
        const legacyLayout = environment.electron.is();
        if (legacyLayout) {
            this.shell.expandPanel('left');
            this.shell.resize(this.getPanelSize('left'), 'left');
        }
        const navigator = this.shell.getWidgets('left').find(widget => widget.id === 'explorer-view-container');
        if (navigator) {
            if (this.shell.leftPanelHandler.tabBar.currentTitle?.owner !== navigator) {
                // Reveal the project tree without competing for focus with a
                // file being opened by the native launch request.
                if (legacyLayout) {
                    await this.shell.activateWidget(navigator.id);
                } else {
                    await this.shell.revealWidget(navigator.id);
                }
            }
            return;
        }
        const leftPanel = document.getElementById('theia-left-side-panel');
        const title = document.querySelector('.theia-sidepanel-toolbar.theia-left-side-panel .theia-sidepanel-title')?.textContent?.trim() ?? '';
        if (!leftPanel || leftPanel.classList.contains('lm-mod-hidden') || !/EXPLORER|Explorer|资源管理器/i.test(title)) {
            if (legacyLayout) {
                await this.execute('fileNavigator:toggle', true);
                this.shell.expandPanel('left');
                this.shell.resize(this.getPanelSize('left'), 'left');
            } else {
                const explorer = await this.widgetManager.getOrCreateWidget(LEFT_VIEW_IDS.explorer);
                if (!explorer.isAttached) {
                    await this.shell.addWidget(explorer, { area: 'left', rank: 100 });
                }
                await this.shell.revealWidget(explorer.id);
            }
        }
    }

    protected applySidePanelTitles(): void {
        const labels = new Map<string, string>([
            ['EXPLORER', this.t('explorer')],
            ['Explorer', this.t('explorer')],
            ['资源管理器', this.t('explorer')],
            ['Open Editors', this.t('openEditors')],
            ['SOURCE CONTROL', this.t('sourceControl')],
            ['Source Control', this.t('sourceControl')],
            ['源代码管理', this.t('sourceControl')],
            ['AI CHAT', this.t('aiAssistant')],
            ['AI Chat', this.t('aiAssistant')],
            ['AI 助手', this.t('aiAssistant')],
            ['OUTLINE', this.t('outline')],
            ['Outline', this.t('outline')],
            ['大纲', this.t('outline')],
            ['PROBLEMS', this.t('problems')],
            ['Problems', this.t('problems')],
            ['问题', this.t('problems')],
            ['EXTENSIONS', this.t('extensions')],
            ['Extensions', this.t('extensions')],
            ['扩展', this.t('extensions')],
            ['SETTINGS', this.t('settings')],
            ['Settings', this.t('settings')],
            ['设置', this.t('settings')],
            ['TIMELINE', this.t('timeline')],
            ['Timeline', this.t('timeline')],
            ['时间线', this.t('timeline')]
        ]);
        for (const label of Array.from(document.querySelectorAll<HTMLElement>('.theia-sidepanel-title'))) {
            const text = label.textContent?.trim();
            const localized = text ? labels.get(text) : undefined;
            if (localized) {
                const explorer = localized === this.t('explorer') && label.closest('.ride-wide-sidebar');
                const title = explorer ? this.t('projectFiles') : localized;
                if (label.textContent !== title) {
                    label.textContent = title;
                }
            }
        }
    }

    protected async openDemoEditors(): Promise<void> {
        const roots = await this.workspaceService.roots;
        const root = roots.find(candidate => candidate.resource.toString().toLowerCase().includes('r-project')) ?? roots[0];
        if (!root) {
            return;
        }

        const files = [
            'main.go',
            'internal/api/router.go',
            'internal/handler/user_handler.go',
            'internal/config/config.yaml',
            'internal/db/db.go'
        ];
        for (const [index, file] of files.entries()) {
            await open(this.openerService, root.resource.resolve(file), {
                activate: index === files.length - 1,
                preview: false,
                reveal: true
            } as never);
        }
    }

    protected async execute(command: string, silent = false): Promise<void> {
        try {
            await this.commandService.executeCommand(command);
        } catch (error) {
            if (!silent) {
                console.warn(`R-IDE command failed: ${command}`, error);
            }
        }
    }
}
