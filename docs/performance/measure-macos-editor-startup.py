"""Compare two packaged R-IDE executables, including time before the Rust entry point."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time


READY_MESSAGE = b"Frontend application startup sequence completed (async work may still be pending)"


def measure(binary, directory, launch_paths=(), diagnostics=False):
    if not launch_paths:
        source = directory / "sample.R"
        source.write_text("# Startup measurement\nx <- 1\n", encoding="utf-8")
        launch_paths = (source,)
    report = directory / "startup.json"
    diagnostic_report = directory / "diagnostic.json"
    log = directory / "sidecar.log"
    env = dict(os.environ, RIDE_CONFIG_DIR=str(directory / "config"),
               RIDE_STARTUP_REPORT=str(report), RUST_LOG="ride_tauri::sidecar=info")
    env.pop("RIDE_STARTUP_DIAGNOSTIC_REPORT", None)
    if diagnostics:
        env["RIDE_STARTUP_DIAGNOSTIC_REPORT"] = str(diagnostic_report)
    observed = {}
    with log.open("wb") as output, log.open("rb") as reader:
        start = time.monotonic_ns()
        process = subprocess.Popen([binary, *launch_paths], env=env, stdout=subprocess.DEVNULL,
                                   stderr=output, start_new_session=True)
        try:
            tail = b""
            while time.monotonic_ns() - start < 30_000_000_000:
                if process.poll() is not None:
                    raise RuntimeError(f"The desktop process exited with status {process.returncode}")
                if report.exists():
                    data = json.loads(report.read_bytes())
                    if data["pid"] != process.pid or data["startupMode"] != "rust-gateway":
                        raise RuntimeError("Unexpected desktop process or startup mode")
                    now = (time.monotonic_ns() - start) // 1_000_000
                    for name, value in data["milestones"].items():
                        if value is not None:
                            observed.setdefault(name, now)
                tail += reader.read()
                if READY_MESSAGE in tail:
                    observed.setdefault("workbench_ready", (time.monotonic_ns() - start) // 1_000_000)
                tail = tail[-len(READY_MESSAGE):]
                required = ("target_file_opened", "workbench_ready", "plugins_ready")
                if all(key in observed for key in required):
                    observed["complete"] = max(observed[key] for key in required)
                    result = {"externalMs": observed, "appMs": data["milestones"], "rustPhasesMs": data["rustPhases"]}
                    if diagnostics:
                        diagnostic = json.loads(diagnostic_report.read_bytes()) if diagnostic_report.exists() else {}
                        phases = diagnostic.get("phases", {})
                        if phases.get("target_milestone_requested") is None:
                            time.sleep(0.005)
                            continue
                        if diagnostic.get("pid") != process.pid:
                            raise RuntimeError("Unexpected diagnostic reporter")
                        result["diagnosticPhasesMs"] = phases
                    return result
                time.sleep(0.005)
            raise TimeoutError(f"Missing startup milestones, observed {list(observed)}")
        finally:
            if process.poll() is None:
                process.terminate()  # R-IDE's shutdown handler also stops the owned backend.
                process.wait(timeout=15)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--pairs", type=int, default=10)
    parser.add_argument("--project", type=Path, help="Use the same existing workspace for every run")
    parser.add_argument("--file", type=Path, help="File relative to --project, opened in the real editor")
    parser.add_argument("--diagnostics", action="store_true", help="Record detailed phases in a separate campaign")
    args = parser.parse_args()
    if sys.platform != "darwin" or args.pairs < 1:
        parser.error("Use macOS and at least one pair.")
    if (args.project is None) != (args.file is None):
        parser.error("Pass --project and --file together.")
    launch_paths = ()
    if args.project is not None:
        project = args.project.resolve()
        source = (project / args.file).resolve()
        if not project.is_dir() or not source.is_file() or not source.is_relative_to(project):
            parser.error("--file must resolve to an existing file within --project.")
        launch_paths = (project, source)
    if subprocess.run(["pgrep", "-x", "ride-tauri"], stdout=subprocess.DEVNULL).returncode == 0:
        parser.error("Close the running R-IDE instance before measuring new desktop processes.")
    binaries = {"baseline": args.baseline.resolve(strict=True), "candidate": args.candidate.resolve(strict=True)}
    results = []
    for pair in range(args.pairs + 1):
        # Pair zero records the first observed launch of each binary separately.
        order = ("baseline", "candidate") if pair % 2 == 0 else ("candidate", "baseline")
        for version in order:
            with tempfile.TemporaryDirectory(prefix="ride-startup-check-") as temp:
                row = measure(binaries[version], Path(temp).resolve(), launch_paths, args.diagnostics)
            results.append(dict(pair=pair, version=version, **row))
            print(pair, version, row["externalMs"]["target_file_opened"], row["externalMs"]["complete"], flush=True)
    args.output.write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
