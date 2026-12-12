/********************************************************************************
 * Copyright (C) 2026 R-IDE contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

use serde::{Deserialize, Serialize};
use tauri::menu::{MenuBuilder, SubmenuBuilder};
use tauri::{AppHandle, Emitter, LogicalPosition, Manager, WebviewWindow};

use crate::startup_diagnostics::{StartupDiagnosticPhase, StartupDiagnostics};
use crate::startup_metrics::StartupMilestone;
use crate::AppState;

#[derive(Debug, Deserialize)]
pub struct MenuPopupRequest {
    pub x: f64,
    pub y: f64,
    pub language: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
struct NativeMenuCommandPayload {
    command: String,
}

#[tauri::command]
pub fn ride_start_window_drag(window: WebviewWindow) -> Result<(), String> {
    window.start_dragging().map_err(|error| error.to_string())
}

#[tauri::command]
pub fn ride_window_control(window: WebviewWindow, action: String) -> Result<(), String> {
    match action.as_str() {
        "close" => window.close(),
        "minimize" => window.minimize(),
        "toggleMaximize" => {
            if window.is_maximized().map_err(|error| error.to_string())? {
                window.unmaximize()
            } else {
                window.maximize()
            }
        }
        other => return Err(format!("Unsupported window action: {other}")),
    }
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn ride_set_macos_glass_theme(window: WebviewWindow, light: bool) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    if window.label() == "main" {
        let main_window = window.clone();
        return window
            .run_on_main_thread(move || set_macos_glass_theme(&main_window, light))
            .map_err(|error| error.to_string());
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (window, light);
    Ok(())
}

#[tauri::command]
pub fn ride_frontend_ready(
    app: AppHandle,
    window: WebviewWindow,
    locale: Option<String>,
) -> Result<(), String> {
    log::info!(
        "Frontend ready (locale={})",
        locale.as_deref().unwrap_or("unknown")
    );
    #[cfg(target_os = "macos")]
    expand_macos_startup_window(&window);

    let state = app.state::<AppState>();
    let report = state.launch_intent_router.frontend_ready_after_show(
        || window.set_focus(),
        |error| log::warn!("Failed to focus main window after frontend ready: {error}"),
        |intent| app.emit_to("main", "ride-open-request", intent),
    );
    for failure in report.failures {
        log::warn!(
            "Failed to emit frontend-ready launch intent {}: {}",
            failure.intent.id,
            failure.error
        );
    }
    Ok(())
}

#[tauri::command]
pub fn ride_record_startup_milestone(
    app: AppHandle,
    milestone: StartupMilestone,
) -> Result<(), String> {
    if !milestone.is_frontend_reportable() {
        return Err(format!(
            "Startup milestone {milestone:?} cannot be reported by the frontend"
        ));
    }

    app.state::<AppState>()
        .startup_metrics
        .record_or_warn(milestone);
    Ok(())
}

fn record_startup_diagnostic(diagnostics: &StartupDiagnostics, phase: StartupDiagnosticPhase) {
    diagnostics.record_or_warn(phase);
}

#[tauri::command]
pub fn ride_record_startup_diagnostic(
    app: AppHandle,
    phase: StartupDiagnosticPhase,
) -> Result<(), String> {
    record_startup_diagnostic(&app.state::<AppState>().startup_diagnostics, phase);
    Ok(())
}

#[tauri::command]
pub fn ride_show_main_menu(
    app: AppHandle,
    window: WebviewWindow,
    request: MenuPopupRequest,
) -> Result<(), String> {
    let english = request
        .language
        .as_deref()
        .map(|language| language.to_ascii_lowercase().starts_with("en"))
        .unwrap_or(false);
    let t = |zh: &'static str, en: &'static str| -> &'static str {
        if english {
            en
        } else {
            zh
        }
    };

    let zh_label = if english {
        "Chinese (Simplified)"
    } else {
        "✓ 简体中文"
    };
    let en_label = if english { "✓ English" } else { "English" };

    let file_menu = SubmenuBuilder::new(&app, t("文件", "File"))
        .text(
            "workbench.action.files.newUntitledFile",
            t("新建文件", "New File"),
        )
        .text("workspace:openFile", t("打开文件...", "Open File..."))
        .text("workspace:openFolder", t("打开文件夹...", "Open Folder..."))
        .text("workspace:openRecent", t("打开最近", "Open Recent"))
        .separator()
        .text("core.save", t("保存", "Save"))
        .text("core.saveAll", t("全部保存", "Save All"))
        .build()
        .map_err(|error| error.to_string())?;

    let edit_menu = SubmenuBuilder::new(&app, t("编辑", "Edit"))
        .text("core.undo", t("撤销", "Undo"))
        .text("core.redo", t("重做", "Redo"))
        .separator()
        .text("core.cut", t("剪切", "Cut"))
        .text("core.copy", t("复制", "Copy"))
        .text("core.paste", t("粘贴", "Paste"))
        .text("core.find", t("查找", "Find"))
        .build()
        .map_err(|error| error.to_string())?;

    let view_menu = SubmenuBuilder::new(&app, t("视图", "View"))
        .text(
            "workbench.action.showCommands",
            t("命令面板...", "Command Palette..."),
        )
        .text(
            "workbench.action.quickOpen",
            t("快速打开...", "Quick Open..."),
        )
        .separator()
        .text("fileNavigator:toggle", t("资源管理器", "Explorer"))
        .text(
            "core.toggle.left.panel",
            t("切换左侧栏", "Toggle Left Sidebar"),
        )
        .text(
            "core.toggle.bottom.panel",
            t("切换底部面板", "Toggle Bottom Panel"),
        )
        .text(
            "core.toggle.right.panel",
            t("切换右侧栏", "Toggle Right Sidebar"),
        )
        .build()
        .map_err(|error| error.to_string())?;

    let run_menu = SubmenuBuilder::new(&app, t("运行", "Run"))
        .text("workbench.action.debug.run", t("运行", "Run"))
        .text(
            "workbench.action.debug.start",
            t("开始调试", "Start Debugging"),
        )
        .separator()
        .text("terminal:new", t("新建终端", "New Terminal"))
        .text(
            "terminal:new:active:workspace",
            t("在工作区中新建终端", "New Terminal in Workspace"),
        )
        .build()
        .map_err(|error| error.to_string())?;

    let window_menu = SubmenuBuilder::new(&app, t("窗口", "Window"))
        .text("ride.window.minimize", t("最小化", "Minimize"))
        .text(
            "ride.window.toggleMaximize",
            t("最大化/还原", "Maximize/Restore"),
        )
        .separator()
        .text(
            "workbench.action.closeActiveEditor",
            t("关闭编辑器", "Close Editor"),
        )
        .text(
            "workbench.action.closeAllEditors",
            t("关闭所有编辑器", "Close All Editors"),
        )
        .build()
        .map_err(|error| error.to_string())?;

    let language_menu = SubmenuBuilder::new(&app, t("语言", "Language"))
        .text("ride.language.zh-cn", zh_label)
        .text("ride.language.en", en_label)
        .separator()
        .text(
            "workbench.action.configureLanguage",
            t("更多显示语言...", "Configure Display Language..."),
        )
        .build()
        .map_err(|error| error.to_string())?;

    let help_menu = SubmenuBuilder::new(&app, t("帮助", "Help"))
        .text("workbench.action.openGlobalSettings", t("设置", "Settings"))
        .text("theia-ide:documentation", t("文档", "Documentation"))
        .text("theia-ide:report-issue", t("报告问题", "Report Issue"))
        .build()
        .map_err(|error| error.to_string())?;

    let menu = MenuBuilder::new(&app)
        .item(&file_menu)
        .item(&edit_menu)
        .item(&view_menu)
        .item(&run_menu)
        .item(&window_menu)
        .item(&language_menu)
        .item(&help_menu)
        .separator()
        .text(
            "workbench.action.showCommands",
            t("命令面板...", "Command Palette..."),
        )
        .build()
        .map_err(|error| error.to_string())?;

    window
        .popup_menu_at(&menu, LogicalPosition::new(request.x, request.y))
        .map_err(|error| error.to_string())
}

pub fn install_menu_event_bridge(app: &AppHandle) {
    app.on_menu_event(|app_handle, event| {
        let command = event.id().as_ref().to_string();
        if command.starts_with("__") {
            return;
        }

        let payload = NativeMenuCommandPayload { command };
        if let Err(error) = app_handle.emit_to("main", "ride-native-menu-command", payload) {
            log::warn!("Failed to emit native menu command: {}", error);
        }
    });
}

pub fn configure_native_window(window: &WebviewWindow) {
    if let Err(error) = window.set_decorations(false) {
        log::warn!("Failed to disable native window decorations: {error}");
    }

    #[cfg(target_os = "macos")]
    {
        configure_macos_window(window);
        let glass = !objc2_app_kit::NSWorkspace::sharedWorkspace()
            .accessibilityDisplayShouldReduceTransparency()
            && try_apply_macos_liquid_glass(window);
        add_macos_window_tint(window, glass);
        log::info!(
            "{}",
            if glass {
                "Applied macOS Liquid Glass backing"
            } else {
                "Applied opaque macOS window backing"
            }
        );
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn expand_macos_startup_window(window: &WebviewWindow) {
    if window.label() != "main" {
        return;
    }
    let main_window = window.clone();
    if let Err(error) = window.run_on_main_thread(move || resize_macos_startup_window(&main_window))
    {
        log::warn!("Failed to schedule workbench window expansion: {error}");
    }
}

#[cfg(target_os = "macos")]
fn resize_macos_startup_window(window: &WebviewWindow) {
    use objc2_app_kit::{NSWindow, NSWorkspace};
    use std::sync::atomic::Ordering;

    let Some(config) = window
        .app_handle()
        .config()
        .app
        .windows
        .iter()
        .find(|entry| entry.label == "main")
    else {
        return;
    };
    let Ok(raw_window) = window.ns_window() else {
        return;
    };
    // The Tauri window owns this NSWindow for the duration of the main-thread callback.
    let Some(native_window) = (unsafe { raw_window.cast::<NSWindow>().as_ref() }) else {
        return;
    };
    if window
        .state::<AppState>()
        .macos_startup_expanded
        .swap(true, Ordering::Relaxed)
    {
        return;
    }

    let current = native_window.frame();
    let mut target = current;
    target.size.width = 1200.0;
    target.size.height = 800.0;
    let screen = native_window.screen().map(|screen| screen.visibleFrame());
    if let Some(area) = screen {
        target.size.width = target.size.width.min(area.size.width);
        target.size.height = target.size.height.min(area.size.height);
    }
    target.origin.x += (current.size.width - target.size.width) / 2.0;
    target.origin.y += (current.size.height - target.size.height) / 2.0;
    if let Some(area) = screen {
        target.origin.x = target.origin.x.clamp(
            area.origin.x,
            area.origin.x + (area.size.width - target.size.width),
        );
        target.origin.y = target.origin.y.clamp(
            area.origin.y,
            area.origin.y + (area.size.height - target.size.height),
        );
    }

    let animate = !NSWorkspace::sharedWorkspace().accessibilityDisplayShouldReduceMotion();
    native_window.setFrame_display_animate(target, true, animate);
    let mut minimum = target.size;
    minimum.width = config.min_width.unwrap_or(0.0).min(target.size.width);
    minimum.height = config.min_height.unwrap_or(0.0).min(target.size.height);
    native_window.setContentMinSize(minimum);
    if let Err(error) = window.set_resizable(config.resizable) {
        log::warn!("Failed to restore workbench window resizing: {error}");
    }
    log::info!("Expanded macOS startup window with animation={animate}");
}

#[cfg(target_os = "macos")]
fn add_macos_window_tint(window: &WebviewWindow, glass: bool) {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{
        NSAutoresizingMaskOptions, NSBox, NSBoxType, NSTitlePosition,
        NSUserInterfaceItemIdentification, NSWindow, NSWindowOrderingMode,
    };
    use objc2_foundation::ns_string;

    let (Some(main_thread), Ok(raw_window)) = (MainThreadMarker::new(), window.ns_window()) else {
        return;
    };
    // This function runs before the Tauri-owned window is shown.
    let Some(native_window) = (unsafe { raw_window.cast::<NSWindow>().as_ref() }) else {
        return;
    };
    let Some(content) = native_window.contentView() else {
        return;
    };

    let tint = NSBox::initWithFrame(main_thread.alloc(), content.bounds());
    tint.setIdentifier(Some(ns_string!("ride-window-tint")));
    tint.setBoxType(NSBoxType::Custom);
    tint.setTitlePosition(NSTitlePosition::NoTitle);
    tint.setBorderWidth(0.0);
    let light = matches!(window.theme(), Ok(tauri::Theme::Light));
    tint.setFillColor(&macos_window_tint(light, if glass { 0.80 } else { 1.0 }));
    tint.setAutoresizingMask(
        NSAutoresizingMaskOptions::ViewWidthSizable | NSAutoresizingMaskOptions::ViewHeightSizable,
    );
    // The native material was inserted behind every existing subview. Keep the tint below WebKit.
    let material = glass.then(|| content.subviews().firstObject()).flatten();
    if let Some(material) = material {
        content.addSubview_positioned_relativeTo(
            &tint,
            NSWindowOrderingMode::Above,
            Some(&material),
        );
    } else {
        content.addSubview_positioned_relativeTo(&tint, NSWindowOrderingMode::Below, None);
    }
}

#[cfg(target_os = "macos")]
fn macos_window_tint(light: bool, opacity: f64) -> objc2::rc::Retained<objc2_app_kit::NSColor> {
    let [red, green, blue] = if light {
        [238.0, 243.0, 250.0]
    } else {
        [20.0, 24.0, 33.0]
    };
    objc2_app_kit::NSColor::colorWithSRGBRed_green_blue_alpha(
        red / 255.0,
        green / 255.0,
        blue / 255.0,
        opacity,
    )
}

#[cfg(target_os = "macos")]
fn set_macos_glass_theme(window: &WebviewWindow, light: bool) {
    use objc2_app_kit::{NSBox, NSUserInterfaceItemIdentification, NSWindow};
    use objc2_foundation::ns_string;

    let Ok(raw_window) = window.ns_window() else {
        return;
    };
    // The main-thread callback borrows the Tauri-owned NSWindow.
    let Some(native_window) = (unsafe { raw_window.cast::<NSWindow>().as_ref() }) else {
        return;
    };
    if let Some(content) = native_window.contentView() {
        for view in content.subviews().iter() {
            if view.identifier().as_deref() == Some(ns_string!("ride-window-tint")) {
                if let Ok(tint) = view.downcast::<NSBox>() {
                    tint.setFillColor(&macos_window_tint(light, tint.fillColor().alphaComponent()));
                }
                break;
            }
        }
    }
}

#[cfg(target_os = "macos")]
const WINDOW_CORNER_RADIUS: f64 = 10.0;

#[cfg(target_os = "macos")]
fn configure_macos_window(window: &WebviewWindow) {
    use objc2::{class, msg_send, runtime::AnyObject};

    let Ok(ns_window_ptr) = window.ns_window() else {
        return;
    };

    unsafe {
        let ns_window = ns_window_ptr.cast::<AnyObject>();
        let clear_color: *mut AnyObject = msg_send![class!(NSColor), clearColor];

        let _: () = msg_send![ns_window, setOpaque: false];
        let _: () = msg_send![ns_window, setBackgroundColor: clear_color];
        let _: () = msg_send![ns_window, setHasShadow: true];
        let _: () = msg_send![ns_window, setMovableByWindowBackground: false];

        let content_view: *mut AnyObject = msg_send![ns_window, contentView];
        if !content_view.is_null() {
            let _: () = msg_send![content_view, setWantsLayer: true];

            let layer: *mut AnyObject = msg_send![content_view, layer];
            if !layer.is_null() {
                let _: () = msg_send![layer, setCornerRadius: WINDOW_CORNER_RADIUS];
                let _: () = msg_send![layer, setMasksToBounds: true];
                let _: () = msg_send![layer, setAllowsEdgeAntialiasing: true];
                let _: () = msg_send![layer, setNeedsDisplay];
            }
        }

        let _: () = msg_send![ns_window, invalidateShadow];
    }
}

#[cfg(target_os = "macos")]
fn try_apply_macos_liquid_glass(window: &WebviewWindow) -> bool {
    use objc2::{msg_send, rc::Retained, runtime::AnyClass, MainThreadMarker};
    use objc2_app_kit::{
        NSAutoresizingMaskOptions, NSGlassEffectView, NSGlassEffectViewStyle, NSWindow,
        NSWindowOrderingMode,
    };

    let Some(_main_thread) = MainThreadMarker::new() else {
        return false;
    };
    // AppKit on macOS 26 and later provides this class. Look it up at runtime so
    // earlier systems can continue using their existing Sidebar material.
    let Some(glass_class) = AnyClass::get(c"NSGlassEffectView") else {
        return false;
    };
    let Ok(ns_window) = window.ns_window() else {
        return false;
    };
    // Tauri owns the NSWindow and this function runs on the main thread.
    let Some(ns_window) = (unsafe { ns_window.cast::<NSWindow>().as_ref() }) else {
        return false;
    };
    let Some(content_view) = ns_window.contentView() else {
        return false;
    };
    // The runtime class above is NSGlassEffectView. AppKit's `new` returns an owned view.
    let glass: Option<Retained<NSGlassEffectView>> = unsafe { msg_send![glass_class, new] };
    let Some(glass) = glass else {
        return false;
    };

    glass.setFrame(content_view.bounds());
    glass.setStyle(NSGlassEffectViewStyle::Regular);
    glass.setCornerRadius(WINDOW_CORNER_RADIUS);
    glass.setAutoresizingMask(
        NSAutoresizingMaskOptions::ViewWidthSizable | NSAutoresizingMaskOptions::ViewHeightSizable,
    );
    // Preserve the WKWebView's parent, layout, and responder chain. The web
    // workbench controls which parts of the native backdrop are visible.
    content_view.addSubview_positioned_relativeTo(&glass, NSWindowOrderingMode::Below, None);
    true
}

#[cfg(test)]
mod startup_diagnostic_tests {
    use super::*;
    use crate::startup_diagnostics::{
        DiagnosticElapsedClock, StartupDiagnosticPhase, StartupDiagnosticReport,
        StartupDiagnosticReportWriter, StartupDiagnostics,
    };
    use crate::startup_metrics::{
        ElapsedClock, StartupMetrics, StartupMode, StartupReport, StartupReportWriter,
    };
    use std::io;
    use std::sync::{mpsc, Arc};
    use std::time::Duration;

    #[derive(Debug)]
    struct FixedClock;

    impl DiagnosticElapsedClock for FixedClock {
        fn elapsed_ms(&self) -> u64 {
            7
        }
    }

    impl ElapsedClock for FixedClock {
        fn elapsed_ms(&self) -> u64 {
            7
        }
    }

    struct CapturingDiagnosticWriter(mpsc::Sender<serde_json::Value>);

    impl StartupDiagnosticReportWriter for CapturingDiagnosticWriter {
        fn write(&mut self, report: &StartupDiagnosticReport) -> io::Result<()> {
            self.0
                .send(serde_json::to_value(report).map_err(io::Error::other)?)
                .map_err(|error| io::Error::other(error.to_string()))
        }
    }

    struct CapturingStartupWriter(mpsc::Sender<()>);

    impl StartupReportWriter for CapturingStartupWriter {
        fn write(&mut self, _report: &StartupReport) -> io::Result<()> {
            self.0
                .send(())
                .map_err(|error| io::Error::other(error.to_string()))
        }
    }

    #[test]
    fn startup_diagnostic_helper_is_safe_when_disabled() {
        let diagnostics =
            StartupDiagnostics::with_clock(None, "windows", "x86_64", 7, Arc::new(FixedClock));
        record_startup_diagnostic(
            &diagnostics,
            StartupDiagnosticPhase::FrontendInitializationStarted,
        );
    }

    #[test]
    fn startup_diagnostic_helper_records_only_the_companion_report() {
        let (diagnostic_sender, diagnostic_receiver) = mpsc::channel();
        let diagnostics = StartupDiagnostics::with_clock_and_writer(
            "windows",
            "x86_64",
            7,
            Arc::new(FixedClock),
            Box::new(CapturingDiagnosticWriter(diagnostic_sender)),
        );
        let (startup_sender, startup_receiver) = mpsc::channel();
        let _startup_metrics = StartupMetrics::with_clock_and_writer(
            "windows",
            "x86_64",
            7,
            StartupMode::RustGateway,
            Arc::new(FixedClock),
            Box::new(CapturingStartupWriter(startup_sender)),
        );

        record_startup_diagnostic(
            &diagnostics,
            StartupDiagnosticPhase::FrontendInitializationStarted,
        );

        let diagnostic = diagnostic_receiver
            .recv_timeout(Duration::from_secs(1))
            .expect("diagnostic snapshot");
        assert_eq!(diagnostic["phases"]["frontend_initialization_started"], 7);
        assert!(startup_receiver
            .recv_timeout(Duration::from_millis(20))
            .is_err());
    }
}
