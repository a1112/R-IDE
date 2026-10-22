# Codex JSONL buffer allocation reduction

## Change

Remove the final redundant output copy in `RideCodexJsonlFramer`.
Input segments are already copied into owned buffers. A single segment can
transfer that buffer to the result; multiple segments use the owned result of
`Buffer.concat`. Clearing the internal array does not mutate either output.
CRLF trimming retains at most one extra byte. Input mutation, subsequent pushes,
and mutations of another returned line cannot change the output.

No message limit, plugin, cache policy, or runtime feature was disabled.

## Local measurement

macOS arm64, Node 22.23.2. Baseline: compiled framer from commit `52c55ca`.
Candidate: the same module with the redundant copy removed.
Each round frames 1,000 messages with 262,143 payload bytes followed by LF.
Nine rounds alternate baseline/candidate order after warmup, with GC before
each round. Allocation accounting is performed separately from timing by
counting bytes copied by `Buffer.from(Uint8Array)` and `Buffer.concat`.

| Input | Copied bytes/message before → after | Median time before → after |
| --- | ---: | ---: |
| One chunk | 524,286 → 262,143 (-50%) | 15.98 → 10.15 ms (-36.5%) |
| Two equal chunks | 786,429 → 524,286 (-33.3%) | 21.63 → 16.19 ms (-25.2%) |

These are buffer-copy allocation and module throughput measurements, not
whole-IDE RSS or end-to-end interaction measurements. They do not establish
an idle-memory reduction or a performance guarantee across all workloads.

## Validation

- Codex extension build passed.
- Codex extension suite: 816 passed, no failures (TMPDIR=/private/tmp).
- Added output-ownership regression coverage for complete and fragmented CRLF
  messages, input mutation, subsequent pushes, and independently mutable lines.
- Full Tauri resource rebuild was attempted but its provenance gate requires
  a clean committed source tree. At measurement time the optimization was uncommitted. The subsequent source
  review does not establish deployment into a newly built desktop application.
