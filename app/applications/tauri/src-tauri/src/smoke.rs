/********************************************************************************
 * Copyright (C) 2026 R-IDE contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

use crate::AppState;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::fmt;
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const SPEC_ENV: &str = "RIDE_TAURI_SMOKE_SPEC";
const REPORT_ENV: &str = "RIDE_TAURI_SMOKE_REPORT";
const TOKEN_ENV: &str = "RIDE_TAURI_SMOKE_TOKEN";
pub(crate) const CODEX_SMOKE_NONCE_ENV: &str = "RIDE_CODEX_PACKAGED_SMOKE_NONCE";
pub(crate) const SMOKE_ENV_NAMES: [&str; 3] = [SPEC_ENV, REPORT_ENV, TOKEN_ENV];
const SPEC_SCHEMA: &str = "ride.tauri-packaged-smoke-spec";
const PROGRESS_SCHEMA: &str = "ride.tauri-packaged-smoke-progress";
const REPORT_SCHEMA: &str = "ride.tauri-packaged-smoke";
const PROTOCOL_VERSION: u32 = 2;
const MAX_SPEC_BYTES: u64 = 1024 * 1024;
const MAX_REPORT_BYTES: u64 = 4 * 1024 * 1024;
const MIN_ACTION_TIMEOUT_MS: u64 = 1_000;
const MAX_ACTION_TIMEOUT_MS: u64 = 300_000;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const MAX_BACKEND_DESCENDANT_PIDS: usize = 64;
#[cfg(windows)]
const WINDOWS_REPLACE_RETRY_LIMIT: std::time::Duration = std::time::Duration::from_millis(250);
#[cfg(windows)]
const WINDOWS_REPLACE_RETRY_DELAY: std::time::Duration = std::time::Duration::from_millis(5);

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum SmokeScenario {
    CriticalFile,
    CriticalEmpty,
    FullFile,
    BackendRetry,
    Codex,
}

impl SmokeScenario {
    pub const ALL: [Self; 5] = [
        Self::CriticalFile,
        Self::CriticalEmpty,
        Self::FullFile,
        Self::BackendRetry,
        Self::Codex,
    ];
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum SmokeProfile {
    TauriCritical,
    Full,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum SmokeAction {
    EditorSave,
    TerminalSentinel,
    WorkspaceSearch,
    ScmStatus,
    PackagedPluginCommand,
    SecondaryWindow,
    SecondFileForwarding,
    BackendRetry,
    CodexInactive,
    CodexActivate,
    CodexStream,
    CodexCommandApproval,
    CodexFileApproval,
    CodexInterrupt,
    CodexRecover,
    CodexIdleExit,
}

impl SmokeAction {
    pub const ALL: [Self; 7] = [
        Self::EditorSave,
        Self::TerminalSentinel,
        Self::WorkspaceSearch,
        Self::ScmStatus,
        Self::PackagedPluginCommand,
        Self::SecondaryWindow,
        Self::SecondFileForwarding,
    ];

    pub const CODEX_ALL: [Self; 8] = [
        Self::CodexInactive,
        Self::CodexActivate,
        Self::CodexStream,
        Self::CodexCommandApproval,
        Self::CodexFileApproval,
        Self::CodexInterrupt,
        Self::CodexRecover,
        Self::CodexIdleExit,
    ];

    fn index(self) -> usize {
        match self {
            Self::BackendRetry => Self::ALL.len(),
            action => Self::ALL
                .iter()
                .position(|candidate| *candidate == action)
                .unwrap_or_else(|| {
                    Self::CODEX_ALL
                        .iter()
                        .position(|candidate| *candidate == action)
                        .map(|index| Self::ALL.len() + 1 + index)
                        .expect("all smoke actions have a canonical index")
                }),
        }
    }
}

struct SmokeScenarioRequirements {
    profile: SmokeProfile,
    file_count: usize,
    actions: &'static [SmokeAction],
}

impl SmokeScenario {
    fn requirements(self) -> SmokeScenarioRequirements {
        const CRITICAL_EMPTY_ACTIONS: [SmokeAction; 2] = [
            SmokeAction::TerminalSentinel,
            SmokeAction::PackagedPluginCommand,
        ];
        const BACKEND_RETRY_ACTIONS: [SmokeAction; 1] = [SmokeAction::BackendRetry];
        const CODEX_ACTIONS: [SmokeAction; 8] = SmokeAction::CODEX_ALL;
        match self {
            Self::CriticalFile => SmokeScenarioRequirements {
                profile: SmokeProfile::TauriCritical,
                file_count: 2,
                actions: &SmokeAction::ALL,
            },
            Self::CriticalEmpty => SmokeScenarioRequirements {
                profile: SmokeProfile::TauriCritical,
                file_count: 0,
                actions: &CRITICAL_EMPTY_ACTIONS,
            },
            Self::FullFile => SmokeScenarioRequirements {
                profile: SmokeProfile::Full,
                file_count: 2,
                actions: &SmokeAction::ALL,
            },
            Self::BackendRetry => SmokeScenarioRequirements {
                profile: SmokeProfile::TauriCritical,
                file_count: 0,
                actions: &BACKEND_RETRY_ACTIONS,
            },
            Self::Codex => SmokeScenarioRequirements {
                profile: SmokeProfile::TauriCritical,
                file_count: 0,
                actions: &CODEX_ACTIONS,
            },
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SmokeStepState {
    Started,
    Passed,
    Failed,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SmokeTerminalStatus {
    Passed,
    Failed,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FailurePhase {
    Startup,
    Sidecar,
    Protocol,
    Action,
    Cleanup,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SmokeMode {
    Disabled,
    Rejected,
    Active,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SmokeUpdateStatus {
    Disabled,
    Rejected,
    Recorded,
    Completed,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SmokeDiagnostic {
    pub code: String,
    pub message: String,
}

impl SmokeDiagnostic {
    fn protocol_failed() -> Self {
        Self::catalog("protocol-failed").expect("protocol diagnostic is in the catalog")
    }

    fn report_durability_warning() -> Self {
        Self {
            code: "report-durability-warning".to_string(),
            message: "Smoke report was committed but durability sync failed.".to_string(),
        }
    }

    fn catalog(code: &str) -> Option<Self> {
        diagnostic_message(code).map(|message| Self {
            code: code.to_string(),
            message: message.to_string(),
        })
    }

    fn is_exact_catalog_entry(&self) -> bool {
        diagnostic_message(&self.code) == Some(self.message.as_str())
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SmokePlan {
    pub spec_sha256: String,
    pub scenario: SmokeScenario,
    pub profile: SmokeProfile,
    pub workspace: String,
    pub files: Vec<String>,
    pub actions: Vec<SmokeAction>,
    pub action_timeout_ms: u64,
}

#[derive(Clone, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SmokePlanResponse {
    pub mode: SmokeMode,
    pub plan: Option<SmokePlan>,
    pub session_proof: Option<String>,
    pub diagnostic: Option<SmokeDiagnostic>,
}

impl fmt::Debug for SmokePlanResponse {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SmokePlanResponse")
            .field("mode", &self.mode)
            .field("plan", &self.plan)
            .field("session_proof_delivered", &self.session_proof.is_some())
            .field("diagnostic", &self.diagnostic)
            .finish()
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordStepRequest {
    pub action: SmokeAction,
    pub state: SmokeStepState,
    pub duration_ms: u64,
    pub diagnostic: Option<SmokeDiagnostic>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompleteRequest {
    pub status: SmokeTerminalStatus,
    pub failure_phase: Option<FailurePhase>,
    pub duration_ms: u64,
    pub diagnostic: Option<SmokeDiagnostic>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SmokeUpdateResponse {
    pub status: SmokeUpdateStatus,
    pub diagnostic: Option<SmokeDiagnostic>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SmokeNativeObservations {
    pub startup_mode: String,
    pub document_lifecycle_count: u64,
    pub gateway_authority: String,
    pub backend_authority: String,
    pub backend_generation_before: u64,
    pub backend_generation_after: u64,
    pub backend_root_pid_before: u64,
    pub backend_root_pid_after: u64,
    pub backend_ready_pid_after: u64,
    pub backend_descendant_pids_before: Vec<u64>,
    pub backend_spawn_count_before: u64,
    pub backend_spawn_count_after: u64,
    pub old_backend_tree_process_count_after_cleanup: u64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct SmokeError {
    pub code: &'static str,
    pub message: &'static str,
}

impl SmokeError {
    fn rejected() -> Self {
        Self {
            code: "smoke-request-rejected",
            message: "Smoke protocol request was rejected.",
        }
    }
}

impl fmt::Display for SmokeError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.message)
    }
}

impl std::error::Error for SmokeError {}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SmokeSpec {
    schema: String,
    version: u32,
    scenario: SmokeScenario,
    profile: SmokeProfile,
    workspace: String,
    files: Vec<String>,
    actions: Vec<SmokeAction>,
    token_sha256: String,
    action_timeout_ms: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SmokeCommandEnvelope<T> {
    session_proof: String,
    request: T,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SmokeTransition {
    action: SmokeAction,
    state: SmokeStepState,
    duration_ms: u64,
    diagnostic: Option<SmokeDiagnostic>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SmokeReport {
    schema: &'static str,
    version: u32,
    spec_sha256: String,
    scenario: SmokeScenario,
    profile: SmokeProfile,
    status: SmokeTerminalStatus,
    failure_phase: Option<FailurePhase>,
    duration_ms: u64,
    diagnostic: Option<SmokeDiagnostic>,
    steps: Vec<SmokeTransition>,
    #[serde(flatten)]
    native: SmokeNativeObservations,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SmokeProgress {
    schema: &'static str,
    version: u32,
    spec_sha256: String,
    scenario: SmokeScenario,
    profile: SmokeProfile,
    duration_ms: u64,
    steps: Vec<SmokeTransition>,
}

struct ActiveProtocol {
    plan: SmokePlan,
    workspace_root: PathBuf,
    report_target: ReportTarget,
    replacer: Arc<dyn ReportReplacer>,
    session_proof: String,
    proof_delivered: bool,
    transitions: Vec<SmokeTransition>,
    last_record_request: Option<RecordStepRequest>,
    last_record_response: Option<SmokeUpdateResponse>,
    next_action: usize,
    pending_action: Option<SmokeAction>,
    action_failure: Option<SmokeDiagnostic>,
    terminal: bool,
    completion: Option<(CompleteRequest, SmokeUpdateResponse)>,
    native_observations: Option<SmokeNativeObservations>,
    backend_retry_generation_before: Option<u64>,
    backend_retry_generation_after: Option<u64>,
}

#[derive(Clone, Debug)]
struct BackendRetryProcessObservation {
    crash: crate::sidecar::BackendRootCrashEvidence,
    spawn_count_before: u64,
}

enum ProtocolState {
    Disabled,
    Rejected,
    Active(Box<ActiveProtocol>),
}

pub struct SmokeProtocol {
    state: Mutex<ProtocolState>,
    backend_retry_process: Mutex<Option<BackendRetryProcessObservation>>,
    document_lifecycle_count: AtomicU64,
    completion_gate: tokio::sync::Mutex<()>,
}

impl fmt::Debug for SmokeProtocol {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mode = self
            .state
            .lock()
            .map_or(SmokeMode::Rejected, |state| match &*state {
                ProtocolState::Disabled => SmokeMode::Disabled,
                ProtocolState::Rejected => SmokeMode::Rejected,
                ProtocolState::Active(_) => SmokeMode::Active,
            });
        formatter
            .debug_struct("SmokeProtocol")
            .field("mode", &mode)
            .finish_non_exhaustive()
    }
}

impl SmokeProtocol {
    pub fn from_process_environment() -> Self {
        Self::from_process_sources(|name| std::env::var_os(name), std::env::current_dir)
    }

    fn from_process_sources(
        mut environment_value: impl FnMut(&str) -> Option<OsString>,
        current_dir: impl FnOnce() -> io::Result<PathBuf>,
    ) -> Self {
        let values = SMOKE_ENV_NAMES.map(&mut environment_value);
        if values.iter().all(Option::is_none) {
            return Self::disabled();
        }
        let environment = SMOKE_ENV_NAMES
            .into_iter()
            .zip(values)
            .filter_map(|(name, value)| value.map(|value| (OsString::from(name), value)))
            .collect::<BTreeMap<_, _>>();
        match current_dir() {
            Ok(cwd) => Self::from_environment(&environment, &cwd),
            Err(_) => Self::rejected(),
        }
    }

    pub fn from_environment(environment: &BTreeMap<OsString, OsString>, cwd: &Path) -> Self {
        Self::from_environment_internal(environment, cwd, Arc::new(SystemReplacer))
    }

    #[cfg(test)]
    fn from_environment_with_replacer(
        environment: &BTreeMap<OsString, OsString>,
        cwd: &Path,
        replacer: Arc<dyn ReportReplacer>,
    ) -> Self {
        Self::from_environment_internal(environment, cwd, replacer)
    }

    fn from_environment_internal(
        environment: &BTreeMap<OsString, OsString>,
        cwd: &Path,
        replacer: Arc<dyn ReportReplacer>,
    ) -> Self {
        let values =
            [SPEC_ENV, REPORT_ENV, TOKEN_ENV].map(|name| environment.get(OsStr::new(name)));
        let present = values.iter().filter(|value| value.is_some()).count();
        if present == 0 {
            return Self::disabled();
        }
        if present != values.len() {
            return Self::rejected();
        }

        match build_active_protocol(
            values[0].expect("complete smoke environment"),
            values[1].expect("complete smoke environment"),
            values[2].expect("complete smoke environment"),
            cwd,
            replacer,
        ) {
            Ok(active) => Self {
                state: Mutex::new(ProtocolState::Active(Box::new(active))),
                backend_retry_process: Mutex::new(None),
                document_lifecycle_count: AtomicU64::new(0),
                completion_gate: tokio::sync::Mutex::new(()),
            },
            Err(()) => Self::rejected(),
        }
    }

    fn rejected() -> Self {
        Self {
            state: Mutex::new(ProtocolState::Rejected),
            backend_retry_process: Mutex::new(None),
            document_lifecycle_count: AtomicU64::new(0),
            completion_gate: tokio::sync::Mutex::new(()),
        }
    }

    fn disabled() -> Self {
        Self {
            state: Mutex::new(ProtocolState::Disabled),
            backend_retry_process: Mutex::new(None),
            document_lifecycle_count: AtomicU64::new(0),
            completion_gate: tokio::sync::Mutex::new(()),
        }
    }

    pub(crate) fn active_workspace_root(&self) -> Option<PathBuf> {
        let state = self.state.lock().ok()?;
        match &*state {
            ProtocolState::Active(active) => Some(active.workspace_root.clone()),
            ProtocolState::Disabled | ProtocolState::Rejected => None,
        }
    }

    pub(crate) fn codex_smoke_nonce(&self) -> Option<String> {
        let state = self.state.lock().ok()?;
        match &*state {
            ProtocolState::Active(active)
                if active.plan.scenario == SmokeScenario::Codex && !active.terminal =>
            {
                Some(active.session_proof.clone())
            }
            ProtocolState::Disabled | ProtocolState::Rejected | ProtocolState::Active(_) => None,
        }
    }

    pub fn record_document_lifecycle(&self, window_label: &str) {
        if window_label == "main" {
            crate::increment_saturating_counter(
                &self.document_lifecycle_count,
                MAX_SAFE_INTEGER,
                Ordering::AcqRel,
                Ordering::Acquire,
            );
        }
    }

    fn document_lifecycle_count(&self) -> u64 {
        self.document_lifecycle_count.load(Ordering::Acquire)
    }

    fn has_backend_retry_process_observation(&self) -> Result<bool, SmokeError> {
        self.backend_retry_process
            .lock()
            .map(|observation| observation.is_some())
            .map_err(|_| SmokeError::rejected())
    }

    fn record_backend_retry_process_observation(
        &self,
        crash: crate::sidecar::BackendRootCrashEvidence,
        spawn_count_before: u64,
    ) -> Result<(), SmokeError> {
        let mut observation = self
            .backend_retry_process
            .lock()
            .map_err(|_| SmokeError::rejected())?;
        if observation.is_some() {
            return Err(SmokeError::rejected());
        }
        *observation = Some(BackendRetryProcessObservation {
            crash,
            spawn_count_before,
        });
        Ok(())
    }

    fn backend_retry_process_observation(
        &self,
    ) -> Result<Option<BackendRetryProcessObservation>, SmokeError> {
        self.backend_retry_process
            .lock()
            .map(|observation| observation.clone())
            .map_err(|_| SmokeError::rejected())
    }

    pub fn plan(&self) -> SmokePlanResponse {
        match self.state.lock() {
            Ok(mut state) => match &mut *state {
                ProtocolState::Disabled => SmokePlanResponse {
                    mode: SmokeMode::Disabled,
                    plan: None,
                    session_proof: None,
                    diagnostic: None,
                },
                ProtocolState::Rejected => SmokePlanResponse {
                    mode: SmokeMode::Rejected,
                    plan: None,
                    session_proof: None,
                    diagnostic: Some(SmokeDiagnostic::protocol_failed()),
                },
                ProtocolState::Active(active) => {
                    let session_proof = (!active.proof_delivered).then(|| {
                        active.proof_delivered = true;
                        active.session_proof.clone()
                    });
                    SmokePlanResponse {
                        mode: SmokeMode::Active,
                        plan: Some(active.plan.clone()),
                        session_proof,
                        diagnostic: None,
                    }
                }
            },
            Err(_) => SmokePlanResponse {
                mode: SmokeMode::Rejected,
                plan: None,
                session_proof: None,
                diagnostic: Some(SmokeDiagnostic::protocol_failed()),
            },
        }
    }

    pub fn record_step_command(
        &self,
        value: serde_json::Value,
    ) -> Result<SmokeUpdateResponse, SmokeError> {
        if let Some(response) = self.non_active_update()? {
            return Ok(response);
        }
        let envelope = serde_json::from_value::<SmokeCommandEnvelope<RecordStepRequest>>(value)
            .map_err(|_| SmokeError::rejected())?;
        self.record_step(&envelope.session_proof, envelope.request)
    }

    pub fn complete_command(
        &self,
        value: serde_json::Value,
    ) -> Result<SmokeUpdateResponse, SmokeError> {
        if let Some(response) = self.non_active_update()? {
            return Ok(response);
        }
        let envelope = serde_json::from_value::<SmokeCommandEnvelope<CompleteRequest>>(value)
            .map_err(|_| SmokeError::rejected())?;
        self.complete(&envelope.session_proof, envelope.request)
    }

    pub fn record_step(
        &self,
        session_proof: &str,
        request: RecordStepRequest,
    ) -> Result<SmokeUpdateResponse, SmokeError> {
        self.record_step_with_backend_generation(session_proof, request, None)
    }

    pub fn record_backend_retry_step(
        &self,
        session_proof: &str,
        request: RecordStepRequest,
        observed_generation: u64,
    ) -> Result<SmokeUpdateResponse, SmokeError> {
        self.record_step_with_backend_generation(session_proof, request, Some(observed_generation))
    }

    fn record_step_with_backend_generation(
        &self,
        session_proof: &str,
        request: RecordStepRequest,
        observed_generation: Option<u64>,
    ) -> Result<SmokeUpdateResponse, SmokeError> {
        let mut state = self.state.lock().map_err(|_| SmokeError::rejected())?;
        let active = match &mut *state {
            ProtocolState::Disabled => return Ok(disabled_update()),
            ProtocolState::Rejected => return Ok(rejected_update()),
            ProtocolState::Active(active) => active,
        };
        if !constant_time_proof_matches(&active.session_proof, session_proof) {
            return Err(SmokeError::rejected());
        }
        record_step_active(active, request, observed_generation)
    }

    #[doc(hidden)]
    /// Direct protocol-test compatibility path. The Tauri production command collects native
    /// observations independently and never calls this method.
    pub fn complete(
        &self,
        session_proof: &str,
        request: CompleteRequest,
    ) -> Result<SmokeUpdateResponse, SmokeError> {
        let observations = self.test_harness_observations(session_proof)?;
        self.complete_with_observations(session_proof, request, observations)
    }

    pub fn complete_with_observations(
        &self,
        session_proof: &str,
        request: CompleteRequest,
        observations: SmokeNativeObservations,
    ) -> Result<SmokeUpdateResponse, SmokeError> {
        let mut state = self.state.lock().map_err(|_| SmokeError::rejected())?;
        let active = match &mut *state {
            ProtocolState::Disabled => return Ok(disabled_update()),
            ProtocolState::Rejected => return Ok(rejected_update()),
            ProtocolState::Active(active) => active,
        };
        if !constant_time_proof_matches(&active.session_proof, session_proof) {
            return Err(SmokeError::rejected());
        }
        if active.completion.is_none() {
            validate_new_completion(active, &request)?;
        }
        validate_native_observations(active.plan.scenario, request.status, &observations)?;
        match active.native_observations.as_ref() {
            Some(recorded) if recorded != &observations => return Err(SmokeError::rejected()),
            Some(_) => {}
            None => {}
        }
        complete_active(active, request, observations)
    }

    // Direct protocol tests use stable observations. Backend-retry cannot pass through this helper
    // because it never fabricates a generation change.
    fn test_harness_observations(
        &self,
        session_proof: &str,
    ) -> Result<SmokeNativeObservations, SmokeError> {
        let state = self.state.lock().map_err(|_| SmokeError::rejected())?;
        let ProtocolState::Active(active) = &*state else {
            return Ok(test_harness_native_observations());
        };
        if !constant_time_proof_matches(&active.session_proof, session_proof) {
            return Err(SmokeError::rejected());
        }
        if let Some(observations) = active.native_observations.as_ref() {
            return Ok(observations.clone());
        }
        Ok(test_harness_native_observations())
    }

    fn prepare_complete_command(
        &self,
        value: serde_json::Value,
    ) -> Result<PreparedCompletion, SmokeError> {
        let envelope = serde_json::from_value::<SmokeCommandEnvelope<CompleteRequest>>(value)
            .map_err(|_| SmokeError::rejected())?;
        let state = self.state.lock().map_err(|_| SmokeError::rejected())?;
        let active = match &*state {
            ProtocolState::Active(active) => active,
            ProtocolState::Disabled | ProtocolState::Rejected => return Err(SmokeError::rejected()),
        };
        if !constant_time_proof_matches(&active.session_proof, &envelope.session_proof) {
            return Err(SmokeError::rejected());
        }
        if let Some((completed_request, _)) = active.completion.as_ref() {
            if completed_request != &envelope.request {
                return Err(SmokeError::rejected());
            }
        } else {
            validate_new_completion(active, &envelope.request)?;
        }
        Ok(PreparedCompletion {
            session_proof: envelope.session_proof,
            request: envelope.request,
            scenario: active.plan.scenario,
            observations: active.native_observations.clone(),
            backend_retry_generation_before: active.backend_retry_generation_before,
            backend_retry_generation_after: active.backend_retry_generation_after,
        })
    }

    fn prepare_record_step_command(
        &self,
        value: serde_json::Value,
    ) -> Result<PreparedStep, SmokeError> {
        let envelope = serde_json::from_value::<SmokeCommandEnvelope<RecordStepRequest>>(value)
            .map_err(|_| SmokeError::rejected())?;
        let state = self.state.lock().map_err(|_| SmokeError::rejected())?;
        let ProtocolState::Active(active) = &*state else {
            return Err(SmokeError::rejected());
        };
        if !constant_time_proof_matches(&active.session_proof, &envelope.session_proof) {
            return Err(SmokeError::rejected());
        }
        let is_replay = active.last_record_request.as_ref() == Some(&envelope.request);
        let recorded_generation =
            if is_replay && envelope.request.action == SmokeAction::BackendRetry {
                match envelope.request.state {
                    SmokeStepState::Started => active.backend_retry_generation_before,
                    SmokeStepState::Passed | SmokeStepState::Failed => {
                        active.backend_retry_generation_after
                    }
                }
            } else {
                None
            };
        Ok(PreparedStep {
            session_proof: envelope.session_proof,
            request: envelope.request,
            is_replay,
            recorded_generation,
        })
    }

    fn non_active_update(&self) -> Result<Option<SmokeUpdateResponse>, SmokeError> {
        let state = self.state.lock().map_err(|_| SmokeError::rejected())?;
        Ok(match &*state {
            ProtocolState::Disabled => Some(disabled_update()),
            ProtocolState::Rejected => Some(rejected_update()),
            ProtocolState::Active(_) => None,
        })
    }
}

fn record_step_active(
    active: &mut ActiveProtocol,
    request: RecordStepRequest,
    observed_generation: Option<u64>,
) -> Result<SmokeUpdateResponse, SmokeError> {
    if active.terminal {
        return Err(SmokeError::rejected());
    }
    if active.last_record_request.as_ref() == Some(&request) {
        let recorded_generation = match request.state {
            SmokeStepState::Started => active.backend_retry_generation_before,
            SmokeStepState::Passed | SmokeStepState::Failed => {
                active.backend_retry_generation_after
            }
        };
        if (request.action == SmokeAction::BackendRetry
            && recorded_generation != observed_generation)
            || (request.action != SmokeAction::BackendRetry && observed_generation.is_some())
        {
            return Err(SmokeError::rejected());
        }
        return active
            .last_record_response
            .clone()
            .ok_or_else(SmokeError::rejected);
    }
    if active.action_failure.is_some() {
        return Err(SmokeError::rejected());
    }
    let last_duration = active
        .transitions
        .last()
        .map_or(0, |transition| transition.duration_ms);
    if request.duration_ms > MAX_SAFE_INTEGER || request.duration_ms < last_duration {
        return Err(SmokeError::rejected());
    }

    let mut next_action = active.next_action;
    let mut pending_action = active.pending_action;
    let mut action_failure = active.action_failure.clone();
    let mut backend_retry_generation_before = active.backend_retry_generation_before;
    let mut backend_retry_generation_after = active.backend_retry_generation_after;
    match request.state {
        SmokeStepState::Started => {
            if request.diagnostic.is_some()
                || pending_action.is_some()
                || active.plan.actions.get(active.next_action) != Some(&request.action)
            {
                return Err(SmokeError::rejected());
            }
            if request.action == SmokeAction::BackendRetry {
                let generation = validate_observed_generation(observed_generation)?;
                if active.plan.scenario != SmokeScenario::BackendRetry
                    || backend_retry_generation_before.is_some()
                    || backend_retry_generation_after.is_some()
                {
                    return Err(SmokeError::rejected());
                }
                backend_retry_generation_before = Some(generation);
            } else if observed_generation.is_some() {
                return Err(SmokeError::rejected());
            }
            pending_action = Some(request.action);
        }
        SmokeStepState::Passed => {
            if request.diagnostic.is_some() || pending_action != Some(request.action) {
                return Err(SmokeError::rejected());
            }
            if request.action == SmokeAction::BackendRetry {
                let generation = validate_observed_generation(observed_generation)?;
                let expected =
                    backend_retry_generation_before.and_then(|before| before.checked_add(1));
                if backend_retry_generation_after.is_some() || expected != Some(generation) {
                    return Err(SmokeError::rejected());
                }
                backend_retry_generation_after = Some(generation);
            } else if observed_generation.is_some() {
                return Err(SmokeError::rejected());
            }
            pending_action = None;
            next_action += 1;
        }
        SmokeStepState::Failed => {
            let Some(diagnostic) = request.diagnostic.as_ref() else {
                return Err(SmokeError::rejected());
            };
            if pending_action != Some(request.action)
                || !diagnostic.is_exact_catalog_entry()
                || !matches!(diagnostic.code.as_str(), "action-failed" | "action-timeout")
            {
                return Err(SmokeError::rejected());
            }
            if request.action == SmokeAction::BackendRetry {
                let generation = validate_observed_generation(observed_generation)?;
                if backend_retry_generation_before.is_none()
                    || backend_retry_generation_after.is_some()
                {
                    return Err(SmokeError::rejected());
                }
                backend_retry_generation_after = Some(generation);
            } else if observed_generation.is_some() {
                return Err(SmokeError::rejected());
            }
            pending_action = None;
            action_failure = Some(diagnostic.clone());
        }
    }

    let mut transitions = active.transitions.clone();
    transitions.push(SmokeTransition {
        action: request.action,
        state: request.state,
        duration_ms: request.duration_ms,
        diagnostic: request.diagnostic.clone(),
    });
    let progress = SmokeProgress {
        schema: PROGRESS_SCHEMA,
        version: PROTOCOL_VERSION,
        spec_sha256: active.plan.spec_sha256.clone(),
        scenario: active.plan.scenario,
        profile: active.plan.profile,
        duration_ms: request.duration_ms,
        steps: transitions.clone(),
    };
    let publish =
        write_report_atomically(&active.report_target, &progress, active.replacer.as_ref())
            .map_err(|_| SmokeError::rejected())?;
    let response = SmokeUpdateResponse {
        status: SmokeUpdateStatus::Recorded,
        diagnostic: match publish {
            PublishOutcome::Durable => None,
            PublishOutcome::CommittedWithDurabilityWarning => {
                Some(SmokeDiagnostic::report_durability_warning())
            }
        },
    };

    active.next_action = next_action;
    active.pending_action = pending_action;
    active.action_failure = action_failure;
    active.backend_retry_generation_before = backend_retry_generation_before;
    active.backend_retry_generation_after = backend_retry_generation_after;
    active.transitions = transitions;
    active.last_record_request = Some(request);
    active.last_record_response = Some(response.clone());
    Ok(response)
}

fn validate_observed_generation(generation: Option<u64>) -> Result<u64, SmokeError> {
    generation
        .filter(|generation| *generation > 0 && *generation <= MAX_SAFE_INTEGER)
        .ok_or_else(SmokeError::rejected)
}

fn complete_active(
    active: &mut ActiveProtocol,
    request: CompleteRequest,
    observations: SmokeNativeObservations,
) -> Result<SmokeUpdateResponse, SmokeError> {
    if let Some((completed_request, response)) = active.completion.as_ref() {
        return if completed_request == &request {
            Ok(response.clone())
        } else {
            Err(SmokeError::rejected())
        };
    }
    validate_new_completion(active, &request)?;
    let report = SmokeReport {
        schema: REPORT_SCHEMA,
        version: PROTOCOL_VERSION,
        spec_sha256: active.plan.spec_sha256.clone(),
        scenario: active.plan.scenario,
        profile: active.plan.profile,
        status: request.status,
        failure_phase: request.failure_phase,
        duration_ms: request.duration_ms,
        diagnostic: request.diagnostic.clone(),
        steps: active.transitions.clone(),
        native: observations.clone(),
    };
    let publish = write_report_atomically(&active.report_target, &report, active.replacer.as_ref())
        .map_err(|_| SmokeError::rejected())?;
    let response = SmokeUpdateResponse {
        status: SmokeUpdateStatus::Completed,
        diagnostic: match publish {
            PublishOutcome::Durable => None,
            PublishOutcome::CommittedWithDurabilityWarning => {
                Some(SmokeDiagnostic::report_durability_warning())
            }
        },
    };
    active.terminal = true;
    active.native_observations = Some(observations);
    active.completion = Some((request, response.clone()));
    Ok(response)
}

fn constant_time_proof_matches(expected: &str, actual: &str) -> bool {
    let expected = expected.as_bytes();
    let actual = actual.as_bytes();
    let mut difference = expected.len() ^ actual.len();
    for (index, expected_byte) in expected.iter().enumerate() {
        difference |= usize::from(*expected_byte ^ actual.get(index).copied().unwrap_or(0));
    }
    difference == 0
}

fn test_harness_native_observations() -> SmokeNativeObservations {
    SmokeNativeObservations {
        startup_mode: "rust-gateway".to_string(),
        document_lifecycle_count: 1,
        gateway_authority: "127.0.0.1:49152".to_string(),
        backend_authority: "127.0.0.1:3000".to_string(),
        backend_generation_before: 1,
        backend_generation_after: 1,
        backend_root_pid_before: 4_100,
        backend_root_pid_after: 4_100,
        backend_ready_pid_after: 4_100,
        backend_descendant_pids_before: Vec::new(),
        backend_spawn_count_before: 1,
        backend_spawn_count_after: 1,
        old_backend_tree_process_count_after_cleanup: 0,
    }
}

fn validate_native_observations(
    scenario: SmokeScenario,
    status: SmokeTerminalStatus,
    observations: &SmokeNativeObservations,
) -> Result<(), SmokeError> {
    let gateway = parse_loopback_authority(&observations.gateway_authority)?;
    let backend = parse_loopback_authority(&observations.backend_authority)?;
    if observations.startup_mode != "rust-gateway"
        || observations.document_lifecycle_count != 1
        || observations.backend_authority != "127.0.0.1:3000"
        || gateway == backend
        || observations.backend_generation_before == 0
        || observations.backend_generation_before > MAX_SAFE_INTEGER
        || observations.backend_generation_after == 0
        || observations.backend_generation_after > MAX_SAFE_INTEGER
        || !is_safe_positive_integer(observations.backend_root_pid_before)
        || !is_safe_positive_integer(observations.backend_root_pid_after)
        || !is_safe_positive_integer(observations.backend_ready_pid_after)
        || !is_safe_positive_integer(observations.backend_spawn_count_before)
        || !is_safe_positive_integer(observations.backend_spawn_count_after)
        || observations.old_backend_tree_process_count_after_cleanup > MAX_SAFE_INTEGER
        || observations.backend_descendant_pids_before.len() > MAX_BACKEND_DESCENDANT_PIDS
    {
        return Err(SmokeError::rejected());
    }
    let mut descendants = HashSet::with_capacity(observations.backend_descendant_pids_before.len());
    for pid in &observations.backend_descendant_pids_before {
        if !is_safe_positive_integer(*pid)
            || *pid == observations.backend_root_pid_before
            || !descendants.insert(*pid)
        {
            return Err(SmokeError::rejected());
        }
    }
    if status == SmokeTerminalStatus::Passed {
        let expected_after = if scenario == SmokeScenario::BackendRetry {
            observations.backend_generation_before.checked_add(1)
        } else {
            Some(observations.backend_generation_before)
        };
        if expected_after != Some(observations.backend_generation_after)
            || observations.backend_ready_pid_after != observations.backend_root_pid_after
            || observations.old_backend_tree_process_count_after_cleanup != 0
        {
            return Err(SmokeError::rejected());
        }
        if scenario == SmokeScenario::BackendRetry {
            if observations.backend_root_pid_before == observations.backend_root_pid_after
                || observations.backend_descendant_pids_before.is_empty()
                || observations.backend_spawn_count_before.checked_add(1)
                    != Some(observations.backend_spawn_count_after)
            {
                return Err(SmokeError::rejected());
            }
        } else if observations.backend_root_pid_before != observations.backend_root_pid_after
            || observations.backend_spawn_count_before != observations.backend_spawn_count_after
        {
            return Err(SmokeError::rejected());
        }
    }
    Ok(())
}

fn is_safe_positive_integer(value: u64) -> bool {
    value > 0 && value <= MAX_SAFE_INTEGER
}

fn parse_loopback_authority(value: &str) -> Result<std::net::SocketAddr, SmokeError> {
    if value.len() > 21 {
        return Err(SmokeError::rejected());
    }
    let authority = value
        .parse::<std::net::SocketAddr>()
        .map_err(|_| SmokeError::rejected())?;
    if authority.ip() != std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST)
        || authority.port() == 0
        || authority.to_string() != value
    {
        return Err(SmokeError::rejected());
    }
    Ok(authority)
}

fn validate_new_completion(
    active: &ActiveProtocol,
    request: &CompleteRequest,
) -> Result<(), SmokeError> {
    if active.terminal || active.pending_action.is_some() {
        return Err(SmokeError::rejected());
    }
    let last_duration = active
        .transitions
        .last()
        .map_or(0, |transition| transition.duration_ms);
    if request.duration_ms > MAX_SAFE_INTEGER || request.duration_ms < last_duration {
        return Err(SmokeError::rejected());
    }
    validate_completion(active, request)
}

fn validate_completion(
    active: &ActiveProtocol,
    request: &CompleteRequest,
) -> Result<(), SmokeError> {
    match request.status {
        SmokeTerminalStatus::Passed => {
            if request.failure_phase.is_some()
                || request.diagnostic.is_some()
                || active.action_failure.is_some()
                || active.next_action != active.plan.actions.len()
            {
                return Err(SmokeError::rejected());
            }
        }
        SmokeTerminalStatus::Failed => {
            let diagnostic = request
                .diagnostic
                .as_ref()
                .filter(|diagnostic| diagnostic.is_exact_catalog_entry())
                .ok_or_else(SmokeError::rejected)?;
            match request.failure_phase {
                Some(FailurePhase::Action) => {
                    if active.action_failure.as_ref() != Some(diagnostic)
                        || !matches!(diagnostic.code.as_str(), "action-failed" | "action-timeout")
                    {
                        return Err(SmokeError::rejected());
                    }
                }
                Some(FailurePhase::Cleanup) => {
                    if active.action_failure.is_some()
                        || active.next_action != active.plan.actions.len()
                        || diagnostic.code != "cleanup-failed"
                    {
                        return Err(SmokeError::rejected());
                    }
                }
                Some(FailurePhase::Startup) => {
                    validate_pre_action_failure(active, diagnostic, "startup-failed")?;
                }
                Some(FailurePhase::Sidecar) => {
                    validate_pre_action_failure(active, diagnostic, "sidecar-failed")?;
                }
                Some(FailurePhase::Protocol) => {
                    validate_pre_action_failure(active, diagnostic, "protocol-failed")?;
                }
                None => return Err(SmokeError::rejected()),
            }
        }
    }
    Ok(())
}

fn validate_pre_action_failure(
    active: &ActiveProtocol,
    diagnostic: &SmokeDiagnostic,
    expected_code: &str,
) -> Result<(), SmokeError> {
    if !active.transitions.is_empty() || diagnostic.code != expected_code {
        return Err(SmokeError::rejected());
    }
    Ok(())
}

fn disabled_update() -> SmokeUpdateResponse {
    SmokeUpdateResponse {
        status: SmokeUpdateStatus::Disabled,
        diagnostic: None,
    }
}

fn rejected_update() -> SmokeUpdateResponse {
    SmokeUpdateResponse {
        status: SmokeUpdateStatus::Rejected,
        diagnostic: Some(SmokeDiagnostic::protocol_failed()),
    }
}

#[tauri::command]
pub fn ride_smoke_plan(state: tauri::State<'_, AppState>) -> SmokePlanResponse {
    state.smoke.plan()
}

#[tauri::command]
pub async fn ride_smoke_record_step(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    request: serde_json::Value,
) -> Result<SmokeUpdateResponse, SmokeError> {
    if let Some(response) = state.smoke.non_active_update()? {
        return Ok(response);
    }
    let _command = state.smoke.completion_gate.lock().await;
    let prepared = state.smoke.prepare_record_step_command(request)?;
    if prepared.request.action == SmokeAction::BackendRetry {
        let step_state = prepared.request.state;
        let generation = match prepared.recorded_generation {
            Some(generation) => generation,
            None => {
                let require_ready = step_state != SmokeStepState::Failed;
                observe_backend_generation(&state, require_ready).await?
            }
        };
        let response = state.smoke.record_backend_retry_step(
            &prepared.session_proof,
            prepared.request,
            generation,
        )?;
        let process_observation_missing = !state.smoke.has_backend_retry_process_observation()?;
        if step_state == SmokeStepState::Started
            && prepared.is_replay
            && process_observation_missing
        {
            log::warn!(
                "Replaying committed backend-retry start because native root-crash evidence is missing"
            );
        }
        if step_state == SmokeStepState::Started && process_observation_missing {
            let spawn_count_before = state.backend_spawn_count.load(Ordering::Acquire);
            let evidence = tokio::task::spawn_blocking(move || {
                crate::sidecar::kill_owned_backend_root_for_smoke(&app)
            })
            .await
            .map_err(|_| SmokeError::rejected())?
            .map_err(|_| SmokeError::rejected())?;
            state
                .smoke
                .record_backend_retry_process_observation(evidence, spawn_count_before)?;
        }
        Ok(response)
    } else {
        state
            .smoke
            .record_step(&prepared.session_proof, prepared.request)
    }
}

#[tauri::command]
pub async fn ride_smoke_complete(
    state: tauri::State<'_, AppState>,
    request: serde_json::Value,
) -> Result<SmokeUpdateResponse, SmokeError> {
    if let Some(response) = state.smoke.non_active_update()? {
        return Ok(response);
    }
    let _command = state.smoke.completion_gate.lock().await;
    let prepared = state.smoke.prepare_complete_command(request)?;
    let observations = match prepared.observations {
        Some(observations) => observations,
        None => {
            collect_native_observations(
                &state,
                prepared.scenario,
                prepared.request.status,
                prepared.backend_retry_generation_before,
                prepared.backend_retry_generation_after,
            )
            .await?
        }
    };
    state
        .smoke
        .complete_with_observations(&prepared.session_proof, prepared.request, observations)
}

struct PreparedCompletion {
    session_proof: String,
    request: CompleteRequest,
    scenario: SmokeScenario,
    observations: Option<SmokeNativeObservations>,
    backend_retry_generation_before: Option<u64>,
    backend_retry_generation_after: Option<u64>,
}

struct BackendProcessObservationValues {
    root_pid_before: u64,
    root_pid_after: u64,
    ready_pid_after: u64,
    descendant_pids_before: Vec<u64>,
    spawn_count_before: u64,
    spawn_count_after: u64,
    old_tree_process_count_after_cleanup: u64,
}

struct PreparedStep {
    session_proof: String,
    request: RecordStepRequest,
    is_replay: bool,
    recorded_generation: Option<u64>,
}

async fn observe_backend_generation(
    state: &AppState,
    require_ready: bool,
) -> Result<u64, SmokeError> {
    let gateway_state = {
        let gateway = state.gateway.lock().map_err(|_| SmokeError::rejected())?;
        gateway.as_ref().ok_or_else(SmokeError::rejected)?.state()
    };
    let snapshot = gateway_state.snapshot().await;
    if require_ready && snapshot.phase != crate::startup_gateway::BackendPhase::Ready {
        return Err(SmokeError::rejected());
    }
    validate_observed_generation(Some(snapshot.generation.as_u64()))
}

async fn collect_native_observations(
    state: &AppState,
    scenario: SmokeScenario,
    status: SmokeTerminalStatus,
    backend_retry_generation_before: Option<u64>,
    backend_retry_generation_after: Option<u64>,
) -> Result<SmokeNativeObservations, SmokeError> {
    let startup_mode = *state
        .startup_mode
        .lock()
        .map_err(|_| SmokeError::rejected())?;
    let (gateway_authority, gateway_state) = {
        let gateway = state.gateway.lock().map_err(|_| SmokeError::rejected())?;
        let gateway = gateway.as_ref().ok_or_else(SmokeError::rejected)?;
        (gateway.public_authority(), gateway.state())
    };
    let snapshot = gateway_state.snapshot().await;
    if status == SmokeTerminalStatus::Passed
        && snapshot.phase != crate::startup_gateway::BackendPhase::Ready
    {
        return Err(SmokeError::rejected());
    }
    let published_backend_port = *state
        .backend_port
        .lock()
        .map_err(|_| SmokeError::rejected())?;
    let backend_port = select_report_backend_port(status, published_backend_port)?;
    let (before_generation, after_generation) = select_observed_backend_generations(
        scenario,
        snapshot.generation.as_u64(),
        backend_retry_generation_before,
        backend_retry_generation_after,
    )?;
    let process = collect_backend_process_observations(state, scenario, status).await?;
    let observations = SmokeNativeObservations {
        startup_mode: match startup_mode {
            crate::startup_metrics::StartupMode::RustGateway => "rust-gateway",
            crate::startup_metrics::StartupMode::LegacyExplicit => "legacy-explicit",
            crate::startup_metrics::StartupMode::LegacyFallback => "legacy-fallback",
        }
        .to_string(),
        document_lifecycle_count: state.smoke.document_lifecycle_count(),
        gateway_authority,
        backend_authority: format!("127.0.0.1:{backend_port}"),
        backend_generation_before: before_generation,
        backend_generation_after: after_generation,
        backend_root_pid_before: process.root_pid_before,
        backend_root_pid_after: process.root_pid_after,
        backend_ready_pid_after: process.ready_pid_after,
        backend_descendant_pids_before: process.descendant_pids_before,
        backend_spawn_count_before: process.spawn_count_before,
        backend_spawn_count_after: process.spawn_count_after,
        old_backend_tree_process_count_after_cleanup: process.old_tree_process_count_after_cleanup,
    };
    validate_native_observations(scenario, status, &observations)?;
    Ok(observations)
}

async fn collect_backend_process_observations(
    state: &AppState,
    scenario: SmokeScenario,
    status: SmokeTerminalStatus,
) -> Result<BackendProcessObservationValues, SmokeError> {
    let (active_root_pid, owned_root_pid, current_tree) = {
        let ownership = state
            .backend_ownership
            .lock()
            .map_err(|_| SmokeError::rejected())?;
        let active = ownership.pid();
        let owned = ownership.owned_root_pid();
        let tree = ownership.tree();
        if tree
            .as_ref()
            .is_some_and(|tree| Some(tree.root_pid()) != owned)
        {
            return Err(SmokeError::rejected());
        }
        (active, owned, tree)
    };
    let ready_pid = *state
        .backend_ready_pid
        .lock()
        .map_err(|_| SmokeError::rejected())?;
    let spawn_count_after = state.backend_spawn_count.load(Ordering::Acquire);
    let retry_observation = if scenario == SmokeScenario::BackendRetry {
        state.smoke.backend_retry_process_observation()?
    } else {
        None
    };
    let crash_root = retry_observation
        .as_ref()
        .map(|observation| observation.crash.root_pid());
    let root_pid_after = select_report_backend_root(
        status,
        active_root_pid,
        owned_root_pid,
        ready_pid.or(crash_root),
    )?;
    let ready_pid_after = ready_pid.or(crash_root).unwrap_or(root_pid_after);
    let current_process_ids = match current_tree {
        Some(tree) => {
            let result = tokio::task::spawn_blocking(move || {
                tree.process_ids_bounded(Duration::from_secs(1))
            })
            .await
            .map_err(|_| SmokeError::rejected())?;
            match result {
                Ok(processes) => processes,
                Err(_) if status == SmokeTerminalStatus::Failed => Vec::new(),
                Err(_) => return Err(SmokeError::rejected()),
            }
        }
        None if status == SmokeTerminalStatus::Failed => Vec::new(),
        None => return Err(SmokeError::rejected()),
    };
    validate_current_backend_tree_liveness(status, root_pid_after, &current_process_ids)?;

    if scenario == SmokeScenario::BackendRetry {
        let observation = match retry_observation {
            Some(observation) => observation,
            None if status == SmokeTerminalStatus::Failed => {
                return Ok(BackendProcessObservationValues {
                    root_pid_before: u64::from(root_pid_after),
                    root_pid_after: u64::from(root_pid_after),
                    ready_pid_after: u64::from(ready_pid_after),
                    descendant_pids_before: current_process_ids
                        .into_iter()
                        .filter(|pid| *pid != root_pid_after)
                        .map(u64::from)
                        .collect(),
                    spawn_count_before: spawn_count_after,
                    spawn_count_after,
                    old_tree_process_count_after_cleanup: 0,
                });
            }
            None => return Err(SmokeError::rejected()),
        };
        let crash = observation.crash.clone();
        let old_tree_process_count_after_cleanup = match tokio::task::spawn_blocking(move || {
            crash.active_process_ids(Duration::from_secs(1))
        })
        .await
        .map_err(|_| SmokeError::rejected())?
        {
            Ok(processes) => processes.len() as u64,
            Err(_) if status == SmokeTerminalStatus::Failed => 1,
            Err(_) => return Err(SmokeError::rejected()),
        };
        Ok(BackendProcessObservationValues {
            root_pid_before: u64::from(observation.crash.root_pid()),
            root_pid_after: u64::from(root_pid_after),
            ready_pid_after: u64::from(ready_pid_after),
            descendant_pids_before: observation
                .crash
                .descendant_pids()
                .iter()
                .copied()
                .map(u64::from)
                .collect(),
            spawn_count_before: observation.spawn_count_before,
            spawn_count_after,
            old_tree_process_count_after_cleanup,
        })
    } else {
        Ok(BackendProcessObservationValues {
            root_pid_before: u64::from(root_pid_after),
            root_pid_after: u64::from(root_pid_after),
            ready_pid_after: u64::from(ready_pid_after),
            descendant_pids_before: current_process_ids
                .into_iter()
                .filter(|pid| *pid != root_pid_after)
                .map(u64::from)
                .collect(),
            spawn_count_before: spawn_count_after,
            spawn_count_after,
            old_tree_process_count_after_cleanup: 0,
        })
    }
}

fn select_report_backend_root(
    status: SmokeTerminalStatus,
    active_root_pid: Option<u32>,
    owned_root_pid: Option<u32>,
    last_ready_pid: Option<u32>,
) -> Result<u32, SmokeError> {
    if status == SmokeTerminalStatus::Passed {
        active_root_pid.ok_or_else(SmokeError::rejected)
    } else {
        active_root_pid
            .or(owned_root_pid)
            .or(last_ready_pid)
            .ok_or_else(SmokeError::rejected)
    }
}

fn select_report_backend_port(
    status: SmokeTerminalStatus,
    published_port: Option<u16>,
) -> Result<u16, SmokeError> {
    match (status, published_port) {
        (SmokeTerminalStatus::Passed, Some(port)) => Ok(port),
        (SmokeTerminalStatus::Passed, None) => Err(SmokeError::rejected()),
        (SmokeTerminalStatus::Failed, port) => Ok(port.unwrap_or(crate::sidecar::BACKEND_PORT)),
    }
}

fn validate_current_backend_tree_liveness(
    status: SmokeTerminalStatus,
    root_pid: u32,
    process_ids: &[u32],
) -> Result<(), SmokeError> {
    if status == SmokeTerminalStatus::Passed && !process_ids.contains(&root_pid) {
        return Err(SmokeError::rejected());
    }
    Ok(())
}

fn select_observed_backend_generations(
    scenario: SmokeScenario,
    current_generation: u64,
    backend_retry_generation_before: Option<u64>,
    backend_retry_generation_after: Option<u64>,
) -> Result<(u64, u64), SmokeError> {
    let current = validate_observed_generation(Some(current_generation))?;
    if scenario == SmokeScenario::BackendRetry {
        let before = validate_observed_generation(backend_retry_generation_before)?;
        let after = validate_observed_generation(backend_retry_generation_after)?;
        if after != current {
            return Err(SmokeError::rejected());
        }
        Ok((before, after))
    } else if backend_retry_generation_before.is_some() || backend_retry_generation_after.is_some()
    {
        Err(SmokeError::rejected())
    } else {
        Ok((current, current))
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum CapabilityRole {
    Spec,
    ExistingReport,
    ReportParent,
}

#[derive(Clone, Copy, Debug)]
struct CapabilityFacts {
    is_file: bool,
    is_directory: bool,
    is_reparse_point: bool,
    size: u64,
}

fn validate_capability_facts(role: CapabilityRole, facts: CapabilityFacts) -> Result<(), ()> {
    if facts.is_reparse_point {
        return Err(());
    }
    match role {
        CapabilityRole::Spec => {
            if !facts.is_file || facts.is_directory || facts.size > MAX_SPEC_BYTES {
                return Err(());
            }
        }
        CapabilityRole::ExistingReport => {
            if !facts.is_file || facts.is_directory || facts.size > MAX_REPORT_BYTES {
                return Err(());
            }
        }
        CapabilityRole::ReportParent => {
            if facts.is_file || !facts.is_directory {
                return Err(());
            }
        }
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct FileIdentity {
    volume: u64,
    file: [u8; 16],
}

impl FileIdentity {
    #[cfg(test)]
    fn for_test(volume: u64, file: u64) -> Self {
        let mut bytes = [0_u8; 16];
        bytes[..8].copy_from_slice(&file.to_le_bytes());
        Self {
            volume,
            file: bytes,
        }
    }
}

fn verify_parent_identity(expected: FileIdentity, actual: FileIdentity) -> Result<(), ()> {
    if expected == actual {
        Ok(())
    } else {
        Err(())
    }
}

fn verify_distinct_file_identity(spec: FileIdentity, report: FileIdentity) -> Result<(), ()> {
    if spec == report {
        Err(())
    } else {
        Ok(())
    }
}

fn read_bounded_handle(
    reader: &mut impl Read,
    declared_size: u64,
    max_bytes: u64,
) -> Result<Vec<u8>, ()> {
    if declared_size > max_bytes {
        return Err(());
    }
    let mut bytes = Vec::with_capacity(declared_size as usize);
    reader
        .take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ())?;
    if bytes.len() as u64 > max_bytes {
        return Err(());
    }
    Ok(bytes)
}

struct TemporaryReport {
    file: fs::File,
    #[cfg(unix)]
    name: OsString,
    #[cfg(windows)]
    path: PathBuf,
}

struct OpenedSpec {
    path: PathBuf,
    bytes: Vec<u8>,
    identity: FileIdentity,
}

trait ReportReplacer: Send + Sync {
    fn replace(&self, temporary: &mut TemporaryReport, target: &ReportTarget) -> io::Result<()>;

    fn sync_parent(&self, target: &ReportTarget) -> io::Result<()> {
        sync_report_parent(target)
    }
}

struct SystemReplacer;

fn build_active_protocol(
    spec_value: &OsString,
    report_value: &OsString,
    token_value: &OsString,
    cwd: &Path,
    replacer: Arc<dyn ReportReplacer>,
) -> Result<ActiveProtocol, ()> {
    let owned_root = canonical_owned_root(cwd)?;
    let spec = open_spec_and_read(spec_value, &owned_root)?;
    let report_target = open_report_target(report_value, &owned_root, spec.identity)?;
    if platform_paths_equal(&spec.path, &report_target.path_key) {
        return Err(());
    }

    let parsed_spec: SmokeSpec = serde_json::from_slice(&spec.bytes).map_err(|_| ())?;
    validate_spec(&parsed_spec)?;
    let token = token_value
        .to_str()
        .filter(|token| !token.is_empty())
        .ok_or(())?;
    if token.len() > 4_096 || sha256(token.as_bytes()) != parsed_spec.token_sha256 {
        return Err(());
    }

    let workspace = normalize_relative_path(&parsed_spec.workspace, true)?;
    let workspace_root = canonical_smoke_workspace(&owned_root, &workspace)?;

    Ok(ActiveProtocol {
        plan: SmokePlan {
            spec_sha256: sha256(&spec.bytes),
            scenario: parsed_spec.scenario,
            profile: parsed_spec.profile,
            workspace,
            files: validate_files(&parsed_spec.files)?,
            actions: validate_actions(&parsed_spec.actions)?,
            action_timeout_ms: parsed_spec.action_timeout_ms,
        },
        workspace_root,
        report_target,
        replacer,
        session_proof: new_session_proof(),
        proof_delivered: false,
        transitions: Vec::new(),
        last_record_request: None,
        last_record_response: None,
        next_action: 0,
        pending_action: None,
        action_failure: None,
        terminal: false,
        completion: None,
        native_observations: None,
        backend_retry_generation_before: None,
        backend_retry_generation_after: None,
    })
}

fn new_session_proof() -> String {
    let first = uuid::Uuid::new_v4();
    let second = uuid::Uuid::new_v4();
    let mut hasher = Sha256::new();
    hasher.update(first.as_bytes());
    hasher.update(second.as_bytes());
    format!("{:x}", hasher.finalize())
}

fn canonical_owned_root(cwd: &Path) -> Result<PathBuf, ()> {
    if !cwd.is_absolute()
        || fs::symlink_metadata(cwd)
            .map_err(|_| ())?
            .file_type()
            .is_symlink()
    {
        return Err(());
    }
    let canonical = dunce::canonicalize(cwd).map_err(|_| ())?;
    if !canonical.is_dir() {
        return Err(());
    }
    Ok(canonical)
}

fn canonical_smoke_workspace(owned_root: &Path, workspace: &str) -> Result<PathBuf, ()> {
    let canonical = dunce::canonicalize(owned_root.join(workspace)).map_err(|_| ())?;
    if !canonical.is_dir() || !canonical.starts_with(owned_root) {
        return Err(());
    }
    Ok(canonical)
}

#[cfg(unix)]
struct ReportTarget {
    parent: fs::File,
    file_name: OsString,
    path_key: PathBuf,
    parent_identity: FileIdentity,
    spec_identity: FileIdentity,
}

#[cfg(windows)]
struct ReportTarget {
    parent: fs::File,
    parent_path: PathBuf,
    file_name: OsString,
    path_key: PathBuf,
    parent_identity: FileIdentity,
    spec_identity: FileIdentity,
}

#[cfg(unix)]
fn open_spec_and_read(value: &OsString, owned_root: &Path) -> Result<OpenedSpec, ()> {
    use std::os::fd::AsRawFd;

    let path = PathBuf::from(value);
    let components = relative_components(&path, owned_root)?;
    let (parents, file_name) = components.split_at(components.len().checked_sub(1).ok_or(())?);
    let parent = unix_open_directory_chain(owned_root, parents)?;
    let mut file = unix_open_at(
        parent.as_raw_fd(),
        &file_name[0],
        libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        0,
    )
    .map_err(|_| ())?;
    let facts = unix_file_facts(&file).map_err(|_| ())?;
    validate_capability_facts(CapabilityRole::Spec, facts)?;
    let identity = unix_file_identity(&file).map_err(|_| ())?;
    let bytes = read_bounded_handle(&mut file, facts.size, MAX_SPEC_BYTES)?;
    Ok(OpenedSpec {
        path,
        bytes,
        identity,
    })
}

#[cfg(unix)]
fn open_report_target(
    value: &OsString,
    owned_root: &Path,
    spec_identity: FileIdentity,
) -> Result<ReportTarget, ()> {
    let path = PathBuf::from(value);
    let components = relative_components(&path, owned_root)?;
    let (parents, file_name) = components.split_at(components.len().checked_sub(1).ok_or(())?);
    let parent = unix_open_directory_chain(owned_root, parents)?;
    let facts = unix_file_facts(&parent).map_err(|_| ())?;
    validate_capability_facts(CapabilityRole::ReportParent, facts)?;
    let target = ReportTarget {
        parent_identity: unix_file_identity(&parent).map_err(|_| ())?,
        parent,
        file_name: file_name[0].clone(),
        path_key: path,
        spec_identity,
    };
    validate_report_destination(&target).map_err(|_| ())?;
    Ok(target)
}

#[cfg(unix)]
fn relative_components(path: &Path, owned_root: &Path) -> Result<Vec<OsString>, ()> {
    use std::path::Component;

    if !path.is_absolute() {
        return Err(());
    }
    let relative = path.strip_prefix(owned_root).map_err(|_| ())?;
    let components = relative
        .components()
        .map(|component| match component {
            Component::Normal(value) => Ok(value.to_os_string()),
            _ => Err(()),
        })
        .collect::<Result<Vec<_>, _>>()?;
    if components.is_empty() || owned_root.join(components.iter().collect::<PathBuf>()) != path {
        return Err(());
    }
    Ok(components)
}

#[cfg(unix)]
fn unix_open_directory_chain(root: &Path, components: &[OsString]) -> Result<fs::File, ()> {
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::ffi::OsStrExt;

    let root_bytes = root.as_os_str().as_bytes();
    let root_name = std::ffi::CString::new(root_bytes).map_err(|_| ())?;
    let descriptor = unsafe {
        libc::open(
            root_name.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if descriptor < 0 {
        return Err(());
    }
    let mut directory = unsafe { fs::File::from_raw_fd(descriptor) };
    for component in components {
        directory = unix_open_at(
            directory.as_raw_fd(),
            component,
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0,
        )
        .map_err(|_| ())?;
    }
    Ok(directory)
}

#[cfg(unix)]
fn unix_open_at(
    directory: std::os::fd::RawFd,
    name: &OsStr,
    flags: i32,
    mode: libc::mode_t,
) -> io::Result<fs::File> {
    use std::os::fd::FromRawFd;
    use std::os::unix::ffi::OsStrExt;

    let name = std::ffi::CString::new(name.as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "invalid path component"))?;
    let descriptor = unsafe { libc::openat(directory, name.as_ptr(), flags, mode as libc::c_uint) };
    if descriptor < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(unsafe { fs::File::from_raw_fd(descriptor) })
    }
}

#[cfg(unix)]
fn unix_file_facts(file: &fs::File) -> io::Result<CapabilityFacts> {
    use std::os::fd::AsRawFd;

    let mut status = std::mem::MaybeUninit::<libc::stat>::zeroed();
    if unsafe { libc::fstat(file.as_raw_fd(), status.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let status = unsafe { status.assume_init() };
    let kind = status.st_mode & libc::S_IFMT;
    Ok(CapabilityFacts {
        is_file: kind == libc::S_IFREG,
        is_directory: kind == libc::S_IFDIR,
        is_reparse_point: kind == libc::S_IFLNK,
        size: status.st_size.try_into().unwrap_or(u64::MAX),
    })
}

#[cfg(unix)]
fn unix_file_identity(file: &fs::File) -> io::Result<FileIdentity> {
    use std::os::unix::fs::MetadataExt;

    let metadata = file.metadata()?;
    let mut identity = [0_u8; 16];
    identity[..8].copy_from_slice(&metadata.ino().to_le_bytes());
    Ok(FileIdentity {
        volume: metadata.dev(),
        file: identity,
    })
}

#[cfg(unix)]
fn platform_paths_equal(left: &Path, right: &Path) -> bool {
    left == right
}

#[cfg(windows)]
fn platform_paths_equal(left: &Path, right: &Path) -> bool {
    windows_path_key(left) == windows_path_key(right)
}

#[cfg(windows)]
fn open_spec_and_read(value: &OsString, owned_root: &Path) -> Result<OpenedSpec, ()> {
    use windows_sys::Win32::Foundation::GENERIC_READ;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, OPEN_EXISTING,
    };

    let path = PathBuf::from(value);
    if !path.is_absolute() {
        return Err(());
    }
    let root = windows_open_directory_no_follow(owned_root).map_err(|_| ())?;
    let root_facts = windows_file_facts(&root).map_err(|_| ())?;
    validate_capability_facts(CapabilityRole::ReportParent, root_facts)?;
    let root_path = windows_final_path(&root).map_err(|_| ())?;
    let mut file = windows_open_file(
        &path,
        GENERIC_READ,
        FILE_SHARE_READ,
        OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT,
    )
    .map_err(|_| ())?;
    let facts = windows_file_facts(&file).map_err(|_| ())?;
    validate_capability_facts(CapabilityRole::Spec, facts)?;
    let final_path = windows_final_path(&file).map_err(|_| ())?;
    if !platform_paths_equal(&path, &final_path) || !windows_path_is_within(&final_path, &root_path)
    {
        return Err(());
    }
    let identity = windows_file_identity(&file).map_err(|_| ())?;
    let bytes = read_bounded_handle(&mut file, facts.size, MAX_SPEC_BYTES)?;
    Ok(OpenedSpec {
        path: final_path,
        bytes,
        identity,
    })
}

#[cfg(windows)]
fn open_report_target(
    value: &OsString,
    owned_root: &Path,
    spec_identity: FileIdentity,
) -> Result<ReportTarget, ()> {
    let path = PathBuf::from(value);
    if !path.is_absolute() {
        return Err(());
    }
    let file_name = path.file_name().filter(|name| !name.is_empty()).ok_or(())?;
    let requested_parent = path.parent().ok_or(())?;
    let root = windows_open_directory_no_follow(owned_root).map_err(|_| ())?;
    let root_facts = windows_file_facts(&root).map_err(|_| ())?;
    validate_capability_facts(CapabilityRole::ReportParent, root_facts)?;
    let root_path = windows_final_path(&root).map_err(|_| ())?;
    let secure_parent = windows_open_directory_no_follow(requested_parent).map_err(|_| ())?;
    let parent_facts = windows_file_facts(&secure_parent).map_err(|_| ())?;
    validate_capability_facts(CapabilityRole::ReportParent, parent_facts)?;
    let parent_path = windows_final_path(&secure_parent).map_err(|_| ())?;
    if !platform_paths_equal(requested_parent, &parent_path)
        || !windows_path_is_within(&parent_path, &root_path)
    {
        return Err(());
    }
    let path_key = parent_path.join(file_name);
    if !platform_paths_equal(&path, &path_key) {
        return Err(());
    }
    let parent_identity = windows_file_identity(&secure_parent).map_err(|_| ())?;
    let parent = windows_open_directory(&parent_path).map_err(|_| ())?;
    verify_parent_identity(
        parent_identity,
        windows_file_identity(&parent).map_err(|_| ())?,
    )?;
    let target = ReportTarget {
        parent_identity,
        parent,
        parent_path,
        file_name: file_name.to_os_string(),
        path_key,
        spec_identity,
    };
    validate_report_destination(&target).map_err(|_| ())?;
    Ok(target)
}

#[cfg(windows)]
fn windows_open_directory(path: &Path) -> io::Result<fs::File> {
    use windows_sys::Win32::Foundation::GENERIC_READ;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };

    windows_open_file(
        path,
        GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS,
    )
}

#[cfg(windows)]
fn windows_open_directory_no_follow(path: &Path) -> io::Result<fs::File> {
    use windows_sys::Win32::Foundation::GENERIC_READ;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
        FILE_SHARE_WRITE, OPEN_EXISTING,
    };

    windows_open_file(
        path,
        GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
    )
}

#[cfg(windows)]
fn windows_open_file(
    path: &Path,
    access: u32,
    sharing: u32,
    creation: u32,
    flags: u32,
) -> io::Result<fs::File> {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::FromRawHandle;
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::Storage::FileSystem::CreateFileW;

    let path = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let handle = unsafe {
        CreateFileW(
            path.as_ptr(),
            access,
            sharing,
            std::ptr::null(),
            creation,
            flags,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        Err(io::Error::last_os_error())
    } else {
        Ok(unsafe { fs::File::from_raw_handle(handle) })
    }
}

#[cfg(windows)]
fn windows_file_facts(file: &fs::File) -> io::Result<CapabilityFacts> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileBasicInfo, FileStandardInfo, GetFileInformationByHandleEx, FILE_ATTRIBUTE_DIRECTORY,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_BASIC_INFO, FILE_STANDARD_INFO,
    };

    let mut basic = FILE_BASIC_INFO::default();
    let mut standard = FILE_STANDARD_INFO::default();
    let basic_ok = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileBasicInfo,
            (&mut basic as *mut FILE_BASIC_INFO).cast(),
            std::mem::size_of::<FILE_BASIC_INFO>() as u32,
        )
    };
    let standard_ok = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileStandardInfo,
            (&mut standard as *mut FILE_STANDARD_INFO).cast(),
            std::mem::size_of::<FILE_STANDARD_INFO>() as u32,
        )
    };
    if basic_ok == 0 || standard_ok == 0 {
        return Err(io::Error::last_os_error());
    }
    let is_directory = basic.FileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0;
    Ok(CapabilityFacts {
        is_file: !is_directory,
        is_directory,
        is_reparse_point: basic.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0,
        size: standard.EndOfFile.try_into().unwrap_or(u64::MAX),
    })
}

#[cfg(windows)]
fn windows_file_identity(file: &fs::File) -> io::Result<FileIdentity> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileIdInfo, GetFileInformationByHandleEx, FILE_ID_INFO,
    };

    let mut identity = FILE_ID_INFO::default();
    let success = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileIdInfo,
            (&mut identity as *mut FILE_ID_INFO).cast(),
            std::mem::size_of::<FILE_ID_INFO>() as u32,
        )
    };
    if success == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(FileIdentity {
            volume: identity.VolumeSerialNumber,
            file: identity.FileId.Identifier,
        })
    }
}

#[cfg(windows)]
fn windows_final_path(file: &fs::File) -> io::Result<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::GetFinalPathNameByHandleW;

    let required =
        unsafe { GetFinalPathNameByHandleW(file.as_raw_handle(), std::ptr::null_mut(), 0, 0) };
    if required == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut buffer = vec![0_u16; required as usize + 1];
    let written = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            buffer.as_mut_ptr(),
            buffer.len() as u32,
            0,
        )
    };
    if written == 0 || written as usize >= buffer.len() {
        return Err(io::Error::last_os_error());
    }
    buffer.truncate(written as usize);
    const EXTENDED_PREFIX: &[u16] = &[b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16];
    const EXTENDED_UNC_PREFIX: &[u16] = &[
        b'\\' as u16,
        b'\\' as u16,
        b'?' as u16,
        b'\\' as u16,
        b'U' as u16,
        b'N' as u16,
        b'C' as u16,
        b'\\' as u16,
    ];
    let normalized = if let Some(remainder) = buffer.strip_prefix(EXTENDED_UNC_PREFIX) {
        [b'\\' as u16, b'\\' as u16]
            .into_iter()
            .chain(remainder.iter().copied())
            .collect::<Vec<_>>()
    } else if let Some(remainder) = buffer.strip_prefix(EXTENDED_PREFIX) {
        remainder.to_vec()
    } else {
        buffer
    };
    Ok(PathBuf::from(OsString::from_wide(&normalized)))
}

#[cfg(windows)]
fn windows_path_key(path: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;

    path.as_os_str()
        .encode_wide()
        .map(|unit| match unit {
            value if value == b'/' as u16 => b'\\' as u16,
            value if (b'A' as u16..=b'Z' as u16).contains(&value) => value + 32,
            value => value,
        })
        .collect()
}

#[cfg(windows)]
fn windows_path_is_within(path: &Path, root: &Path) -> bool {
    let path = windows_path_key(path);
    let mut root = windows_path_key(root);
    while root.last() == Some(&(b'\\' as u16)) {
        root.pop();
    }
    path == root
        || path
            .strip_prefix(root.as_slice())
            .is_some_and(|suffix| suffix.starts_with(&[b'\\' as u16]))
}

fn validate_spec(spec: &SmokeSpec) -> Result<(), ()> {
    if spec.schema != SPEC_SCHEMA
        || spec.version != PROTOCOL_VERSION
        || !is_canonical_sha256(&spec.token_sha256)
        || !(MIN_ACTION_TIMEOUT_MS..=MAX_ACTION_TIMEOUT_MS).contains(&spec.action_timeout_ms)
    {
        return Err(());
    }
    normalize_relative_path(&spec.workspace, true)?;
    let files = validate_files(&spec.files)?;
    let actions = validate_actions(&spec.actions)?;
    let requirements = spec.scenario.requirements();
    if spec.profile != requirements.profile
        || files.len() != requirements.file_count
        || actions != requirements.actions
    {
        return Err(());
    }
    Ok(())
}

fn validate_files(files: &[String]) -> Result<Vec<String>, ()> {
    let normalized = files
        .iter()
        .map(|file| normalize_relative_path(file, false))
        .collect::<Result<Vec<_>, _>>()?;
    let mut seen = HashSet::new();
    for file in &normalized {
        if !seen.insert(windows_ordinal_case_key(file)) {
            return Err(());
        }
    }
    Ok(normalized)
}

fn validate_actions(actions: &[SmokeAction]) -> Result<Vec<SmokeAction>, ()> {
    let mut previous = None;
    for action in actions {
        let index = action.index();
        if previous.is_some_and(|previous| index <= previous) {
            return Err(());
        }
        previous = Some(index);
    }
    Ok(actions.to_vec())
}

fn normalize_relative_path(value: &str, allow_dot: bool) -> Result<String, ()> {
    if value.is_empty() || value.trim() != value {
        return Err(());
    }
    let slash_path = value.replace('\\', "/");
    if slash_path.starts_with('/') || has_drive_prefix(&slash_path) || has_uri_scheme(&slash_path) {
        return Err(());
    }
    let segments = slash_path.split('/').collect::<Vec<_>>();
    if segments.contains(&"..")
        || segments
            .iter()
            .enumerate()
            .any(|(index, segment)| segment.is_empty() && index + 1 != segments.len())
    {
        return Err(());
    }
    for segment in &segments {
        if !segment.is_empty() && *segment != "." {
            validate_windows_portable_segment(segment)?;
        }
    }
    let normalized = segments
        .into_iter()
        .filter(|segment| !segment.is_empty() && *segment != ".")
        .collect::<Vec<_>>();
    if normalized.is_empty() {
        if allow_dot {
            return Ok(".".to_string());
        }
        return Err(());
    }
    Ok(normalized.join("/"))
}

fn has_drive_prefix(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'/'
}

fn has_uri_scheme(value: &str) -> bool {
    let Some(colon) = value.find(':') else {
        return false;
    };
    let scheme = &value[..colon];
    !scheme.is_empty()
        && scheme.as_bytes()[0].is_ascii_alphabetic()
        && scheme
            .as_bytes()
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'.' | b'-'))
}

fn validate_windows_portable_segment(segment: &str) -> Result<(), ()> {
    if segment.chars().any(|character| {
        character <= '\u{1f}' || matches!(character, '<' | '>' | ':' | '"' | '|' | '?' | '*')
    }) || segment.ends_with('.')
        || segment.ends_with(' ')
    {
        return Err(());
    }
    let device = segment
        .split_once('.')
        .map_or(segment, |(prefix, _)| prefix)
        .to_uppercase();
    if matches!(
        device.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "CLOCK$"
            | "CONIN$"
            | "CONOUT$"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "COM¹"
            | "COM²"
            | "COM³"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
            | "LPT¹"
            | "LPT²"
            | "LPT³"
    ) {
        return Err(());
    }
    Ok(())
}

fn windows_ordinal_case_key(path: &str) -> String {
    path.chars()
        .flat_map(|character| {
            let uppercase = character.to_uppercase().collect::<Vec<_>>();
            if uppercase.len() == 1 {
                uppercase
            } else {
                vec![character]
            }
        })
        .collect()
}

fn is_canonical_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn diagnostic_message(code: &str) -> Option<&'static str> {
    match code {
        "startup-failed" => Some("Application startup failed."),
        "action-failed" => Some("Smoke action failed."),
        "action-timeout" => Some("Smoke action timed out."),
        "sidecar-failed" => Some("Backend sidecar failed."),
        "protocol-failed" => Some("Smoke protocol failed."),
        "cleanup-failed" => Some("Process cleanup failed."),
        _ => None,
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum PublishOutcome {
    Durable,
    CommittedWithDurabilityWarning,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct PublishNotCommitted;

fn write_report_atomically<T: Serialize>(
    target: &ReportTarget,
    report: &T,
    replacer: &dyn ReportReplacer,
) -> Result<PublishOutcome, PublishNotCommitted> {
    validate_report_destination(target).map_err(|_| PublishNotCommitted)?;
    let mut bytes = serde_json::to_vec_pretty(report).map_err(|_| PublishNotCommitted)?;
    bytes.push(b'\n');
    if bytes.len() as u64 > MAX_REPORT_BYTES {
        return Err(PublishNotCommitted);
    }

    let temporary_name = OsString::from(format!(
        ".{}.{}.tmp",
        target.file_name.to_string_lossy(),
        uuid::Uuid::new_v4()
    ));
    let mut temporary =
        create_temporary_report(target, temporary_name).map_err(|_| PublishNotCommitted)?;
    let before_commit = (|| -> io::Result<()> {
        temporary.file.write_all(&bytes)?;
        temporary.file.flush()?;
        temporary.file.sync_all()?;
        replacer.replace(&mut temporary, target)
    })();
    if before_commit.is_err() {
        cleanup_temporary_report(target, temporary);
        return Err(PublishNotCommitted);
    }
    if replacer.sync_parent(target).is_err() {
        Ok(PublishOutcome::CommittedWithDurabilityWarning)
    } else {
        Ok(PublishOutcome::Durable)
    }
}

fn invalid_report_path() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, "invalid smoke report path")
}

#[cfg(unix)]
fn validate_report_destination(target: &ReportTarget) -> io::Result<()> {
    use std::os::fd::AsRawFd;

    verify_parent_identity(target.parent_identity, unix_file_identity(&target.parent)?)
        .map_err(|_| invalid_report_path())?;
    match unix_open_at(
        target.parent.as_raw_fd(),
        &target.file_name,
        libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        0,
    ) {
        Ok(file) => {
            validate_capability_facts(CapabilityRole::ExistingReport, unix_file_facts(&file)?)
                .map_err(|_| invalid_report_path())?;
            verify_distinct_file_identity(target.spec_identity, unix_file_identity(&file)?)
                .map_err(|_| invalid_report_path())
        }
        Err(error) if error.raw_os_error() == Some(libc::ENOENT) => Ok(()),
        Err(error) => Err(error),
    }
}

#[cfg(windows)]
fn validate_report_destination(target: &ReportTarget) -> io::Result<()> {
    use windows_sys::Win32::Foundation::{
        ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, GENERIC_READ,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, OPEN_EXISTING,
    };

    verify_parent_identity(
        target.parent_identity,
        windows_file_identity(&target.parent)?,
    )
    .map_err(|_| invalid_report_path())?;
    match windows_open_file(
        &target.path_key,
        GENERIC_READ,
        FILE_SHARE_READ,
        OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT,
    ) {
        Ok(file) => {
            validate_capability_facts(CapabilityRole::ExistingReport, windows_file_facts(&file)?)
                .map_err(|_| invalid_report_path())?;
            verify_distinct_file_identity(target.spec_identity, windows_file_identity(&file)?)
                .map_err(|_| invalid_report_path())
        }
        Err(error)
            if matches!(
                error.raw_os_error(),
                Some(code) if code == ERROR_FILE_NOT_FOUND as i32 || code == ERROR_PATH_NOT_FOUND as i32
            ) =>
        {
            Ok(())
        }
        Err(error) => Err(error),
    }
}

#[cfg(unix)]
fn create_temporary_report(target: &ReportTarget, name: OsString) -> io::Result<TemporaryReport> {
    use std::os::fd::AsRawFd;

    let file = unix_open_at(
        target.parent.as_raw_fd(),
        &name,
        libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        0o600,
    )?;
    Ok(TemporaryReport { file, name })
}

#[cfg(windows)]
fn create_temporary_report(target: &ReportTarget, name: OsString) -> io::Result<TemporaryReport> {
    use windows_sys::Win32::Foundation::{GENERIC_READ, GENERIC_WRITE};
    use windows_sys::Win32::Storage::FileSystem::{
        CREATE_NEW, DELETE, FILE_ATTRIBUTE_NORMAL, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
        FILE_SHARE_WRITE,
    };

    // CreateFileW has no public directory-handle-relative create mode. The temp is therefore
    // created empty by pathname, its resolved parent identity is verified against the retained
    // non-delete-shared parent handle, and only then may report bytes be written. A hostile path
    // swap can at worst leave an empty random-name temp outside the owned directory.
    let path = target.parent_path.join(&name);
    let file = windows_open_file(
        &path,
        GENERIC_READ | GENERIC_WRITE | DELETE,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        CREATE_NEW,
        FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
    )?;
    let final_path = windows_final_path(&file)?;
    let final_parent = final_path.parent().ok_or_else(invalid_report_path)?;
    if !platform_paths_equal(final_parent, &target.parent_path) {
        drop(file);
        let _ = fs::remove_file(&path);
        return Err(invalid_report_path());
    }
    let verified_parent = windows_open_directory_no_follow(final_parent)?;
    if verify_parent_identity(
        target.parent_identity,
        windows_file_identity(&verified_parent)?,
    )
    .is_err()
    {
        drop(file);
        let _ = fs::remove_file(&path);
        return Err(invalid_report_path());
    }
    Ok(TemporaryReport { file, path })
}

#[cfg(unix)]
impl ReportReplacer for SystemReplacer {
    fn replace(&self, temporary: &mut TemporaryReport, target: &ReportTarget) -> io::Result<()> {
        use std::os::fd::AsRawFd;
        use std::os::unix::ffi::OsStrExt;

        let source =
            std::ffi::CString::new(temporary.name.as_bytes()).map_err(|_| invalid_report_path())?;
        let destination = std::ffi::CString::new(target.file_name.as_bytes())
            .map_err(|_| invalid_report_path())?;
        let result = unsafe {
            libc::renameat(
                target.parent.as_raw_fd(),
                source.as_ptr(),
                target.parent.as_raw_fd(),
                destination.as_ptr(),
            )
        };
        if result == 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }
}

#[cfg(windows)]
impl ReportReplacer for SystemReplacer {
    fn replace(&self, temporary: &mut TemporaryReport, target: &ReportTarget) -> io::Result<()> {
        use windows_sys::Win32::Foundation::ERROR_INVALID_PARAMETER;

        let deadline = std::time::Instant::now() + WINDOWS_REPLACE_RETRY_LIMIT;
        let relative = retry_windows_replace_until(deadline, || {
            windows_rename_by_handle(&temporary.file, target, Path::new(&target.file_name), true)
        });
        if !matches!(
            relative.as_ref().err().and_then(io::Error::raw_os_error),
            Some(code) if code == ERROR_INVALID_PARAMETER as i32
        ) {
            return relative;
        }

        // Some Windows filesystems reject FILE_RENAME_INFO.RootDirectory with
        // ERROR_INVALID_PARAMETER. The parent remains open without delete sharing; verify its
        // identity and pathname binding again before the absolute SetFileInformation fallback.
        retry_windows_replace_until(deadline, || {
            verify_parent_identity(
                target.parent_identity,
                windows_file_identity(&target.parent)?,
            )
            .map_err(|_| invalid_report_path())?;
            let rebound_parent = windows_open_directory_no_follow(&target.parent_path)?;
            verify_parent_identity(
                target.parent_identity,
                windows_file_identity(&rebound_parent)?,
            )
            .map_err(|_| invalid_report_path())?;
            validate_report_destination(target)?;
            windows_rename_by_handle(&temporary.file, target, &target.path_key, false)
        })
    }
}

#[cfg(windows)]
fn retry_windows_replace_until(
    deadline: std::time::Instant,
    mut operation: impl FnMut() -> io::Result<()>,
) -> io::Result<()> {
    loop {
        match operation() {
            Ok(()) => return Ok(()),
            Err(error) if is_retryable_windows_replace_error(&error) => {
                let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                if remaining.is_zero() {
                    return Err(error);
                }
                std::thread::sleep(WINDOWS_REPLACE_RETRY_DELAY.min(remaining));
            }
            Err(error) => return Err(error),
        }
    }
}

#[cfg(windows)]
fn is_retryable_windows_replace_error(error: &io::Error) -> bool {
    use windows_sys::Win32::Foundation::{
        ERROR_ACCESS_DENIED, ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION,
    };

    matches!(
        error.raw_os_error(),
        Some(code)
            if code == ERROR_ACCESS_DENIED as i32
                || code == ERROR_SHARING_VIOLATION as i32
                || code == ERROR_LOCK_VIOLATION as i32
    )
}

#[cfg(windows)]
fn windows_rename_buffer_layout(name_units: usize) -> io::Result<(usize, u32, u32, usize)> {
    use windows_sys::Win32::Storage::FileSystem::FILE_RENAME_INFO;

    let name_bytes = name_units
        .checked_mul(std::mem::size_of::<u16>())
        .ok_or_else(invalid_report_path)?;
    let name_bytes_u32 = u32::try_from(name_bytes).map_err(|_| invalid_report_path())?;
    let total_bytes = std::mem::offset_of!(FILE_RENAME_INFO, FileName)
        .checked_add(name_bytes)
        .ok_or_else(invalid_report_path)?;
    u32::try_from(total_bytes).map_err(|_| invalid_report_path())?;
    // SetFileInformationByHandle requires the ABI structure size plus FileNameLength even
    // though the logical flexible-array payload starts at FileName. Keep the two checked sizes
    // distinct: using the payload size as dwBufferSize can report success while producing a
    // filename with trailing garbage on Windows filesystems.
    let api_bytes = std::mem::size_of::<FILE_RENAME_INFO>()
        .checked_add(name_bytes)
        .ok_or_else(invalid_report_path)?;
    let api_bytes_u32 = u32::try_from(api_bytes).map_err(|_| invalid_report_path())?;
    let unit_bytes = std::mem::size_of::<FILE_RENAME_INFO>();
    let storage_units = api_bytes
        .checked_add(unit_bytes - 1)
        .ok_or_else(invalid_report_path)?
        / unit_bytes;
    Ok((total_bytes, name_bytes_u32, api_bytes_u32, storage_units))
}

#[cfg(windows)]
fn windows_rename_by_handle(
    file: &fs::File,
    target: &ReportTarget,
    name: &Path,
    relative_to_parent: bool,
) -> io::Result<()> {
    use std::mem::MaybeUninit;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileRenameInfo, SetFileInformationByHandle, FILE_RENAME_INFO,
    };

    let name = name.as_os_str().encode_wide().collect::<Vec<_>>();
    let (_payload_size, name_bytes, api_size, storage_units) =
        windows_rename_buffer_layout(name.len())?;
    let mut storage = Vec::<MaybeUninit<FILE_RENAME_INFO>>::new();
    storage.resize_with(storage_units, MaybeUninit::zeroed);
    let information = storage.as_mut_ptr().cast::<FILE_RENAME_INFO>();
    unsafe {
        std::ptr::addr_of_mut!((*information).Anonymous.ReplaceIfExists).write(true);
        std::ptr::addr_of_mut!((*information).RootDirectory).write(if relative_to_parent {
            target.parent.as_raw_handle()
        } else {
            std::ptr::null_mut()
        });
        std::ptr::addr_of_mut!((*information).FileNameLength).write(name_bytes);
        std::ptr::copy_nonoverlapping(
            name.as_ptr(),
            information
                .cast::<u8>()
                .add(std::mem::offset_of!(FILE_RENAME_INFO, FileName))
                .cast::<u16>(),
            name.len(),
        );
    }
    let success = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileRenameInfo,
            storage.as_ptr().cast(),
            api_size,
        )
    };
    if success == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(unix)]
fn cleanup_temporary_report(target: &ReportTarget, temporary: TemporaryReport) {
    use std::os::fd::AsRawFd;
    use std::os::unix::ffi::OsStrExt;

    drop(temporary.file);
    if let Ok(name) = std::ffi::CString::new(temporary.name.as_bytes()) {
        unsafe {
            libc::unlinkat(target.parent.as_raw_fd(), name.as_ptr(), 0);
        }
    }
}

#[cfg(windows)]
fn cleanup_temporary_report(_target: &ReportTarget, temporary: TemporaryReport) {
    let path = temporary.path.clone();
    drop(temporary);
    let _ = fs::remove_file(path);
}

#[cfg(unix)]
fn sync_report_parent(target: &ReportTarget) -> io::Result<()> {
    target.parent.sync_all()
}

#[cfg(windows)]
fn sync_report_parent(_target: &ReportTarget) -> io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Cursor;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;

    #[test]
    fn document_lifecycle_count_saturates_at_the_javascript_safe_limit() {
        let protocol = SmokeProtocol::disabled();
        protocol
            .document_lifecycle_count
            .store(MAX_SAFE_INTEGER - 1, Ordering::Relaxed);

        protocol.record_document_lifecycle("main");
        assert_eq!(protocol.document_lifecycle_count(), MAX_SAFE_INTEGER);
        protocol.record_document_lifecycle("main");
        assert_eq!(protocol.document_lifecycle_count(), MAX_SAFE_INTEGER);
    }

    #[test]
    fn passed_native_observation_requires_the_current_owned_root_to_be_alive() {
        assert!(validate_current_backend_tree_liveness(
            SmokeTerminalStatus::Passed,
            4_200,
            &[4_200, 4_201],
        )
        .is_ok());
        assert!(validate_current_backend_tree_liveness(
            SmokeTerminalStatus::Passed,
            4_200,
            &[4_201],
        )
        .is_err());
        assert!(
            validate_current_backend_tree_liveness(SmokeTerminalStatus::Failed, 4_200, &[],)
                .is_ok()
        );
    }

    #[test]
    fn failed_native_observation_can_report_after_the_current_backend_is_gone() {
        assert_eq!(
            select_report_backend_root(SmokeTerminalStatus::Failed, None, None, Some(4_100))
                .unwrap(),
            4_100
        );
        assert!(select_report_backend_root(
            SmokeTerminalStatus::Passed,
            None,
            Some(4_100),
            Some(4_100),
        )
        .is_err());
        assert_eq!(
            select_report_backend_port(SmokeTerminalStatus::Failed, None).unwrap(),
            crate::sidecar::BACKEND_PORT
        );
        assert!(select_report_backend_port(SmokeTerminalStatus::Passed, None).is_err());
    }

    #[test]
    fn backend_retry_prepare_replays_the_committed_native_generation() {
        let fixture = TestFixture::new();
        let protocol = SmokeProtocol::from_environment(
            &fixture.backend_retry_environment("backend-retry-replay-token"),
            &fixture.root,
        );
        let proof = protocol
            .plan()
            .session_proof
            .expect("backend retry session proof");
        let started = RecordStepRequest {
            action: SmokeAction::BackendRetry,
            state: SmokeStepState::Started,
            duration_ms: 0,
            diagnostic: None,
        };
        let envelope = json!({
            "sessionProof": &proof,
            "request": &started,
        });

        let initial = protocol
            .prepare_record_step_command(envelope.clone())
            .expect("prepare first started command");
        assert!(!initial.is_replay);
        assert_eq!(initial.recorded_generation, None);

        protocol
            .record_backend_retry_step(&proof, started, 9)
            .expect("commit started generation");
        let replay = protocol
            .prepare_record_step_command(envelope)
            .expect("prepare response-loss replay");
        assert!(replay.is_replay);
        assert_eq!(replay.recorded_generation, Some(9));
    }

    #[test]
    fn smoke_spec_is_read_from_the_validated_no_follow_handle() {
        let original = br#"{"schema":"from-open-handle"}"#.to_vec();
        let mut validated_handle = Cursor::new(original.clone());

        let bytes = read_bounded_handle(&mut validated_handle, original.len() as u64, 1024)
            .expect("read bytes from already validated handle");

        assert_eq!(bytes, original);
    }

    #[test]
    fn smoke_report_parent_identity_mismatch_is_rejected() {
        let expected = FileIdentity::for_test(7, 11);
        let substituted = FileIdentity::for_test(7, 12);

        assert!(verify_parent_identity(expected, substituted).is_err());
        assert!(verify_parent_identity(expected, expected).is_ok());
    }

    #[test]
    fn smoke_spec_and_report_require_distinct_file_identities() {
        let spec = FileIdentity::for_test(7, 11);

        assert!(verify_distinct_file_identity(spec, spec).is_err());
        assert!(verify_distinct_file_identity(spec, FileIdentity::for_test(7, 12)).is_ok());
    }

    #[test]
    fn smoke_process_environment_disabled_fast_path_does_not_resolve_cwd() {
        use std::cell::{Cell, RefCell};

        let requested = RefCell::new(Vec::new());
        let cwd_called = Cell::new(false);
        let protocol = SmokeProtocol::from_process_sources(
            |name| {
                requested.borrow_mut().push(name.to_string());
                None
            },
            || {
                cwd_called.set(true);
                Err(io::Error::new(
                    io::ErrorKind::NotFound,
                    "injected current directory failure",
                ))
            },
        );

        assert_eq!(protocol.plan().mode, SmokeMode::Disabled);
        assert_eq!(requested.into_inner(), SMOKE_ENV_NAMES);
        assert!(!cwd_called.get(), "disabled fast path must not resolve cwd");
    }

    #[test]
    fn active_smoke_protocol_exposes_only_its_validated_workspace_root() {
        let fixture = TestFixture::new();
        let protocol = SmokeProtocol::from_environment(
            &fixture.environment("workspace-root-token"),
            &fixture.root,
        );

        assert_eq!(
            protocol.active_workspace_root(),
            Some(dunce::canonicalize(&fixture.root).expect("canonical fixture root"))
        );

        let disabled = SmokeProtocol::from_environment(&BTreeMap::new(), &fixture.root);
        assert_eq!(disabled.active_workspace_root(), None);

        let rejected = SmokeProtocol::from_environment(
            &BTreeMap::from([(
                OsString::from(SPEC_ENV),
                OsString::from("incomplete-smoke-environment"),
            )]),
            &fixture.root,
        );
        assert_eq!(rejected.active_workspace_root(), None);
    }

    #[test]
    fn codex_smoke_nonce_is_only_available_for_a_live_codex_session() {
        let fixture = TestFixture::new();
        let protocol = SmokeProtocol::from_environment(
            &fixture.codex_environment("codex-nonce-token"),
            &fixture.root,
        );
        let nonce = protocol
            .codex_smoke_nonce()
            .expect("live Codex smoke session nonce");
        assert_eq!(nonce.len(), 64);
        assert!(nonce
            .chars()
            .all(|character| character.is_ascii_digit() || ('a'..='f').contains(&character)));
        assert_eq!(protocol.plan().session_proof, Some(nonce.clone()));

        let ordinary = SmokeProtocol::from_environment(
            &fixture.environment("ordinary-nonce-token"),
            &fixture.root,
        );
        assert_eq!(ordinary.codex_smoke_nonce(), None);

        let mut duration_ms = 0;
        for action in SmokeAction::CODEX_ALL {
            protocol
                .record_step(
                    &nonce,
                    RecordStepRequest {
                        action,
                        state: SmokeStepState::Started,
                        duration_ms,
                        diagnostic: None,
                    },
                )
                .expect("start Codex smoke action");
            duration_ms += 1;
            protocol
                .record_step(
                    &nonce,
                    RecordStepRequest {
                        action,
                        state: SmokeStepState::Passed,
                        duration_ms,
                        diagnostic: None,
                    },
                )
                .expect("pass Codex smoke action");
            duration_ms += 1;
        }
        protocol
            .complete(
                &nonce,
                CompleteRequest {
                    status: SmokeTerminalStatus::Passed,
                    failure_phase: None,
                    duration_ms,
                    diagnostic: None,
                },
            )
            .expect("complete Codex smoke session");
        assert_eq!(protocol.codex_smoke_nonce(), None);
    }

    #[test]
    fn smoke_rejects_spec_report_and_parent_reparse_points() {
        for role in [
            CapabilityRole::Spec,
            CapabilityRole::ExistingReport,
            CapabilityRole::ReportParent,
        ] {
            assert!(validate_capability_facts(
                role,
                CapabilityFacts {
                    is_file: role != CapabilityRole::ReportParent,
                    is_directory: role == CapabilityRole::ReportParent,
                    is_reparse_point: true,
                    size: 0,
                },
            )
            .is_err());
        }
    }

    #[test]
    fn smoke_atomic_publish_failure_preserves_destination_and_removes_temp() {
        let fixture = TestFixture::new();
        let old = b"{\"generation\":\"old\"}\n";
        serde_json::from_slice::<serde_json::Value>(old).expect("old report fixture is valid JSON");
        fs::write(fixture.report_path(), old).expect("write old report");
        let protocol = SmokeProtocol::from_environment_with_replacer(
            &fixture.environment("replace-failure-token"),
            &fixture.root,
            Arc::new(FailingReplacer),
        );
        let proof = protocol
            .plan()
            .session_proof
            .expect("active smoke session proof");

        let error = protocol
            .complete(&proof, failed_startup_completion())
            .expect_err("injected replacement failure is static");

        assert_eq!(error, SmokeError::rejected());
        assert_eq!(
            fs::read(fixture.report_path()).expect("read old report"),
            old
        );
        assert_eq!(temporary_report_count(&fixture.root), 0);
    }

    #[test]
    fn smoke_progress_pre_commit_failure_preserves_state_and_is_retryable() {
        let fixture = TestFixture::new();
        let old = b"{\"generation\":\"old\"}\n";
        fs::write(fixture.report_path(), old).expect("write old report");
        let replacements = Arc::new(AtomicUsize::new(0));
        let protocol = SmokeProtocol::from_environment_with_replacer(
            &fixture.environment("progress-pre-commit-token"),
            &fixture.root,
            Arc::new(FailOnceCountingReplacer {
                failed: AtomicBool::new(false),
                replacements: Arc::clone(&replacements),
            }),
        );
        let proof = protocol
            .plan()
            .session_proof
            .expect("active smoke session proof");
        let started = RecordStepRequest {
            action: SmokeAction::TerminalSentinel,
            state: SmokeStepState::Started,
            duration_ms: 7,
            diagnostic: None,
        };

        assert_eq!(
            protocol
                .record_step(&proof, started.clone())
                .expect_err("first progress replacement fails before commit"),
            SmokeError::rejected()
        );
        assert_eq!(
            fs::read(fixture.report_path()).expect("read old report"),
            old
        );
        assert_eq!(replacements.load(Ordering::SeqCst), 1);

        let recorded = protocol
            .record_step(&proof, started.clone())
            .expect("same request retries after pre-commit failure");
        assert_eq!(recorded.status, SmokeUpdateStatus::Recorded);
        assert_eq!(replacements.load(Ordering::SeqCst), 2);
        let progress: serde_json::Value = serde_json::from_slice(
            &fs::read(fixture.report_path()).expect("read retried progress"),
        )
        .expect("parse retried progress");
        assert_eq!(
            progress["steps"].as_array().expect("progress steps").len(),
            1
        );

        assert_eq!(
            protocol
                .record_step(&proof, started)
                .expect("exact committed request replays"),
            recorded
        );
        assert_eq!(
            replacements.load(Ordering::SeqCst),
            2,
            "exact replay must not publish a duplicate snapshot"
        );
        protocol
            .record_step(
                &proof,
                RecordStepRequest {
                    action: SmokeAction::TerminalSentinel,
                    state: SmokeStepState::Passed,
                    duration_ms: 8,
                    diagnostic: None,
                },
            )
            .expect("single committed started transition advances state once");
        let progress: serde_json::Value =
            serde_json::from_slice(&fs::read(fixture.report_path()).expect("read passed progress"))
                .expect("parse passed progress");
        assert_eq!(
            progress["steps"].as_array().expect("progress steps").len(),
            2
        );
    }

    #[test]
    fn smoke_progress_committed_sync_warning_is_recorded_and_replayed_without_rewrite() {
        let fixture = TestFixture::new();
        let replacements = Arc::new(AtomicUsize::new(0));
        let protocol = SmokeProtocol::from_environment_with_replacer(
            &fixture.environment("progress-sync-warning-token"),
            &fixture.root,
            Arc::new(CountingSyncFailingReplacer(Arc::clone(&replacements))),
        );
        let proof = protocol
            .plan()
            .session_proof
            .expect("active smoke session proof");
        let started = RecordStepRequest {
            action: SmokeAction::TerminalSentinel,
            state: SmokeStepState::Started,
            duration_ms: 0,
            diagnostic: None,
        };

        let response = protocol
            .record_step(&proof, started.clone())
            .expect("committed progress remains recorded after sync warning");
        assert_eq!(response.status, SmokeUpdateStatus::Recorded);
        assert_eq!(
            response.diagnostic,
            Some(SmokeDiagnostic::report_durability_warning())
        );
        assert_eq!(replacements.load(Ordering::SeqCst), 1);
        let progress: serde_json::Value = serde_json::from_slice(
            &fs::read(fixture.report_path()).expect("committed progress is visible"),
        )
        .expect("parse committed progress");
        assert_eq!(progress["schema"], "ride.tauri-packaged-smoke-progress");

        assert_eq!(
            protocol
                .record_step(&proof, started)
                .expect("identical progress request replays cached warning"),
            response
        );
        assert_eq!(
            replacements.load(Ordering::SeqCst),
            1,
            "replay must not rewrite committed progress"
        );
    }

    #[test]
    fn smoke_post_commit_sync_failure_replays_cached_warning_without_rewrite() {
        let fixture = TestFixture::new();
        let protocol = SmokeProtocol::from_environment_with_replacer(
            &fixture.environment("post-commit-sync-token"),
            &fixture.root,
            Arc::new(SyncFailingReplacer),
        );
        let proof = protocol
            .plan()
            .session_proof
            .expect("active smoke session proof");

        let response = protocol
            .complete(&proof, failed_startup_completion())
            .expect("visible report remains a completed command");

        assert_eq!(response.status, SmokeUpdateStatus::Completed);
        assert_eq!(
            response.diagnostic,
            Some(SmokeDiagnostic {
                code: "report-durability-warning".to_string(),
                message: "Smoke report was committed but durability sync failed.".to_string(),
            })
        );
        let report: serde_json::Value = serde_json::from_slice(
            &fs::read(fixture.report_path()).expect("committed report is visible"),
        )
        .expect("visible report is valid JSON");
        assert_eq!(report["status"], "failed");
        assert_eq!(temporary_report_count(&fixture.root), 0);
        let bytes = fs::read(fixture.report_path()).expect("read committed report bytes");
        assert_eq!(
            protocol
                .complete(&proof, failed_startup_completion())
                .expect("identical completion replays committed warning"),
            response
        );
        assert_eq!(
            fs::read(fixture.report_path()).expect("read report after replay"),
            bytes
        );
        assert_eq!(temporary_report_count(&fixture.root), 0);
    }

    #[test]
    fn smoke_pre_commit_failure_preserves_report_and_state_for_retry() {
        let fixture = TestFixture::new();
        let old = b"{\"generation\":\"old\"}\n";
        fs::write(fixture.report_path(), old).expect("write old report");
        let protocol = SmokeProtocol::from_environment_with_replacer(
            &fixture.environment("pre-commit-retry-token"),
            &fixture.root,
            Arc::new(FailOnceReplacer(AtomicBool::new(false))),
        );
        let proof = protocol
            .plan()
            .session_proof
            .expect("active smoke session proof");
        let request = failed_startup_completion();

        assert_eq!(
            protocol
                .complete(&proof, request.clone())
                .expect_err("first replacement fails before commit"),
            SmokeError::rejected()
        );
        assert_eq!(
            fs::read(fixture.report_path()).expect("read old report"),
            old
        );
        assert_eq!(temporary_report_count(&fixture.root), 0);
        assert_eq!(
            protocol
                .complete(&proof, request)
                .expect("pre-commit failure leaves protocol retryable")
                .status,
            SmokeUpdateStatus::Completed
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_path_identity_does_not_collapse_unpaired_utf16() {
        use std::os::windows::ffi::OsStringExt;

        let first = PathBuf::from(OsString::from_wide(&[
            b'C' as u16,
            b':' as u16,
            b'\\' as u16,
            0xd800,
        ]));
        let second = PathBuf::from(OsString::from_wide(&[
            b'C' as u16,
            b':' as u16,
            b'\\' as u16,
            0xd801,
        ]));

        assert_ne!(windows_path_key(&first), windows_path_key(&second));
    }

    #[cfg(windows)]
    #[test]
    fn windows_rename_buffer_layout_is_aligned_and_checked() {
        use windows_sys::Win32::Storage::FileSystem::FILE_RENAME_INFO;

        let (total_bytes, name_bytes, api_bytes, storage_units) =
            windows_rename_buffer_layout(3).expect("small rename buffer layout");
        assert_eq!(name_bytes, 6);
        assert_eq!(
            total_bytes,
            std::mem::offset_of!(FILE_RENAME_INFO, FileName) + name_bytes as usize
        );
        assert!(
            storage_units * std::mem::size_of::<FILE_RENAME_INFO>() >= api_bytes as usize,
            "aligned storage covers the checked Win32 ABI length"
        );
        assert_eq!(
            api_bytes as usize,
            std::mem::size_of::<FILE_RENAME_INFO>() + name_bytes as usize
        );
        assert!(windows_rename_buffer_layout(usize::MAX).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn windows_replace_retry_does_not_repeat_non_competition_errors() {
        use windows_sys::Win32::Foundation::ERROR_INVALID_PARAMETER;

        let mut calls = 0;
        let error = retry_windows_replace_until(
            std::time::Instant::now() + WINDOWS_REPLACE_RETRY_LIMIT,
            || {
                calls += 1;
                Err(io::Error::from_raw_os_error(ERROR_INVALID_PARAMETER as i32))
            },
        )
        .expect_err("invalid parameter is not transient reader competition");

        assert_eq!(error.raw_os_error(), Some(ERROR_INVALID_PARAMETER as i32));
        assert_eq!(calls, 1);
    }

    #[derive(Debug)]
    struct FailingReplacer;

    impl ReportReplacer for FailingReplacer {
        fn replace(
            &self,
            _temporary: &mut TemporaryReport,
            _target: &ReportTarget,
        ) -> io::Result<()> {
            Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "injected static replacement failure",
            ))
        }
    }

    #[derive(Debug)]
    struct SyncFailingReplacer;

    impl ReportReplacer for SyncFailingReplacer {
        fn replace(
            &self,
            temporary: &mut TemporaryReport,
            target: &ReportTarget,
        ) -> io::Result<()> {
            SystemReplacer.replace(temporary, target)
        }

        fn sync_parent(&self, _target: &ReportTarget) -> io::Result<()> {
            Err(io::Error::other("injected post-commit sync failure"))
        }
    }

    #[derive(Debug)]
    struct FailOnceReplacer(AtomicBool);

    impl ReportReplacer for FailOnceReplacer {
        fn replace(
            &self,
            temporary: &mut TemporaryReport,
            target: &ReportTarget,
        ) -> io::Result<()> {
            if !self.0.swap(true, Ordering::SeqCst) {
                Err(io::Error::other("injected pre-commit replacement failure"))
            } else {
                SystemReplacer.replace(temporary, target)
            }
        }
    }

    #[derive(Debug)]
    struct FailOnceCountingReplacer {
        failed: AtomicBool,
        replacements: Arc<AtomicUsize>,
    }

    impl ReportReplacer for FailOnceCountingReplacer {
        fn replace(
            &self,
            temporary: &mut TemporaryReport,
            target: &ReportTarget,
        ) -> io::Result<()> {
            self.replacements.fetch_add(1, Ordering::SeqCst);
            if !self.failed.swap(true, Ordering::SeqCst) {
                Err(io::Error::other("injected progress pre-commit failure"))
            } else {
                SystemReplacer.replace(temporary, target)
            }
        }
    }

    #[derive(Debug)]
    struct CountingSyncFailingReplacer(Arc<AtomicUsize>);

    impl ReportReplacer for CountingSyncFailingReplacer {
        fn replace(
            &self,
            temporary: &mut TemporaryReport,
            target: &ReportTarget,
        ) -> io::Result<()> {
            self.0.fetch_add(1, Ordering::SeqCst);
            SystemReplacer.replace(temporary, target)
        }

        fn sync_parent(&self, _target: &ReportTarget) -> io::Result<()> {
            Err(io::Error::other(
                "injected progress post-commit sync failure",
            ))
        }
    }

    struct TestFixture {
        root: PathBuf,
    }

    fn failed_startup_completion() -> CompleteRequest {
        CompleteRequest {
            status: SmokeTerminalStatus::Failed,
            failure_phase: Some(FailurePhase::Startup),
            duration_ms: 0,
            diagnostic: SmokeDiagnostic::catalog("startup-failed"),
        }
    }

    impl TestFixture {
        fn new() -> Self {
            let root =
                std::env::temp_dir().join(format!("ride-smoke-unit-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&root).expect("create unit smoke root");
            Self { root }
        }

        fn report_path(&self) -> PathBuf {
            dunce::canonicalize(&self.root)
                .expect("canonical unit root")
                .join("report.json")
        }

        fn environment(&self, token: &str) -> BTreeMap<OsString, OsString> {
            let spec_path = self.root.join("spec.json");
            let spec = json!({
                "schema": SPEC_SCHEMA,
                "version": PROTOCOL_VERSION,
                "scenario": "critical-empty",
                "profile": "tauri-critical",
                "workspace": ".",
                "files": [],
                "actions": [
                    SmokeAction::TerminalSentinel,
                    SmokeAction::PackagedPluginCommand,
                ],
                "tokenSha256": sha256(token.as_bytes()),
                "actionTimeoutMs": 30_000
            });
            fs::write(
                &spec_path,
                serde_json::to_vec(&spec).expect("serialize unit spec"),
            )
            .expect("write unit spec");
            BTreeMap::from([
                (
                    OsString::from(SPEC_ENV),
                    dunce::canonicalize(spec_path)
                        .expect("canonical unit spec")
                        .into_os_string(),
                ),
                (
                    OsString::from(REPORT_ENV),
                    self.report_path().into_os_string(),
                ),
                (OsString::from(TOKEN_ENV), OsString::from(token)),
            ])
        }

        fn codex_environment(&self, token: &str) -> BTreeMap<OsString, OsString> {
            let spec_path = self.root.join("codex-spec.json");
            let spec = json!({
                "schema": SPEC_SCHEMA,
                "version": PROTOCOL_VERSION,
                "scenario": "codex",
                "profile": "tauri-critical",
                "workspace": ".",
                "files": [],
                "actions": SmokeAction::CODEX_ALL,
                "tokenSha256": sha256(token.as_bytes()),
                "actionTimeoutMs": 30_000
            });
            fs::write(
                &spec_path,
                serde_json::to_vec(&spec).expect("serialize Codex unit spec"),
            )
            .expect("write Codex unit spec");
            BTreeMap::from([
                (
                    OsString::from(SPEC_ENV),
                    dunce::canonicalize(spec_path)
                        .expect("canonical Codex unit spec")
                        .into_os_string(),
                ),
                (
                    OsString::from(REPORT_ENV),
                    self.report_path().into_os_string(),
                ),
                (OsString::from(TOKEN_ENV), OsString::from(token)),
            ])
        }

        fn backend_retry_environment(&self, token: &str) -> BTreeMap<OsString, OsString> {
            let spec_path = self.root.join("backend-retry-spec.json");
            let spec = json!({
                "schema": SPEC_SCHEMA,
                "version": PROTOCOL_VERSION,
                "scenario": "backend-retry",
                "profile": "tauri-critical",
                "workspace": ".",
                "files": [],
                "actions": [SmokeAction::BackendRetry],
                "tokenSha256": sha256(token.as_bytes()),
                "actionTimeoutMs": 30_000
            });
            fs::write(
                &spec_path,
                serde_json::to_vec(&spec).expect("serialize backend retry unit spec"),
            )
            .expect("write backend retry unit spec");
            BTreeMap::from([
                (
                    OsString::from(SPEC_ENV),
                    dunce::canonicalize(spec_path)
                        .expect("canonical backend retry unit spec")
                        .into_os_string(),
                ),
                (
                    OsString::from(REPORT_ENV),
                    self.report_path().into_os_string(),
                ),
                (OsString::from(TOKEN_ENV), OsString::from(token)),
            ])
        }
    }

    impl Drop for TestFixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn temporary_report_count(parent: &Path) -> usize {
        fs::read_dir(parent)
            .expect("list unit report directory")
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .count()
    }
}
