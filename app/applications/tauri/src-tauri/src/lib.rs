/********************************************************************************
 * Copyright (C) 2026 R-IDE contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

// Tauri 应用库模块

pub mod commands;
pub mod download;
pub mod launch_intent;
pub mod native_chrome;
pub mod performance;
pub mod sidecar;
pub mod smoke;
pub mod startup;
pub mod startup_diagnostics;
pub mod startup_gateway;
mod startup_job;
pub mod startup_metrics;

use std::ffi::OsString;
use std::future::Future;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager};

const MAX_PENDING_LAUNCH_INTENTS: usize = 64;
pub const GATEWAY_WINDOW_VISIBLE_DEADLINE: std::time::Duration =
    std::time::Duration::from_millis(800);
pub const GATEWAY_BIND_CLEANUP_GRACE: std::time::Duration = std::time::Duration::from_millis(50);
pub const WINDOW_PRESENTATION_BUDGET: std::time::Duration = std::time::Duration::from_millis(200);
static NEXT_SECONDARY_WINDOW_ID: AtomicU64 = AtomicU64::new(1);

fn increment_saturating_counter(
    counter: &AtomicU64,
    limit: u64,
    update_order: Ordering,
    load_order: Ordering,
) {
    let mut count = counter.load(load_order);
    loop {
        let next = count.saturating_add(1).min(limit);
        match counter.compare_exchange_weak(count, next, update_order, load_order) {
            Ok(_) => return,
            Err(current) => count = current,
        }
    }
}

#[derive(Clone, Copy)]
enum RustStartupCheckpoint {
    RuntimePathsResolved,
    TauriSetupEntered,
    BackendSpawnRequested,
    WindowBuildStarted,
    WindowBuilt,
    WindowShown,
}

fn record_rust_startup_checkpoint(
    metrics: &startup_metrics::StartupMetrics,
    checkpoint: RustStartupCheckpoint,
) {
    let phase = match checkpoint {
        RustStartupCheckpoint::RuntimePathsResolved => {
            startup_metrics::StartupRustPhase::RuntimePathsResolved
        }
        RustStartupCheckpoint::TauriSetupEntered => {
            startup_metrics::StartupRustPhase::TauriSetupEntered
        }
        RustStartupCheckpoint::BackendSpawnRequested => {
            startup_metrics::StartupRustPhase::BackendSpawnRequested
        }
        RustStartupCheckpoint::WindowBuildStarted => {
            startup_metrics::StartupRustPhase::WindowBuildStarted
        }
        RustStartupCheckpoint::WindowBuilt => startup_metrics::StartupRustPhase::WindowBuilt,
        RustStartupCheckpoint::WindowShown => startup_metrics::StartupRustPhase::WindowShown,
    };
    metrics.record_rust_phase_or_warn(phase);
}

pub fn is_trusted_secondary_window_url(url: &tauri::Url, public_authority: &str) -> bool {
    let Ok(expected) = public_authority.parse::<SocketAddr>() else {
        return false;
    };
    expected.ip() == Ipv4Addr::LOCALHOST
        && url.scheme() == "http"
        && url.username().is_empty()
        && url.password().is_none()
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(expected.port())
        && url.path() == "/secondary-window.html"
        && url.query().is_none()
        && url.fragment().is_none()
}

fn should_record_smoke_document_lifecycle(
    window_label: &str,
    event: tauri::webview::PageLoadEvent,
) -> bool {
    window_label == "main" && event == tauri::webview::PageLoadEvent::Started
}

pub async fn shutdown_gateway_before_backend<G, B, E>(
    gateway_stop: G,
    backend_cleanup: B,
) -> Result<(), E>
where
    G: Future<Output = ()>,
    B: FnOnce() -> Result<(), E>,
{
    gateway_stop.await;
    backend_cleanup()
}

type ApplicationShutdownResult = Result<(), String>;

enum ApplicationShutdownState {
    Idle,
    Running,
    Complete(ApplicationShutdownResult),
}

enum ApplicationShutdownRole {
    Leader,
    Follower(tokio::sync::watch::Receiver<Option<ApplicationShutdownResult>>),
    Complete(ApplicationShutdownResult),
}

struct ApplicationShutdown {
    state: Mutex<ApplicationShutdownState>,
    completion: tokio::sync::watch::Sender<Option<ApplicationShutdownResult>>,
}

impl ApplicationShutdown {
    fn new() -> Self {
        let (completion, _) = tokio::sync::watch::channel(None);
        Self {
            state: Mutex::new(ApplicationShutdownState::Idle),
            completion,
        }
    }

    async fn run<G, GFut, B, BFut>(
        &self,
        gateway_stop: G,
        backend_cleanup: B,
    ) -> ApplicationShutdownResult
    where
        G: FnOnce() -> GFut,
        GFut: Future<Output = ApplicationShutdownResult>,
        B: FnOnce() -> BFut,
        BFut: Future<Output = ApplicationShutdownResult>,
    {
        let role = {
            let mut state = self
                .state
                .lock()
                .map_err(|_| "application shutdown state mutex is poisoned".to_string())?;
            match &*state {
                ApplicationShutdownState::Idle => {
                    *state = ApplicationShutdownState::Running;
                    ApplicationShutdownRole::Leader
                }
                ApplicationShutdownState::Running => {
                    ApplicationShutdownRole::Follower(self.completion.subscribe())
                }
                ApplicationShutdownState::Complete(result) => {
                    ApplicationShutdownRole::Complete(result.clone())
                }
            }
        };

        match role {
            ApplicationShutdownRole::Complete(result) => result,
            ApplicationShutdownRole::Follower(mut completion) => completion
                .wait_for(Option::is_some)
                .await
                .map(|result| result.clone().expect("shutdown completion is present"))
                .map_err(|_| "application shutdown completion channel closed".to_string())?,
            ApplicationShutdownRole::Leader => {
                let gateway_result = gateway_stop().await;
                let backend_result = backend_cleanup().await;
                let result = match (gateway_result, backend_result) {
                    (Ok(()), Ok(())) => Ok(()),
                    (Err(error), Ok(())) | (Ok(()), Err(error)) => Err(error),
                    (Err(gateway), Err(backend)) => Err(format!(
                        "gateway shutdown failed: {gateway}; backend cleanup failed: {backend}"
                    )),
                };
                let stored_result = {
                    let mut state = self
                        .state
                        .lock()
                        .map_err(|_| "application shutdown state mutex is poisoned".to_string())?;
                    *state = ApplicationShutdownState::Complete(result.clone());
                    result
                };
                self.completion.send_replace(Some(stored_result.clone()));
                stored_result
            }
        }
    }
}

pub async fn begin_gateway_retry_after_cleanup<C, E>(
    state: &startup_gateway::GatewayState,
    failed_generation: startup_gateway::BackendGeneration,
    cleanup: C,
) -> Result<startup_gateway::BackendGeneration, String>
where
    C: Future<Output = Result<(), E>>,
    E: std::fmt::Display,
{
    cleanup
        .await
        .map_err(|error| format!("Backend cleanup before retry failed: {error}"))?;
    state
        .begin_backend_retry(failed_generation)
        .await
        .map_err(|error| error.to_string())
}

async fn run_backend_retry_coordinator(
    app_handle: tauri::AppHandle,
    workspace: Option<PathBuf>,
    state: startup_gateway::GatewayState,
    public_authority: String,
    window_created: startup::StartupWindowCreatedGate,
    mut retries: tokio::sync::mpsc::Receiver<startup_gateway::RetryRequest>,
) {
    while let Some(request) = retries.recv().await {
        let generation = match begin_gateway_retry_after_cleanup(
            &state,
            request.generation(),
            sidecar::stop_backend_bounded(&app_handle, sidecar::BACKEND_CLEANUP_BOUND),
        )
        .await
        {
            Ok(generation) => generation,
            Err(error) => {
                log::warn!("Backend retry was rejected after cleanup: {error}");
                request.complete(false);
                continue;
            }
        };
        let backend_start = {
            let app_state = app_handle.state::<AppState>();
            let mut ownership = app_state.backend_ownership.lock().unwrap();
            if app_state.backend_retries_stopped.load(Ordering::Acquire) {
                request.complete(false);
                break;
            }
            ownership.reserve_start()
        };
        let publisher = sidecar::BackendReadinessPublisher::gateway(
            state.clone(),
            generation,
            public_authority.clone(),
            window_created.clone(),
        );
        request.complete(true);
        if let Err(error) =
            sidecar::start_backend(&app_handle, workspace.clone(), backend_start, publisher).await
        {
            log::warn!("Backend retry generation failed: {error}");
        }
    }
}

fn configure_local_proxy_bypass() {
    for name in ["NO_PROXY", "no_proxy"] {
        let mut entries = std::env::var(name)
            .unwrap_or_default()
            .split(',')
            .map(str::trim)
            .filter(|entry| !entry.is_empty())
            .map(str::to_string)
            .collect::<Vec<_>>();

        for local in ["127.0.0.1", "localhost", "::1"] {
            if !entries.iter().any(|entry| entry == local) {
                entries.push(local.to_string());
            }
        }

        std::env::set_var(name, entries.join(","));
    }
}

// 全局状态：存储 Node.js 后端的端口号
pub struct AppState {
    pub backend_port: Mutex<Option<u16>>,
    pub backend_ready_pid: Mutex<Option<u32>>,
    pub backend_spawn_count: AtomicU64,
    pub backend_ownership: Mutex<startup::BackendOwnershipState>,
    pub backend_stop_fallback: Mutex<Option<(u32, tokio::sync::mpsc::UnboundedSender<()>)>>,
    pub backend_cleanup_notify: tokio::sync::Notify,
    pub backend_cleanup_gate: Arc<tokio::sync::Mutex<()>>,
    pub backend_retries_stopped: std::sync::atomic::AtomicBool,
    pub downloads: download::DownloadManager,
    pub launch_intent_router: launch_intent::LaunchIntentRouter,
    pub performance: performance::PerformanceSampler,
    pub smoke: smoke::SmokeProtocol,
    pub startup_diagnostics: startup_diagnostics::StartupDiagnostics,
    pub startup_metrics: startup_metrics::StartupMetrics,
    pub startup_mode: Mutex<startup_metrics::StartupMode>,
    pub gateway: Mutex<Option<startup_gateway::StartupGateway>>,
    pub runtime_paths: startup::RuntimePathsCache,
    #[cfg(target_os = "macos")]
    macos_startup_expanded: AtomicBool,
    application_shutdown: ApplicationShutdown,
    application_cleanup_retry_running: AtomicBool,
    application_cleanup_recovered: AtomicBool,
}

impl AppState {
    fn new(
        initial_launch_intent: Option<launch_intent::LaunchIntent>,
        smoke: smoke::SmokeProtocol,
        startup_diagnostics: startup_diagnostics::StartupDiagnostics,
        startup_metrics: startup_metrics::StartupMetrics,
        startup_mode: startup_metrics::StartupMode,
        runtime_paths: startup::RuntimePaths,
    ) -> Self {
        Self {
            backend_port: Mutex::new(None),
            backend_ready_pid: Mutex::new(None),
            backend_spawn_count: AtomicU64::new(0),
            backend_ownership: Mutex::new(startup::BackendOwnershipState::default()),
            backend_stop_fallback: Mutex::new(None),
            backend_cleanup_notify: tokio::sync::Notify::new(),
            backend_cleanup_gate: Arc::new(tokio::sync::Mutex::new(())),
            backend_retries_stopped: std::sync::atomic::AtomicBool::new(false),
            downloads: download::DownloadManager::new(),
            launch_intent_router: launch_intent::LaunchIntentRouter::new(
                MAX_PENDING_LAUNCH_INTENTS,
                initial_launch_intent,
            ),
            performance: performance::PerformanceSampler::default(),
            smoke,
            startup_diagnostics,
            startup_metrics,
            startup_mode: Mutex::new(startup_mode),
            gateway: Mutex::new(None),
            runtime_paths: startup::RuntimePathsCache::initialized(runtime_paths),
            #[cfg(target_os = "macos")]
            macos_startup_expanded: AtomicBool::new(false),
            application_shutdown: ApplicationShutdown::new(),
            application_cleanup_retry_running: AtomicBool::new(false),
            application_cleanup_recovered: AtomicBool::new(false),
        }
    }
}

fn performance_snapshot_for_current_process<F>(
    backend_ownership: &Mutex<startup::BackendOwnershipState>,
    sample: F,
) -> Result<performance::PerformanceSnapshot, String>
where
    F: FnOnce(u32, Option<u32>) -> Result<performance::PerformanceSnapshot, String>,
{
    let backend_pid = backend_ownership
        .lock()
        .map_err(|_| "backend ownership mutex is poisoned".to_string())?
        .pid();
    sample(std::process::id(), backend_pid)
}

/// Registers the activation plugin first, then injects its state before the
/// returned builder can initialize plugins.
fn configure_activation_builder<B, P, RegisterPlugin, ManageState>(
    builder: B,
    activation_plugin: P,
    state: AppState,
    register_plugin: RegisterPlugin,
    manage_state: ManageState,
) -> B
where
    RegisterPlugin: FnOnce(B, P) -> B,
    ManageState: FnOnce(B, AppState) -> B,
{
    let builder = register_plugin(builder, activation_plugin);
    manage_state(builder, state)
}

fn select_initial_workspace(
    initial_launch_intent: Option<&launch_intent::LaunchIntent>,
    validated_smoke_workspace: Option<PathBuf>,
) -> Option<PathBuf> {
    initial_launch_intent
        .map(|intent| intent.workspace.clone())
        .or(validated_smoke_workspace)
}

fn trusted_secondary_window_authority(app: &tauri::AppHandle) -> Option<String> {
    let state = app.try_state::<AppState>()?;
    if let Some(gateway) = state.gateway.lock().ok()?.as_ref() {
        return Some(gateway.public_authority());
    }
    let mode = *state.startup_mode.lock().ok()?;
    match mode {
        startup_metrics::StartupMode::LegacyExplicit
        | startup_metrics::StartupMode::LegacyFallback => {
            Some(format!("127.0.0.1:{}", sidecar::BACKEND_PORT))
        }
        startup_metrics::StartupMode::RustGateway => None,
    }
}

fn register_gateway_capability(
    app: &tauri::App,
    spec: &startup::GatewayCapabilitySpec,
) -> tauri::Result<()> {
    let mut capability = tauri::ipc::CapabilityBuilder::new(spec.identifier.clone())
        .local(false)
        .remote(spec.origin.clone())
        .windows(["main", "theia-secondary-*"]);
    for permission in &spec.permissions {
        capability = capability.permission(*permission);
    }
    app.add_capability(capability)
}

async fn shutdown_application(app_handle: &tauri::AppHandle) -> Result<(), String> {
    let Some(state) = app_handle.try_state::<AppState>() else {
        return sidecar::stop_backend_bounded(app_handle, sidecar::BACKEND_CLEANUP_BOUND).await;
    };
    state
        .application_shutdown
        .run(
            || async {
                let gateway = {
                    let _ownership = state
                        .backend_ownership
                        .lock()
                        .map_err(|_| "backend ownership mutex is poisoned".to_string())?;
                    state.backend_retries_stopped.store(true, Ordering::Release);
                    state
                        .gateway
                        .lock()
                        .map_err(|_| "gateway mutex is poisoned".to_string())?
                        .take()
                };
                if let Some(gateway) = gateway {
                    gateway.shutdown().await;
                }
                Ok(())
            },
            || sidecar::stop_backend_bounded(app_handle, sidecar::BACKEND_CLEANUP_BOUND),
        )
        .await
}

fn request_application_shutdown(app_handle: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        match shutdown_application(&app_handle).await {
            Ok(()) => app_handle.exit(0),
            Err(error) => {
                log::warn!("Failed to stop application during asynchronous shutdown: {error}");
                retain_failed_application_cleanup(&app_handle);
            }
        }
    });
}

fn retain_failed_application_cleanup(app_handle: &tauri::AppHandle) {
    const STRICT_CLEANUP_ATTEMPTS_BEFORE_FORCE: u32 = 3;
    let Some(state) = app_handle.try_state::<AppState>() else {
        log::error!("Cannot retain failed application cleanup without managed state");
        return;
    };
    if state
        .application_cleanup_retry_running
        .swap(true, Ordering::AcqRel)
    {
        return;
    }

    let app_handle = app_handle.clone();
    std::thread::spawn(move || {
        let mut failed_attempts = 0_u32;
        loop {
            std::thread::sleep(std::time::Duration::from_millis(100));
            match tauri::async_runtime::block_on(sidecar::stop_backend_bounded(
                &app_handle,
                sidecar::BACKEND_CLEANUP_BOUND,
            )) {
                Ok(()) => {
                    if let Some(state) = app_handle.try_state::<AppState>() {
                        state
                            .application_cleanup_recovered
                            .store(true, Ordering::Release);
                    }
                    app_handle.exit(0);
                    return;
                }
                Err(error) => {
                    failed_attempts = failed_attempts.saturating_add(1);
                    log::warn!("Retained application cleanup is still pending: {error}");
                    if failed_attempts < STRICT_CLEANUP_ATTEMPTS_BEFORE_FORCE {
                        continue;
                    }
                    match tauri::async_runtime::block_on(sidecar::force_release_backend_for_exit(
                        &app_handle,
                        sidecar::BACKEND_CLEANUP_BOUND,
                    )) {
                        Ok(()) => {
                            if let Some(state) = app_handle.try_state::<AppState>() {
                                state
                                    .application_cleanup_recovered
                                    .store(true, Ordering::Release);
                            }
                            app_handle.exit(0);
                            return;
                        }
                        Err(force_error) => {
                            log::error!(
                            "Forced retained application cleanup is still pending: {force_error}"
                        );
                            failed_attempts = 0;
                        }
                    }
                }
            }
        }
    });
}

fn restore_main_window(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        log::warn!("Cannot restore main window for desktop activation: window is unavailable");
        return;
    };

    for (operation, result) in [
        (
            "enable cursor events",
            window.set_ignore_cursor_events(false),
        ),
        ("unminimize", window.unminimize()),
        ("show", window.show()),
        ("focus", window.set_focus()),
    ] {
        if let Err(error) = result {
            log::warn!("Failed to {operation} main window: {error}");
        }
    }
}

fn log_launch_intent_delivery_failures<E: std::fmt::Display>(
    context: &str,
    failures: Vec<launch_intent::LaunchIntentDeliveryFailure<E>>,
) {
    for failure in failures {
        log::warn!(
            "Failed to emit {context} launch intent {}: {}",
            failure.intent.id,
            failure.error
        );
    }
}

fn close_secondary_windows(app_handle: &tauri::AppHandle) {
    for (label, window) in app_handle.webview_windows() {
        if label.starts_with("theia-secondary-") {
            if let Err(error) = window.close() {
                log::warn!("Failed to close secondary window {label}: {error}");
            }
        }
    }
}

#[cfg(unix)]
fn install_shutdown_signal_handlers(app_handle: tauri::AppHandle) {
    use signal_hook::consts::signal::{SIGINT, SIGTERM};
    use signal_hook::iterator::Signals;

    let mut signals = match Signals::new([SIGINT, SIGTERM]) {
        Ok(signals) => signals,
        Err(e) => {
            log::warn!("Failed to install shutdown signal handlers: {}", e);
            return;
        }
    };

    std::thread::spawn(move || {
        if signals.forever().next().is_some() {
            match tauri::async_runtime::block_on(shutdown_application(&app_handle)) {
                Ok(()) => app_handle.exit(0),
                Err(e) => {
                    log::warn!("Failed to stop application after shutdown signal: {}", e);
                    retain_failed_application_cleanup(&app_handle);
                }
            }
        }
    });
}

#[cfg(not(unix))]
fn install_shutdown_signal_handlers(_app_handle: tauri::AppHandle) {}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let visibility_deadline = startup::StartupVisibilityDeadline::new(
        tokio::time::Instant::now(),
        GATEWAY_WINDOW_VISIBLE_DEADLINE,
        WINDOW_PRESENTATION_BUDGET,
    )
    .expect("the static window visibility budget must be valid");
    let _startup_job_lease = match startup_job::create_for_current_process_if_requested(
        std::env::var_os(startup_metrics::STARTUP_REPORT_ENV).is_some(),
    ) {
        Ok(lease) => lease,
        Err(error) => {
            eprintln!("Failed to establish measured-startup Windows Job Object: {error}");
            std::process::exit(1);
        }
    };
    let requested_startup_mode = startup_metrics::StartupMode::from_env();
    let startup_diagnostics = startup_diagnostics::StartupDiagnostics::from_env();
    let startup_metrics = startup_metrics::StartupMetrics::from_env(requested_startup_mode);
    if let Err(error) = initialize_current_startup_metrics(&startup_metrics, requested_startup_mode)
    {
        eprintln!("Warning: failed to initialize startup metrics: {error}");
    }
    let context = tauri::generate_context!();
    let Some(mut main_window_config) = context
        .config()
        .app
        .windows
        .iter()
        .find(|config| config.label == "main")
        .cloned()
    else {
        eprintln!("Failed to start R-IDE: missing main window configuration");
        return;
    };
    #[cfg(target_os = "macos")]
    {
        main_window_config.width = 480.0;
        main_window_config.height = 300.0;
        main_window_config.min_width = None;
        main_window_config.min_height = None;
        main_window_config.resizable = false;
    }
    let runtime_paths = match sidecar::resolve_runtime_paths_before_app(context.package_info()) {
        Ok(paths) => paths,
        Err(error) => {
            eprintln!("Failed to resolve startup paths: {error}");
            return;
        }
    };
    record_rust_startup_checkpoint(
        &startup_metrics,
        RustStartupCheckpoint::RuntimePathsResolved,
    );
    let pending_startup_launch = tauri::async_runtime::block_on(
        startup::StartupCoordinator::new(
            requested_startup_mode,
            startup_metrics.clone(),
            visibility_deadline,
        )
        .begin_launch(
            runtime_paths.gateway_frontend_directory(),
            main_window_config.url.clone(),
        ),
    );
    let config_path = sidecar::node_runtime_path(&runtime_paths.config_directory());
    let desktop_context = serde_json::json!({
        "configDirectory": config_path.to_str().filter(|_| config_path.is_absolute() && std::env::var_os("RIDE_BACKEND_PATH").is_none()),
        "metrics": std::env::var_os(startup_metrics::STARTUP_REPORT_ENV).is_some(),
        "diagnostics": std::env::var_os(startup_diagnostics::STARTUP_DIAGNOSTIC_REPORT_ENV).is_some(),
    });
    configure_local_proxy_bypass();
    let _ = env_logger::try_init();

    let initial_cwd = std::env::current_dir().unwrap_or_else(|error| {
        log::warn!("Failed to read initial launch cwd: {error}");
        PathBuf::new()
    });
    let initial_launch_intent = launch_intent::parse_args(
        std::env::args_os(),
        &initial_cwd,
        launch_intent::LaunchSource::Initial,
        1,
    );
    let smoke = smoke::SmokeProtocol::from_process_environment();
    let initial_workspace = select_initial_workspace(
        initial_launch_intent.as_ref(),
        smoke.active_workspace_root(),
    );
    let state = AppState::new(
        initial_launch_intent,
        smoke,
        startup_diagnostics,
        startup_metrics,
        requested_startup_mode,
        runtime_paths,
    );

    let builder = configure_activation_builder(
        tauri::Builder::default(),
        tauri_plugin_single_instance::init(|app, args, cwd| {
            let state = app.state::<AppState>();
            let report = state.launch_intent_router.route_forwarded_args(
                args.into_iter().map(OsString::from),
                Path::new(&cwd),
                || restore_main_window(app),
                |intent| app.emit_to("main", "ride-open-request", intent),
            );
            log_launch_intent_delivery_failures("single-instance", report.failures);
        }),
        state,
        |builder, plugin| builder.plugin(plugin),
        |builder, state| builder.manage(state),
    );

    let app = builder
        .setup(move |app| {
            record_rust_startup_checkpoint(
                &app.state::<AppState>().startup_metrics,
                RustStartupCheckpoint::TauriSetupEntered,
            );
            native_chrome::install_menu_event_bridge(app.handle());

            let mut launch = tauri::async_runtime::block_on(
                pending_startup_launch.complete(),
            )
            .map_err(|error| std::io::Error::other(error.to_string()))?;
            let presentation = startup::present_startup_window(
                visibility_deadline,
                || -> Result<tauri::WebviewWindow, Box<dyn std::error::Error>> {
                    if let Some(reason) = launch.fallback_reason.as_deref() {
                        log::warn!(
                            "Startup gateway unavailable; using legacy fallback: {reason}"
                        );
                    }
                    *app.state::<AppState>().startup_mode.lock().unwrap() = launch.mode;

                    let window_created_gate = launch.window_created_gate();
                    let readiness_publisher = match launch.gateway.as_ref() {
                        Some(gateway) => {
                            let capability = startup::GatewayCapabilitySpec::for_gateway(gateway);
                            register_gateway_capability(app, &capability)?;
                            sidecar::BackendReadinessPublisher::gateway(
                                gateway.state(),
                                launch.backend_generation,
                                gateway.public_authority(),
                                window_created_gate.clone(),
                            )
                        }
                        None => sidecar::BackendReadinessPublisher::legacy(),
                    };
                    if !launch.dispatch_initial_navigation(|url| main_window_config.url = url) {
                        return Err(std::io::Error::other(
                            "main window initial navigation was already dispatched",
                        )
                        .into());
                    }
                    let retry_coordinator = launch.gateway.as_mut().and_then(|gateway| {
                        gateway.take_retry_requests().map(|requests| {
                            (
                                requests,
                                gateway.state(),
                                gateway.public_authority(),
                                window_created_gate.clone(),
                            )
                        })
                    });
                    *app.state::<AppState>().gateway.lock().unwrap() = launch.gateway.take();

                    let app_handle = app.handle().clone();
                    let retry_workspace = initial_workspace.clone();
                    let backend_start = app
                        .state::<AppState>()
                        .backend_ownership
                        .lock()
                        .unwrap()
                        .reserve_start();
                    record_rust_startup_checkpoint(
                        &app.state::<AppState>().startup_metrics,
                        RustStartupCheckpoint::BackendSpawnRequested,
                    );
                    tauri::async_runtime::spawn(async move {
                        if let Err(e) = sidecar::start_backend(
                            &app_handle,
                            initial_workspace,
                            backend_start,
                            readiness_publisher,
                        )
                        .await
                        {
                            eprintln!("Failed to start backend: {}", e);
                        }
                    });
                    if let Some((requests, state, public_authority, window_created)) =
                        retry_coordinator
                    {
                        let retry_app_handle = app.handle().clone();
                        tauri::async_runtime::spawn(run_backend_retry_coordinator(
                            retry_app_handle,
                            retry_workspace,
                            state,
                            public_authority,
                            window_created,
                            requests,
                        ));
                    }

                    let secondary_window_app = app.handle().clone();
                    record_rust_startup_checkpoint(
                        &app.state::<AppState>().startup_metrics,
                        RustStartupCheckpoint::WindowBuildStarted,
                    );
                    let mut builder = tauri::WebviewWindowBuilder::from_config(app.handle(), &main_window_config)?;
                    if let tauri::WebviewUrl::External(url) = &main_window_config.url {
                        let origin = serde_json::to_string(&url.origin().ascii_serialization())?;
                        builder = builder.initialization_script(format!(
                            "if (window === window.top && location.origin === {origin} && (location.pathname === '/' || location.pathname === '/index.html')) {{ Object.defineProperty(window, '__rideDesktopContext', {{ value: Object.freeze({desktop_context}) }}); }}"
                        ));
                    }
                    let window = builder
                            .on_page_load(|window, payload| {
                                if should_record_smoke_document_lifecycle(
                                    window.label(),
                                    payload.event(),
                                ) {
                                    window
                                        .state::<AppState>()
                                        .smoke
                                        .record_document_lifecycle(window.label());
                                }
                            })
                            .on_new_window(move |url, features| {
                                let Some(public_authority) =
                                    trusted_secondary_window_authority(&secondary_window_app)
                                else {
                                    log::warn!(
                                        "Denied secondary-window navigation without an active startup authority"
                                    );
                                    return tauri::webview::NewWindowResponse::Deny;
                                };
                                if !is_trusted_secondary_window_url(&url, &public_authority) {
                                    log::warn!(
                                        "Denied untrusted secondary-window navigation: {url}"
                                    );
                                    return tauri::webview::NewWindowResponse::Deny;
                                }

                                let id =
                                    NEXT_SECONDARY_WINDOW_ID.fetch_add(1, Ordering::Relaxed);
                                let label = format!("theia-secondary-{id}");
                                let blank_url = tauri::Url::parse("about:blank").expect(
                                    "the static secondary-window bootstrap URL must be valid",
                                );
                                let builder = tauri::WebviewWindowBuilder::new(
                                    &secondary_window_app,
                                    label,
                                    tauri::WebviewUrl::External(blank_url),
                                )
                                .window_features(features)
                                .title("R-IDE")
                                .on_document_title_changed(|window, title| {
                                    if let Err(error) = window.set_title(&title) {
                                        log::warn!(
                                            "Failed to update secondary-window title: {error}"
                                        );
                                    }
                                });

                                match builder.build() {
                                    Ok(window) => {
                                        tauri::webview::NewWindowResponse::Create { window }
                                    }
                                    Err(error) => {
                                        log::warn!(
                                            "Failed to create secondary Tauri window: {error}"
                                        );
                                        tauri::webview::NewWindowResponse::Deny
                                    }
                                }
                            })
                            .build()?;
                    record_rust_startup_checkpoint(
                        &app.state::<AppState>().startup_metrics,
                        RustStartupCheckpoint::WindowBuilt,
                    );
                    launch.mark_window_created();
                    Ok(window)
                },
                |window| {
                    native_chrome::configure_native_window(window);
                    Ok(window.show()?)
                },
                tokio::time::Instant::now,
            )?;
            record_rust_startup_checkpoint(
                &app.state::<AppState>().startup_metrics,
                RustStartupCheckpoint::WindowShown,
            );
            app.state::<AppState>()
                .startup_metrics
                .record_or_warn(startup_metrics::StartupMilestone::NativeWindowVisible);
            #[cfg(target_os = "macos")]
            {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    // A stalled frontend must not leave working controls confined to the splash size.
                    tokio::time::sleep(std::time::Duration::from_secs(12)).await;
                    if let Some(window) = handle.get_webview_window("main") {
                        native_chrome::expand_macos_startup_window(&window);
                    }
                });
            }
            if !presentation.shown_within_deadline {
                log::warn!(
                    "Native window became visible after the absolute {}ms startup deadline (presentation budget: {}ms)",
                    GATEWAY_WINDOW_VISIBLE_DEADLINE.as_millis(),
                    WINDOW_PRESENTATION_BUDGET.as_millis()
                );
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_backend_port,
            commands::ride_plugin_directories,
            commands::download_start,
            commands::download_cancel,
            commands::download_list,
            commands::download_plugin,
            commands::download_configured_plugins,
            native_chrome::ride_show_main_menu,
            native_chrome::ride_start_window_drag,
            native_chrome::ride_window_control,
            native_chrome::ride_set_macos_glass_theme,
            native_chrome::ride_frontend_ready,
            native_chrome::ride_record_startup_diagnostic,
            native_chrome::ride_record_startup_milestone,
            performance::ride_performance_snapshot,
            smoke::ride_smoke_plan,
            smoke::ride_smoke_record_step,
            smoke::ride_smoke_complete,
            commands::open_directory,
            commands::save_file,
            commands::show_in_folder,
        ])
        .build(context)
        .expect("error while building tauri application");

    install_shutdown_signal_handlers(app.handle().clone());

    app.run(|app_handle, event| match event {
        tauri::RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::CloseRequested { api, .. },
            ..
        } if label == "main" => {
            api.prevent_close();
            close_secondary_windows(app_handle);
            request_application_shutdown(app_handle.clone());
        }
        tauri::RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::Destroyed,
            ..
        } if label == "main" => {
            request_application_shutdown(app_handle.clone());
        }
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Opened { urls } => {
            let state = app_handle.state::<AppState>();
            let report = state.launch_intent_router.route_opened_urls(
                &urls,
                || restore_main_window(app_handle),
                |intent| app_handle.emit_to("main", "ride-open-request", intent),
            );
            log_launch_intent_delivery_failures("macOS opened URL", report.failures);
        }
        tauri::RunEvent::ExitRequested { api, .. } => {
            let cleanup_recovered = app_handle
                .try_state::<AppState>()
                .is_some_and(|state| state.application_cleanup_recovered.load(Ordering::Acquire));
            if !cleanup_recovered {
                if let Err(e) = tauri::async_runtime::block_on(shutdown_application(app_handle)) {
                    log::warn!("Failed to stop application during shutdown: {}", e);
                    api.prevent_exit();
                    retain_failed_application_cleanup(app_handle);
                }
            }
        }
        tauri::RunEvent::Exit => {
            if let Err(e) = tauri::async_runtime::block_on(shutdown_application(app_handle)) {
                log::warn!("Application exited before cleanup completed: {}", e);
            }
        }
        _ => {}
    });
}

pub fn initialize_current_startup_metrics(
    startup_metrics: &startup_metrics::StartupMetrics,
    requested_mode: startup_metrics::StartupMode,
) -> Result<(), startup_metrics::StartupMetricError> {
    startup_metrics.record(startup_metrics::StartupMilestone::ProcessStarted)?;
    let _ = requested_mode;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
    use std::sync::{mpsc, Arc};
    use std::time::Duration;

    #[test]
    fn smoke_document_lifecycle_counts_only_main_window_navigation_starts() {
        assert!(should_record_smoke_document_lifecycle(
            "main",
            tauri::webview::PageLoadEvent::Started,
        ));
        assert!(!should_record_smoke_document_lifecycle(
            "main",
            tauri::webview::PageLoadEvent::Finished,
        ));
        assert!(!should_record_smoke_document_lifecycle(
            "theia-secondary-1",
            tauri::webview::PageLoadEvent::Started,
        ));
    }

    #[tokio::test]
    async fn gateway_shutdown_failure_still_runs_and_aggregates_backend_cleanup() {
        let shutdown = ApplicationShutdown::new();
        let backend_cleanup_calls = Arc::new(AtomicUsize::new(0));
        let calls = Arc::clone(&backend_cleanup_calls);

        let result = shutdown
            .run(
                || async { Err("gateway listener close failed".to_string()) },
                move || async move {
                    calls.fetch_add(1, AtomicOrdering::SeqCst);
                    Err("backend tree cleanup failed".to_string())
                },
            )
            .await;

        assert_eq!(backend_cleanup_calls.load(AtomicOrdering::SeqCst), 1);
        assert_eq!(
            result,
            Err("gateway shutdown failed: gateway listener close failed; backend cleanup failed: backend tree cleanup failed".to_string())
        );
    }

    #[tokio::test]
    async fn concurrent_application_shutdowns_wait_for_one_ordered_failure() {
        let shutdown = Arc::new(ApplicationShutdown::new());
        let events = Arc::new(Mutex::new(Vec::new()));
        let backend_cleanup_calls = Arc::new(AtomicUsize::new(0));
        let (gateway_started, gateway_started_wait) = tokio::sync::oneshot::channel();
        let (release_gateway, gateway_release_wait) = tokio::sync::oneshot::channel();

        let first_shutdown = Arc::clone(&shutdown);
        let first_gateway_events = Arc::clone(&events);
        let first_backend_events = Arc::clone(&events);
        let first_backend_calls = Arc::clone(&backend_cleanup_calls);
        let first = tokio::spawn(async move {
            first_shutdown
                .run(
                    move || async move {
                        first_gateway_events
                            .lock()
                            .unwrap()
                            .push("gateway_close_started");
                        gateway_started.send(()).unwrap();
                        gateway_release_wait.await.unwrap();
                        first_gateway_events
                            .lock()
                            .unwrap()
                            .push("gateway_close_complete");
                        Ok(())
                    },
                    move || async move {
                        first_backend_calls.fetch_add(1, AtomicOrdering::SeqCst);
                        first_backend_events.lock().unwrap().push("backend_cleanup");
                        Err("first backend cleanup failed".to_string())
                    },
                )
                .await
        });
        gateway_started_wait.await.unwrap();

        let (second_started, second_started_wait) = tokio::sync::oneshot::channel();
        let second_shutdown = Arc::clone(&shutdown);
        let second = tokio::spawn(async move {
            second_started.send(()).unwrap();
            second_shutdown
                .run(
                    || async { panic!("concurrent caller started a second gateway shutdown") },
                    || async { panic!("concurrent caller started backend cleanup early") },
                )
                .await
        });
        second_started_wait.await.unwrap();
        tokio::task::yield_now().await;

        assert!(!second.is_finished());
        assert_eq!(backend_cleanup_calls.load(AtomicOrdering::SeqCst), 0);
        assert_eq!(*events.lock().unwrap(), ["gateway_close_started"]);

        release_gateway.send(()).unwrap();
        let first_result = first.await.unwrap();
        let second_result = second.await.unwrap();

        assert_eq!(
            first_result,
            Err("first backend cleanup failed".to_string())
        );
        assert_eq!(second_result, first_result);
        assert_eq!(backend_cleanup_calls.load(AtomicOrdering::SeqCst), 1);
        assert_eq!(
            *events.lock().unwrap(),
            [
                "gateway_close_started",
                "gateway_close_complete",
                "backend_cleanup"
            ]
        );
    }

    #[tokio::test]
    async fn retry_generation_waits_for_cleanup_and_then_advances_once() {
        let state =
            startup_gateway::GatewayState::new(startup_gateway::GatewayLimits::test_defaults());
        let first = state.begin_backend_start().await.unwrap();
        state.fail_backend(first, "first failed").await.unwrap();
        let (cleanup_done, cleanup_wait) = tokio::sync::oneshot::channel();
        let retry_state = state.clone();
        let retry = tokio::spawn(async move {
            begin_gateway_retry_after_cleanup(&retry_state, first, async move {
                cleanup_wait.await.map_err(|_| "cleanup cancelled")?;
                Ok::<(), &str>(())
            })
            .await
        });

        tokio::task::yield_now().await;
        let before_cleanup = state.snapshot().await;
        assert_eq!(before_cleanup.generation, first);
        assert_eq!(before_cleanup.phase, startup_gateway::BackendPhase::Failed);
        cleanup_done.send(()).unwrap();
        let second = retry.await.unwrap().unwrap();
        assert_eq!(second.as_u64(), first.as_u64() + 1);
        let after_cleanup = state.snapshot().await;
        assert_eq!(after_cleanup.generation, second);
        assert_eq!(after_cleanup.phase, startup_gateway::BackendPhase::Starting);
    }

    #[tokio::test]
    async fn failed_cleanup_keeps_the_failed_generation_without_auto_restart() {
        let state =
            startup_gateway::GatewayState::new(startup_gateway::GatewayLimits::test_defaults());
        let first = state.begin_backend_start().await.unwrap();
        state.fail_backend(first, "first failed").await.unwrap();

        let error = begin_gateway_retry_after_cleanup(&state, first, async {
            Err::<(), _>("cleanup failed")
        })
        .await
        .unwrap_err();
        assert!(error.contains("cleanup failed"));
        let snapshot = state.snapshot().await;
        assert_eq!(snapshot.generation, first);
        assert_eq!(snapshot.phase, startup_gateway::BackendPhase::Failed);
    }

    struct CapturingStartupReportWriter {
        reports: mpsc::Sender<serde_json::Value>,
    }

    impl startup_metrics::StartupReportWriter for CapturingStartupReportWriter {
        fn write(&mut self, report: &startup_metrics::StartupReport) -> std::io::Result<()> {
            self.reports
                .send(serde_json::to_value(report).expect("serialize startup report"))
                .map_err(std::io::Error::other)
        }
    }

    struct ProbePlugin {
        setup: Box<dyn FnOnce(&AppState)>,
    }

    struct ProbeBuilder {
        plugin: Option<ProbePlugin>,
        state: Option<AppState>,
        assembly_order: Vec<&'static str>,
    }

    impl ProbeBuilder {
        fn build(mut self) -> AppState {
            assert_eq!(self.assembly_order, ["plugin", "state"]);
            let state = self.state.take().expect("managed AppState");
            let plugin = self.plugin.take().expect("registered activation plugin");
            (plugin.setup)(&state);
            state
        }
    }

    #[test]
    fn app_state_is_available_during_first_plugin_setup() {
        let initial = launch_intent::LaunchIntent {
            id: 1,
            source: launch_intent::LaunchSource::Initial,
            workspace: "workspace".into(),
            files: vec!["workspace/initial.R".into()],
            explicit_workspace: false,
        };
        let setup_next_id = Arc::new(Mutex::new(None));
        let observed_setup_next_id = Arc::clone(&setup_next_id);
        let probe = ProbePlugin {
            setup: Box::new(move |state| {
                *observed_setup_next_id
                    .lock()
                    .expect("setup observation mutex") = state.launch_intent_router.next_id();
            }),
        };

        let app = configure_activation_builder(
            ProbeBuilder {
                plugin: None,
                state: None,
                assembly_order: Vec::new(),
            },
            probe,
            AppState::new(
                Some(initial.clone()),
                smoke::SmokeProtocol::from_environment(&Default::default(), Path::new(".")),
                startup_diagnostics::StartupDiagnostics::with_clock(
                    None,
                    "test",
                    "test",
                    1,
                    Arc::new(TestClock),
                ),
                startup_metrics::StartupMetrics::with_clock(
                    None,
                    "test",
                    "test",
                    1,
                    startup_metrics::StartupMode::LegacyExplicit,
                    Arc::new(TestClock),
                ),
                startup_metrics::StartupMode::LegacyExplicit,
                startup::RuntimePaths::resolve(
                    startup::RuntimePathMode::Development(PathBuf::from("checkout")),
                    PathBuf::from("config"),
                )
                .expect("test runtime paths"),
            ),
            |mut builder, plugin| {
                builder.assembly_order.push("plugin");
                builder.plugin = Some(plugin);
                builder
            },
            |mut builder, state| {
                builder.assembly_order.push("state");
                builder.state = Some(state);
                builder
            },
        )
        .build();

        let _performance_sampler: &performance::PerformanceSampler = &app.performance;

        assert_eq!(
            *setup_next_id.lock().expect("setup observation mutex"),
            Some(2)
        );
        let mut delivered = Vec::new();
        app.launch_intent_router.frontend_ready(|intent| {
            delivered.push(intent.clone());
            Ok::<_, ()>(())
        });
        assert_eq!(delivered, vec![initial]);
    }

    #[test]
    fn explicit_launch_workspace_precedes_smoke_workspace() {
        let launch = launch_intent::LaunchIntent {
            id: 1,
            source: launch_intent::LaunchSource::Initial,
            workspace: PathBuf::from("explicit-workspace"),
            files: Vec::new(),
            explicit_workspace: true,
        };

        assert_eq!(
            select_initial_workspace(
                Some(&launch),
                Some(PathBuf::from("validated-smoke-workspace")),
            ),
            Some(PathBuf::from("explicit-workspace"))
        );
    }

    #[test]
    fn validated_smoke_workspace_fills_empty_launch_context() {
        assert_eq!(
            select_initial_workspace(None, Some(PathBuf::from("validated-smoke-workspace"))),
            Some(PathBuf::from("validated-smoke-workspace"))
        );
        assert_eq!(select_initial_workspace(None, None), None);
    }

    #[test]
    fn secondary_window_url_is_limited_to_the_packaged_theia_page() {
        let trusted = tauri::Url::parse("http://127.0.0.1:3000/secondary-window.html")
            .expect("trusted secondary-window URL");
        assert!(is_trusted_secondary_window_url(&trusted, "127.0.0.1:3000"));

        for untrusted in [
            "https://127.0.0.1:3000/secondary-window.html",
            "http://localhost:3000/secondary-window.html",
            "http://127.0.0.1:3001/secondary-window.html",
            "http://127.0.0.1:3000/secondary-window.html?target=external",
            "http://127.0.0.1:3000/secondary-window.html#external",
            "http://127.0.0.1:3000/other.html",
            "https://example.com/secondary-window.html",
        ] {
            let url = tauri::Url::parse(untrusted).expect("untrusted URL fixture");
            assert!(
                !is_trusted_secondary_window_url(&url, "127.0.0.1:3000"),
                "accepted {url}"
            );
        }
    }

    #[derive(Debug)]
    struct TestClock;

    impl startup_metrics::ElapsedClock for TestClock {
        fn elapsed_ms(&self) -> u64 {
            0
        }
    }

    impl startup_diagnostics::DiagnosticElapsedClock for TestClock {
        fn elapsed_ms(&self) -> u64 {
            0
        }
    }

    #[derive(Debug, Default)]
    struct IncrementingClock {
        next_ms: AtomicU64,
    }

    impl startup_metrics::ElapsedClock for IncrementingClock {
        fn elapsed_ms(&self) -> u64 {
            self.next_ms.fetch_add(1, AtomicOrdering::SeqCst)
        }
    }

    #[test]
    fn rust_startup_phases_follow_real_checkpoint_order_before_native_visibility() {
        let (reports_tx, reports_rx) = mpsc::channel();
        let metrics = startup_metrics::StartupMetrics::with_clock_and_writer(
            "windows",
            "x86_64",
            42,
            startup_metrics::StartupMode::LegacyExplicit,
            Arc::new(IncrementingClock::default()),
            Box::new(CapturingStartupReportWriter {
                reports: reports_tx,
            }),
        );
        initialize_current_startup_metrics(&metrics, startup_metrics::StartupMode::LegacyExplicit)
            .expect("initialize startup metrics");

        for checkpoint in [
            RustStartupCheckpoint::RuntimePathsResolved,
            RustStartupCheckpoint::TauriSetupEntered,
            RustStartupCheckpoint::BackendSpawnRequested,
            RustStartupCheckpoint::WindowBuildStarted,
            RustStartupCheckpoint::WindowBuilt,
            RustStartupCheckpoint::WindowShown,
        ] {
            record_rust_startup_checkpoint(&metrics, checkpoint);
        }
        metrics.record_or_warn(startup_metrics::StartupMilestone::NativeWindowVisible);

        let mut final_report = None;
        for _ in 0..8 {
            final_report = Some(
                reports_rx
                    .recv_timeout(Duration::from_secs(1))
                    .expect("published startup report"),
            );
        }
        let final_report = final_report.expect("final startup report");
        let phases = &final_report["rustPhases"];
        let ordered = [
            phases["runtime_paths_resolved"].as_u64().unwrap(),
            phases["tauri_setup_entered"].as_u64().unwrap(),
            phases["backend_spawn_requested"].as_u64().unwrap(),
            phases["window_build_started"].as_u64().unwrap(),
            phases["window_built"].as_u64().unwrap(),
            phases["window_shown"].as_u64().unwrap(),
        ];
        assert!(ordered.windows(2).all(|pair| pair[0] <= pair[1]));
        assert!(
            phases["window_shown"].as_u64().unwrap()
                <= final_report["milestones"]["native_window_visible"]
                    .as_u64()
                    .unwrap()
        );
    }

    #[test]
    fn current_startup_without_mode_env_waits_for_gateway_bind_outcome() {
        let requested_mode = startup_metrics::StartupMode::from_env_value(None);
        assert_eq!(requested_mode, startup_metrics::StartupMode::RustGateway);
        let (reports_tx, reports_rx) = mpsc::channel();
        let metrics = startup_metrics::StartupMetrics::with_clock_and_writer(
            "windows",
            "x86_64",
            42,
            requested_mode,
            Arc::new(TestClock),
            Box::new(CapturingStartupReportWriter {
                reports: reports_tx,
            }),
        );

        initialize_current_startup_metrics(&metrics, requested_mode)
            .expect("initialize current startup metrics");
        let initialized = reports_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("published startup report");
        assert_eq!(initialized["startupMode"], "rust-gateway");
        assert!(reports_rx.recv_timeout(Duration::from_millis(50)).is_err());
    }

    #[test]
    fn current_startup_keeps_explicit_legacy_mode_valid() {
        let requested_mode = startup_metrics::StartupMode::from_env_value(Some("legacy"));
        let (reports_tx, reports_rx) = mpsc::channel();
        let metrics = startup_metrics::StartupMetrics::with_clock_and_writer(
            "windows",
            "x86_64",
            42,
            requested_mode,
            Arc::new(TestClock),
            Box::new(CapturingStartupReportWriter {
                reports: reports_tx,
            }),
        );

        initialize_current_startup_metrics(&metrics, requested_mode)
            .expect("initialize explicit legacy startup metrics");
        for milestone in [
            startup_metrics::StartupMilestone::BackendSpawned,
            startup_metrics::StartupMilestone::BackendListening,
            startup_metrics::StartupMilestone::NativeWindowVisible,
            startup_metrics::StartupMilestone::FrontendShellAttached,
            startup_metrics::StartupMilestone::TargetFileOpened,
        ] {
            metrics.record(milestone).expect("record current milestone");
        }

        let mut final_report = None;
        for _ in 0..6 {
            final_report = Some(
                reports_rx
                    .recv_timeout(Duration::from_secs(1))
                    .expect("published startup report"),
            );
        }
        let final_report = final_report.expect("final startup report");
        assert_eq!(final_report["startupMode"], "legacy-explicit");
        assert_eq!(final_report["milestones"]["target_file_opened"], 0);
    }

    #[test]
    fn performance_snapshot_forwards_current_root_and_owned_backend_pid_after_unlocking() {
        let mut backend = startup::BackendOwnershipState::default();
        let token = backend.reserve_start();
        assert!(backend.register_spawn(token, 4242));
        let backend_ownership = Mutex::new(backend);
        let observed = Arc::new(Mutex::new(None));
        let observed_by_sampler = Arc::clone(&observed);

        performance_snapshot_for_current_process(&backend_ownership, |root_pid, backend_pid| {
            assert!(backend_ownership.try_lock().is_ok());
            *observed_by_sampler.lock().expect("observation mutex") = Some((root_pid, backend_pid));
            Ok(performance::PerformanceSnapshot {
                sampled_at_ms: 0,
                total: performance::UsageGroup::default(),
                main: performance::UsageGroup::default(),
                backend: performance::UsageGroup::default(),
                plugin_host: performance::UsageGroup::default(),
                codex_agent: performance::UsageGroup::default(),
                codex_app_server: performance::UsageGroup::default(),
                codex_sdk: performance::UsageGroup::default(),
                codex_commands: performance::UsageGroup::default(),
                other: performance::UsageGroup::default(),
            })
        })
        .expect("performance snapshot");

        assert_eq!(
            *observed.lock().expect("observation mutex"),
            Some((std::process::id(), Some(4242)))
        );
    }

    #[test]
    fn poisoned_backend_ownership_mutex_returns_a_clear_error() {
        let backend_ownership = Arc::new(Mutex::new(startup::BackendOwnershipState::default()));
        let backend_for_poisoning = Arc::clone(&backend_ownership);
        let _ = std::thread::spawn(move || {
            let _guard = backend_for_poisoning
                .lock()
                .expect("backend ownership mutex");
            panic!("poison backend ownership mutex");
        })
        .join();

        let error = performance_snapshot_for_current_process(&backend_ownership, |_, _| {
            panic!("sampler must not run when backend ownership is poisoned")
        })
        .expect_err("poisoned backend ownership must fail");

        assert_eq!(error, "backend ownership mutex is poisoned");
    }
}
