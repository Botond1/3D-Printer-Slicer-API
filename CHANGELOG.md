# Changelog

All notable changes to this project are documented in this file.

## v3.11.0 (2026-12-07, speed release — NOT DEPLOYED at the time of writing)

**generation changes.** Two of the 23 hashed processing files changed (`mesh2stl.py`, `services/slice/input-processing.js`), so the Bambu `measurement_generation` moves from `363ba36daac0ecd8eb78d8c7f6c53c2a6d97c4d52cba0c4ca73503c3b5f1dda3` to `d3a9af1e49fd8dbc57f63c647a2df2e318087c18d0d3afb239ebfdf342e992ee` (`processing_sha256` `c15de2a3f5346e06167665aa1ed3a23494e10e1631f057c9cde482c0c712a659` → `d05d82f368a2fcbdfe6ff03a97bca206b33675999c9d5ce99e33f0a3231dd62b`). Every catalogue row carries the generation, so both `catalogue_sha256` values move with it; no other catalogue field changes. A consumer that pins the generation re-prices its open quotes once. The goldens moved with the release (`tests/golden/generation-inputs-3.11.0.json`, `tests/golden/catalogue-3.11.0.json`); the CI gate admits a moved golden only with this paragraph.

### Why
A 3MF upload with one large mesh part spent minutes in the converter's XML parse before a slice of a few seconds: on the live service a 3MF took 255 s in the scope pass and 255 s in the conversion before a 5.7 s slice. While the 3.10.0 small-model fast lane ran beside full normal slots, `/ready` and `/health` answered 503 and the reverse proxy dropped the only backend (94 answers of 503 on the live service; the lane is switched off there by `SLICE_FAST_LANE=off`).

### Changed
- **3MF parse in linear time** (`mesh2stl.py`, hashed). The streaming parse clears every `<vertex>` and `<triangle>` element after reading it, as before, and now also detaches the already-read siblings before it from their parent; they stayed attached and the parse slowed down with their number. Nothing reads a detached element again. A model part whose root element itself is a vertex or triangle (no parent) is left as it was. Every answer equals the 3.10.0 answer: the scope (`unit`, `object_count`, `instance_count`, `triangle_count`), the vertex and face bytes of the flattened mesh, the exported STL bytes and every refusal (class and message). `tests/unit/python/reference/mesh2stl_3_10_0.py` is the 3.10.0 converter byte for byte and `tests/unit/python/test_mesh2stl_three_mf_linear.py` compares both on 34 synthetic archives (single object, several objects, instances, nested components, production-extension parts, units, refusals and edge cases), in both parse modes, through the inspection's scope pass and through the STL export. "Identical answers" holds for the inputs 3.10.0 finished: a 3MF that ran into the helper timeout or out of memory in 3.10.0 may now be answered. A 200 978-triangle part took 35.6 s (scope pass) and 36.2 s (with geometry) on 3.10.0 and takes 1.2 s and 1.8 s now (one Windows workstation); a 500 000-triangle part takes 3.8 s and 6.0 s. Real models: in the production 3.10.0 image (Python 3.12.3, lxml 6.1.2, libxml2 2.14.6; isolated container, no network, 2 CPUs) `scripts/compare-3mf-parse-corpus.py` over 243 real 3MF files of up to 4 MB gave 243 identical answers in both modes (4 of them the same refusal on both sides), 0 mismatches and 0 timeouts; the 3.10.0 converter took 648 s in total, the 3.11.0 one 93 s, and the command-line STL export of 40 sampled files is byte-identical (40/40). A supplementary Windows run over all 347 files (including large ones the 3.10.0 converter does not finish in 120 s) had reached 137 of 347 at the time of writing: 114 identical, 0 mismatches, 23 where only the 3.10.0 converter ran past 120 s (the 3.11.0 converter answered those 23 in 677.9 s together).
- **Readiness while the fast lane runs** (`readiness.service.js`, not hashed). The queue probe admits `maxConcurrent + 1` active jobs exactly while the lane's job runs (`fastLaneActive`, non-enumerable as before), and `maxConcurrent` otherwise. The scheduler never runs more than one lane job (`tests/unit/js/readiness-fast-lane.test.js`). The serialized queue status is unchanged.
- **No second Python start for a known reference-pose mismatch** (`input-processing.js`, hashed). When both the submitted file and Bambu's exported reference pose are binary STLs whose headers declare different triangle counts, the service decides the refusal itself (the rule of `orient.py`'s `_binary_stl_triangle_count`: count at bytes 80..84, file size 84 + 50 × count), emits the same `orientation.reference_fallback` event (`error_code` `ORIENTATION_REFERENCE_MISMATCH`, same fields) and runs the stable-pose heuristic once. Before, `orient.py` started, refused the reference from the same headers and the heuristic ran in a second start. The pose, metadata, receipt, price and response are the same; what an observer sees differently is listed under "Behaviour that does change". An ASCII or unreadable file and equal counts take the 3.10.0 path unchanged; `orient.py` keeps its own check.
- **Python helper fork server (`PYTHON_HELPER_ZYGOTE`, default `off`; no hashed file).** With `PYTHON_HELPER_ZYGOTE=on` on Linux, the slicer starts one Python process (`app/helper_zygote.py`). It preloads the helpers' heavy modules (numpy, trimesh, scipy.sparse, networkx, lxml and the standard modules they import), freezes the GC and forks a fresh helper per call, so `inspect_mesh.py`, `mesh2stl.py`, `orient.py` and `scale_model.py` no longer pay the import cost on each call (in the production image a helper start on a 684-byte STL takes 648 ms directly and 26 ms forked; on a 4 MB STL 799 ms and 121 ms; the output is byte-identical). `cad2stl.py` and `render_preview.py` are never served; they always spawn directly, with no event. The helper scripts and their arguments are unchanged. A served helper runs in its own session and process group, with the caller's stdin, stdout and stderr, environment digest and timeouts. Its exit code or signal reaches Node through a per-helper waiter, which reaps the helper only after Node acknowledges the status, so the PID cannot be reused while Node still signals it. The kill, quarantine and OOM semantics of a direct spawn are kept. A helper group that does not settle after a lost helper is quarantined and counted in the native quarantine metric. Before it serves, the zygote's process-wide state (subnormal float handling, locale, signal dispositions, interpreter flags, recursion limit) is compared with a fresh interpreter's, any byte it printed while importing refuses it, and its boot environment digest must equal the one each call would get. Any doubt sends the call to an ordinary direct spawn. The fallback reasons are `invalid_setting`, `unsupported_platform`, `starting`, `unavailable`, `start_failed`, `ready_timeout`, `import_output`, `threads`, `open_fds`, `restart_limit`, `stopped`, `env_mismatch`, `launch_timeout`, `refused`, `protocol`, `write_failed`, `state_mismatch`, `state_probe_failed` and `request_too_large` (a request line over 1 MiB; the zygote refuses such a line and keeps serving). Each fallback is logged at most once per reason every 10 minutes, with a `count`. After a disable, the first reason is kept and later lines say `unavailable` with `disabled_reason`. The zygote restarts at most 3 times, and the count resets after 10 minutes ready. With the switch on, `/operations/readiness` shows `helperZygote` (mode, state, pid, rss_bytes, restarts, launches_served, in_flight_launches, fallbacks per reason, disabled_reason, disabled_at); it is advisory and never changes `ready`. With the switch off the key is absent and that body is 3.10.0's key for key. The Linux-only proof (`node --test tests/zygote/helper-zygote-linux.test.js`: 23 tests, real helpers byte for byte, timeouts, aborts, a killed or stopped zygote, a BLAS product eight at once) runs inside the service image, not in the source CI. Known properties: a served helper inherits the zygote's Python hash seed (one per zygote life, not one per call), the modules of the preload list are already in `sys.modules` when the helper starts, and a fallback can add up to the launch budget (3 s plus one grace period) before the direct spawn.

### Unchanged
- No new `errorCode`, status, receipt field or catalogue field other than the generation. No change to authentication, rate limiting, archive admission, the export contract or the fast lane's admission. No dependency changes. With `PYTHON_HELPER_ZYGOTE` unset or `off`, every helper is spawned exactly as in 3.10.0.
- One new event name, `runtime.helper_zygote` (outcomes `started` / `fallback` / `restarting`), and three new event keys, `via`, `threads` and `disabled_reason`: `started` carries `bytes` and `threads`; `native.completed` and `native.failure_detail` carry `via: "zygote"` only for a served helper. An invalid `PYTHON_HELPER_ZYGOTE` value is reported once at start as a fallback `invalid_setting` and the switch stays off.

### Behaviour that does change, plainly
- With `SLICE_FAST_LANE` on, `/ready` and `/health` stay 200 while the lane's job runs beside full normal slots.
- On a mismatch decided from the two binary headers (no price or response changes):
  - the refused helper run does not happen, so its `native.started` / `native.completed` pair is not logged, including the `outcome: failure` completion with its exit facts and `stderr_tail`;
  - the native failure counter on `/metrics` no longer counts that refused run;
  - where 3.10.0's refused first run timed out, overflowed its output or was killed (or could not start) before Python reached its own check, `orientation.reference_fallback` carried `ORIENTATION_REFERENCE_TIMEOUT`, `ORIENTATION_REFERENCE_OUTPUT_OVERFLOW` or `ORIENTATION_REFERENCE_UNAVAILABLE`; it now reads `ORIENTATION_REFERENCE_MISMATCH`. The heuristic run that follows is unchanged (in a broken Python runtime it fails as before, and the pose is the submitted one either way).

## v3.10.0 (2026-11-16, speed release — NOT DEPLOYED at the time of writing)

**generation changes.** Five of the 23 hashed processing files changed (`inspect_mesh.py`, `orient.py`, `services/slice/bambu-source.js`, `services/slice/bambu-receipt.js`, `services/slice/pipeline.js`), so the Bambu `measurement_generation` moves from `0af5bd3e2fb980f41e754064b7f869038500f1523bbbb48a5d00b406aa394e27` to `363ba36daac0ecd8eb78d8c7f6c53c2a6d97c4d52cba0c4ca73503c3b5f1dda3` (`processing_sha256` `c15de2a3f5346e06167665aa1ed3a23494e10e1631f057c9cde482c0c712a659`). Every catalogue row carries the generation, so both `catalogue_sha256` values move with it; no other catalogue field changes. A consumer that pins the generation re-prices its open quotes once. The goldens moved with the release (`tests/golden/generation-inputs-3.10.0.json`, `tests/golden/catalogue-3.10.0.json`); the CI gate admits a moved golden only with this paragraph.

### Why
A slice job ran seven child processes, three of them the same single-threaded mesh inspection (source, oriented, final). On large or open meshes those three dominated: a 578 000-triangle open STL took 214 s, 131 s of it in the inspections and 33 s in the stable-pose heuristic. A 280-triangle model waited 174 s behind two such jobs.

### Changed
- **Mesh inspection in linear time** (`inspect_mesh.py`). Exact vertex indexing and duplicate detection are one stable lexicographic sort each (the labels of `numpy.unique(axis=0)`, without sorting structured rows); edge uses, shells (`scipy.sparse.csgraph`) and per-shell closedness come from edge-use counts per shell label instead of one `Trimesh` per shell; the volume is trimesh's own divergence integral summed the same way; trimesh's `fix_normals(multibody=True)` decisions (its own breadth-first walk decides the kept side of an open shell) are computed for all triangles at once. **Every field equals the 3.9.0 answer exactly**, the volume and dimensions to the last bit: `tests/unit/python/reference/inspect_mesh_3_9_0.py` is the 3.9.0 helper byte for byte and `tests/unit/python/test_inspect_mesh_linear.py` compares both.
- **One full inspection per request where that is provable** (`bambu-source.js`, `pipeline.js`, `bambu-receipt.js`). The inspection now also reports `topology_sha256`: the kept triangles with every corner named by the file position where its coordinates first appear. A rigid motion or scale that keeps distinct corners distinct and the triangle order intact gives the same digest, and nothing else does. The oriented, scaled and final inspections receive the source inspection (`--prior`); when the file's own digest equals the source's and the source is a closed, consistently wound solid, the watertight, winding, shell and open-edge facts are taken from it. **Always measured on the file itself**, also on the final priced mesh: the exact indexing, both dropped-triangle counts, the triangle count, the dimensions and the volume. Any other case (an open or inconsistently wound surface, a digest that differs because a motion merged corners) is inspected in full, as before. The receipt's schema and fields are unchanged.
- **No stable-pose heuristic above 300 000 triangles** (`orient.py`, `HEURISTIC_MAX_TRIANGLES`). The heuristic ran only when the engine's own pose was unavailable or was refused as not this mesh (`ORIENTATION_REFERENCE_MISMATCH`). Above the threshold the submitted pose is kept and reported as `fallback_unmodified` with the existing `ORIENTATION_FALLBACK` warning, exactly as when the heuristic itself fails or times out. At or below 300 000 triangles nothing changes. A reference pose with another triangle count is refused from the two STL headers before any mesh is loaded (same marker, same exit code).
- **Small-model fast lane** (`fast-lane.js`, `queue-scheduler.js`; not hashed). An upload whose name ends in `.stl` and whose size is at most 2 500 084 bytes (a binary STL of 50 000 triangles) may start while every normal slot is busy, at most one such job at a time and never during a solo hold. Normal jobs keep `MAX_CONCURRENT_SLICES` and their order; a small job takes a free normal slot like any job. `SLICE_FAST_LANE=off` removes the lane, `SLICE_FAST_LANE_MAX_BYTES` (84 … 16 777 216) moves the limit. `GET /capabilities` gains `fast_lane {enabled, max_upload_bytes, formats, max_concurrent}` and `service_version` `3.10.0`; one `queue.fast_lane` event per lane start.
- **Logs.** `native.started` / `native.completed` carry `extra.native_kind` (`inspect_mesh`, `inspect_mesh_3mf_scope`, `orient`, `scale_model`, `mesh2stl`, `cad2stl`, `engine_reference_pose`, `engine`); one `slice.model_inspected` event per Bambu job carries the kept triangle count.

### Unchanged
- No new `errorCode`, no changed status, no new or changed receipt field, no change to authentication, the key ring, rate limiting, archive admission or the export contract. A model at or below 300 000 triangles, and any model whose engine pose is usable, gets the same pose, print time, grams, dimensions and receipt geometry as on 3.9.0.
- No dependency changes (`scipy` and `networkx` were already pinned).

### Behaviour that does change, plainly
- A mesh above 300 000 triangles whose engine pose cannot be used is now priced in the submitted pose. On 3.9.0 it was priced in the heuristic's pose when the heuristic finished inside its 60 s budget, and in the submitted pose when it did not.

### Operations
- `ops/hostinger/cutover/deploy-310.sh` (`capture`, `checks <generation>`, `deploy <ref> <sha> <generation>`, `rollback`): only `SLICER_API_IMAGE` changes; the post-checks require the new generation on every Bambu row and in the receipts, every other catalogue field and every identity object and priced fact of the control slices equal to the capture, the active and the previous key answering `/capabilities`, and the new log lines.

## Unreleased (operations and CI only; no image or application change)

### Fixed
- **[ops]** `ops/hostinger/cutover/deploy-390.sh` post-checks read only what the service and the host really produce. The first live cutover attempt of 2026-11-11 rolled itself back on two false failures: the tuning comparison listed `NODE_ENV`, which comes from the image's `ENV` and is not in the service env file, and the control-slice comparison read `technical_receipt.effective_profile_sha256`, `.configuration_sha256` and `.model_transform`, paths no answer carries (they are `technical_receipt.profiles.effective_profile_sha256`, `.applied.configuration_sha256`, `.geometry.model_transform` and the top-level `model_transform`). `IDENTITY_PATHS` now names the real objects (`measurement_generation`, `source`, `engine`, `profiles`, `applied`, `geometry`, `scope`, `identity`, `model_transform`). Also: the `auth.slot_summary` check reads the log to a file first (`docker logs | grep -q` under `pipefail` failed on a long log when grep stopped at the match and `docker logs` died of SIGPIPE); the Traefik step's health-check count no longer ends a clean run before `PASS` (`grep -c` exits 1 on a count of 0); deploy refuses before writing anything when the capture lacks `models/cube.stl` or `models/block.stl` (the post-check slices them only after the restart).
- **[ci]** The signed publication's last bookkeeping step ("Require the exact bounded publication evidence set") refused the 3.9.0 run although the image was pushed, attested and verified: it admitted `grype.yaml` only as an empty file, while `ops/security/grype-ignore.yaml` now renders two expiring entries into it. `grype.yaml` is admitted when empty or byte-equal to what `tests/golden/grype-ignore-policy.js` renders from the candidate's `ops/security/grype-ignore.yaml` (recomputed in the step, at most 16 KiB); `syft.yaml` stays empty.

### Added
- **[ops]** `ops/hostinger/cutover/rehearse-checks.sh`: deploy-390.sh's own post-checks (its sourced helpers and `IDENTITY_PATHS`) against real answers before a cutover. The tuning comparison runs on the live container (inspect only), the control slices, catalogue bodies, `/ready` polls and the `auth.slot_summary` read run on the private container and are compared with the step-2 capture. There is no `--execute`: nothing is written outside a new rehearsal dir.
- **[test]** `tests/unit/js/deploy-390-dry-run.test.js` builds every compared answer from the recorded 3.8.3 skeleton (`tests/contract/live-plugin-29a4a1c7/skeleton-3.8.3.json`, `tests/unit/js/fixtures/deploy-390-real-answer.js`), fails when an `IDENTITY_PATHS` entry is missing from it or when the tuning list names anything other than the service env pins (or a name the image or compose sets), and runs a full `--execute deploy` through every post-check on a fake `docker` whose container env is the image's `ENV` plus the service env file. `tests/unit/js/publication-grype-config-boundary.test.js` runs the publication step's own script against an evidence dir.

## v3.9.0 (2026-11-11, DEPLOYED 2026-11-11 17:37 UTC)

### Deployment
- Live on the Slicer VPS since **2026-11-11 17:37 UTC**: `ghcr.io/botond1/3d-printer-slicer-api@sha256:f4aafd5c14f3e149f71e8f7736aedb05451477dde31cbd54895576372e94c50b`, source `abe899791d69618ba29e75dfb32501d4b8d2c776`. Bambu `measurement_generation` `0af5bd3e2fb980f41e754064b7f869038500f1523bbbb48a5d00b406aa394e27`, unchanged. Key ring in `principals` mode, the former shared key as `SLICE_SERVICE_WOOCOMMERCE_API_KEY_PREVIOUS`. Live env `ARTIFACT_TTL_MS=3600000`, `MAX_UPLOAD_BYTES=125829120`, `EXPORT_ROUTE_ENABLED=true`.
- Rollback to 3.8.3: `bash /opt/rocket3d/slicer-api-abe899791d69618ba29e75dfb32501d4b8d2c776/ops/hostinger/cutover/deploy-390.sh --execute rollback ghcr.io/botond1/3d-printer-slicer-api@sha256:f4aafd5c14f3e149f71e8f7736aedb05451477dde31cbd54895576372e94c50b abe899791d69618ba29e75dfb32501d4b8d2c776 --backup /root/r3d-390-control-20261111/env-backup-<ts>` (the backup dir the deploy's PASS line names; both env files back, the key-ring move re-applied).
- **Traefik public path allowlist** (`deploy-390.sh --execute traefik`, §8 step 5): applied on 2026-11-11 18:04 UTC (T-TRF 40 cases x 3 source addresses, 0 failures; 60 s watch clean with 4 shop requests; restore = `deploy-390.sh --execute traefik-watch --orig /root/r3d-390-control-20261111/traefik/slicer-api.yml.<ts>.orig --seconds 0`).
- CI lessons of the day: hosted runners could not resolve `*.ubuntu.com` inside the image build, so the build gets the Ubuntu package hosts explicitly (`add-hosts`, system resolver, else 1.1.1.1); the runner image's containerd image store broke the publication's identity checks, so the publication job switches the runner to the classic Docker image store before the gate; the publication's recovery mode accepts only `candidate_sha` = the current `main` HEAD.
- Pending: the host hardening script (`ops/hostinger/host-hardening/`) is prepared, not run; the staging key (`ops/hostinger/keyring/provision-staging-key.sh`) is not provisioned; the apt ignore entries of `ops/security/grype-ignore.yaml` expire on 2026-12-31 (a base-image refresh release must land before); the required status checks of `main` are not set.

Specification: `docs/release/3.9.0-specification.md`. Everything below is opt-in or additive for the live plugin: every request it sends today gets the byte-identical answer of 3.8.3 apart from per-request ids and timestamps, a slice receipt's `artifact.retention_seconds` (it reads `ARTIFACT_TTL_MS / 1000`, 3600 at the live value) and two extra top-level keys on archive refusals.

### Unchanged
- **No generation change.** The Bambu `measurement_generation` inputs are byte-identical to 3.8.3: `node scripts/check-generation-inputs.js dbc539e` reports only `bambu-generation.js CHANGED (allowed hunks only)` (the new `assertBambuBuildCurrent` body and one marked block after `module.exports`), every one of the 23 processing files, `configs/bambu`, the `Dockerfile`, `config/paths.js`, `config/constants.js` and `config/resource-policy.js` are the same blobs. Both `catalogue_sha256` values and every row identity are unchanged, so no open quote goes stale.
- `POST /bambu/slice`, `GET`/`DELETE /bambu/slice/jobs/{sj_…}`, `GET /profiles[?contract=material-v1]`, `GET /health`, `GET /pricing`: same paths, fields, statuses, codes and headers; `async_contract: 1`, deadline and result TTL unchanged. No `errorCode` reachable from `/bambu/slice` or its jobs is new (pinned by `tests/contract/live-plugin-29a4a1c7/emitted-codes.test.js`).
- No dependency changes (`package.json` / `package-lock.json` carry only the version).

### Added
- **[contract]** `GET /capabilities` (slice key, `Cache-Control: no-store`): schema `r3d-slicer-capabilities-v1` with `service_version`, `async_contract`, `measurement_generation.bambu`, `authenticated_as` (`principal`, `rotation`), `export`, `deletion` and `archive_limits`. 3.8.x answers 404 `ROUTE_NOT_FOUND`; a feature absent from the document is absent.
- **[contract]** Production-model export, opt-in (`EXPORT_ROUTE_ENABLED`, default `false`; off = every export path 404): `POST /bambu/export` (sync 200 file or `Prefer: respond-async` 202), `GET`/`DELETE /bambu/export/jobs/{ex_…}`, `GET /bambu/export/jobs/{ex_…}/file`. It re-runs the unchanged hashed pipeline up to the placed STL (no native slice, no artifact) and returns it as `stl` or `3mf` with the `X-R3D-*` headers of §2.2. New codes (export routes only): `EXPORT_FORMAT_INVALID`, `EXPORT_REQUEST_INVALID`, `EXPORT_SOURCE_MISMATCH`, `EXPORT_GEOMETRY_MISMATCH`, `EXPORT_QUEUE_FULL`, `EXPORT_WRITE_FAILED`, `EXPORT_DEADLINE_EXCEEDED`, `EXPORT_JOB_NOT_FOUND`, `EXPORT_NOT_READY`. Exports are a third queue class: they start only when no slice waits, at most one runs, they count toward neither the 24-job queue nor the 20-per-key share, and a retry-alone slice pre-empts a running export. Own per-principal bucket 6/min, burst 3. New helper `app/export_3mf.py` (stdlib only; bitwise re-read check).
- **[contract]** Archive refusals carry `archive_rule` and `archive_limit` (statuses and `errorCode` unchanged). New rule `ARCHIVE_EXPANSION_EXCEEDED` (400 `INVALID_SOURCE_GEOMETRY`): a 3MF build that expands past `MAX_3MF_EXPANDED_TRIANGLES` (50 000 000; raised from the specification's 25 000 000 because the corpus scan's maximum was 10 403 988 and the rule is default ≥ 4 × maximum), `MAX_3MF_EXPANDED_INSTANCES` (100 000) or `MAX_3MF_MODEL_OBJECTS` (100 000). A direct `.3mf` is checked before a queue place in one `worker_threads` worker, one archive at a time (beyond `MAX_SLICE_QUEUE_LENGTH` waiting: 503 `SLICE_QUEUE_FULL` with `Retry-After`), and again inside the job. Entry names with NUL are refused; a ZIP-extracted CAD file gets a random name with a lower-case extension. A 3MF or ZIP whose end record and central directory disagree (a central record past the declared count, a second directory named by the size instead of the offset, a ZIP64 record not directly before its locator or a classic field that is neither its sentinel nor the ZIP64 value) is refused as 400 `INVALID_SOURCE_ARCHIVE` `ARCHIVE_UNREADABLE` before any helper runs: yauzl reads `entryCount` records from the offset, Python's `zipfile` reads `size` bytes ending at the end record, so such an archive could hand the converter a part the Node checks never saw.
- **[security]** Optional third slice principal `staging` (`SLICE_SERVICE_STAGING_API_KEY[_PREVIOUS]`): own buckets, queue share and job owner; absent = 3.8.3.
- **[ops]** Native identity monitor (D139, `NATIVE_IDENTITY_MONITOR`, default `on`): the native files are hashed once at startup (streamed) and every `NATIVE_IDENTITY_VERIFY_INTERVAL_MS` in the background; the request-path check is a bigint `lstat` fingerprint. Only a confirmed digest change (or an unreadable native, as in 3.8.3) fails; staleness and background failures never touch `/ready` or a slice submission. `/operations/readiness` gains `advisoryReasonCodes` (`NATIVE_IDENTITY_STALE`, `NATIVE_IDENTITY_VERIFY_FAILED`, `NATIVE_IDENTITY_MONITOR_OFF`, `LEGACY_SLICE_SLOT_EXPIRED`), `nativeIdentity` and `childOomWrapper`; `NATIVE_IDENTITY_CHANGED` also joins `reasonCodes` beside `BAMBU_RUNTIME_UNAVAILABLE`. `/ready` is unchanged on the wire.
- **[ops]** Periodic artifact sweep every `ARTIFACT_SWEEP_INTERVAL_MS` (300 s, budget `ARTIFACT_SWEEP_MAX_MS`); a post-slice quota miss schedules a sweep instead of latching `RETENTION_UNSAFE`. The startup and post-slice cleanups keep 3.8.3's budgets (the server passes no `phase`).
- **[ops]** Startup purge: every marked job workspace under `input/.slice-jobs` and every export result is deleted before listen.
- **[ops]** Children run under `choom -n CHILD_OOM_SCORE_ADJ` (default 500; 0 = no wrapper) after a startup self-test; Node stays at 0. The entrypoint sets `ulimit -c 0` (soft and hard) and refuses to start otherwise.
- **[ops]** Aggregated authentication log: `auth.rejected` (first at once, then one line per minute per client IP and audience with `count`; server id `srv-<16hex>`, the caller's id as `client_request_id`, the client IP) and `auth.slot_summary` per audience, slot, rotation and client.
- **[ops]** Metrics `slicer_event_loop_delay_seconds{stat}` (60 s window; event `runtime.event_loop_stall` when the max passes 1 s), `slicer_identity_verification_seconds`, `slicer_identity_verification_failures_total{reason}`, `slicer_identity_stale`, `slicer_artifact_sweep_seconds`, `slicer_artifact_sweep_incomplete_total`, `slicer_auth_accepted_total{audience,slot,rotation}`, `slicer_auth_failure_limited_total`, `slicer_export_jobs_total{result}`, `slicer_archive_rejections_total{rule}`, `slicer_archive_preflight_wait_seconds`. Events `identity.verified|failed|stale`, `auth.slot_summary`, `auth.legacy_migration_expired`, `runtime.event_loop_stall`, `runtime.limits_unavailable`, `export.accepted|completed|deleted|preempted`; job ids `ex_<32hex>` are kept.
- **[ops]** Traefik public router allowlist (`ops/hostinger/public-routes.json`, rendered by `scripts/i12-hostinger-operator-contract.js`, which now takes an ordered list of one to four `/32` ranges and pins the health check to `/ready` 10 s / 8 s); `/admin/*`, `/operations/*`, `/health/detailed`, pricing writes, `/docs`, `/openapi.json`, `/`, `/render` and `/orca/slice` are no longer routed from the internet. `ops/hostinger/cutover/deploy-390.sh`, the T-TRF matrix, the key-ring migration tool `ops/hostinger/keyring/migrate-legacy-to-principal.py` and the prepared host-hardening script.
- **[ci]** Generation golden gate (`tests/golden/generation-inputs-3.8.3.json`, `generation-golden.test.js`), measurement configuration frozen (`measurement-config-3.8.3.json`), pip freeze and catalogue image gates, an export smoke and a `command -v choom` check in the image gate, grype `only-fixed: true` with expiring, reasoned ignore entries (`ops/security/grype-ignore.yaml`), the `R3D_REQUIRE_GEOMETRY_DEPS` Python guard, `packaging==26.3` pinned in `requirements.txt` (the version the 3.8.3 image already carries), and the live-plugin contract replay suite `tests/contract/live-plugin-29a4a1c7/`.
- **[docs]** OpenAPI `info.version` 3.9.0; the export and capabilities routes are documented.

### Changed
- **[security]** Authentication before rate limiting, on purpose reversing the 3.8.3 design comment in `rateLimit.js` (limiter first). Order on the slice routes and `/render`: `authenticateOrCharge` → the per-principal slice bucket (`principal:<slot>`, today's 30/min, burst 20) → upload; on the job routes `noStore` → `authenticateOrCharge` → the per-principal job bucket (1 200/min, burst 60). A failed authentication charges a separate per-IP bucket (`AUTH_FAILURE_RATE_LIMIT_*`, 60/min, burst 30). A request that carries `x-slicer-api-key` (even empty) always gets today's 401 body, with `Retry-After` once that bucket is spent; only a keyless request can get the 429. Wrong-key traffic no longer spends the shop's slice tokens.
- **[security]** An expired legacy slice migration no longer refuses startup; it refuses the legacy slot (today's 401) and reports `LEGACY_SLICE_SLOT_EXPIRED` on `/operations/readiness`. Malformed dates and dates more than 90 days away still refuse startup.
- **[security]** The app-level JSON and form parsers are removed; `pricing.routes.js` parses its bodies (1 MiB) after `authenticatePricing`. Slice options are multipart only.
- **[ops]** `DELETE /bambu/slice/jobs/{id}` of a completed job also deletes that job's sliced artifact and sidecar (still 204; a leased artifact is deleted when its download ends or by the next sweep).
- **[ops]** Live values at the cutover: `ARTIFACT_TTL_MS=3600000` (was 24 h), `MAX_UPLOAD_BYTES=125829120` (was 500 MiB), `SLICE_SERVICE_AUTH_MODE=principals` with the former shared key moved to `SLICE_SERVICE_WOOCOMMERCE_API_KEY_PREVIOUS`.

### Opt-in and new settings (all parsed by `app/config/release-policy.js`; invalid = startup refusal)
`NATIVE_IDENTITY_MONITOR`, `NATIVE_IDENTITY_VERIFY_INTERVAL_MS`, `NATIVE_IDENTITY_MAX_AGE_MS`, `NATIVE_IDENTITY_TIMEOUT_MS`, `ARTIFACT_SWEEP_INTERVAL_MS`, `ARTIFACT_SWEEP_MAX_MS`, `MAX_3MF_EXPANDED_TRIANGLES`, `MAX_3MF_EXPANDED_INSTANCES`, `MAX_3MF_MODEL_OBJECTS`, `AUTH_FAILURE_RATE_LIMIT_WINDOW_MS`, `AUTH_FAILURE_RATE_LIMIT_MAX_REQUESTS`, `AUTH_FAILURE_RATE_LIMIT_BURST_CAPACITY`, `CHILD_OOM_SCORE_ADJ`, `EXPORT_ROUTE_ENABLED`, `EXPORT_SYNC_DEADLINE_MS`, `EXPORT_ASYNC_DEADLINE_MS`, `EXPORT_RESULT_TTL_MS`, `EXPORT_MAX_JOBS`, `EXPORT_RATE_LIMIT_WINDOW_MS`, `EXPORT_RATE_LIMIT_MAX_REQUESTS`, `EXPORT_RATE_LIMIT_BURST_CAPACITY`; secrets `SLICE_SERVICE_STAGING_API_KEY[_PREVIOUS]` (read by `service-auth.js`).

## v3.8.3 (2026-10-26, not deployed)

### Fixed
- **[runtime]** `orient.py` has its own budget. Live on 3.8.2 (2026-10-19..26) 57 Bambu jobs had the reference pose refused (`ORIENTATION_REFERENCE_MISMATCH`) and fell back to the stable-pose heuristic. Eight of those heuristic runs never ended and held a slice slot until the shared 300 s `PYTHON_HELPER_TIMEOUT_MS` stopped them; the job then went on unrotated after 309-403 s. The likely cause is trimesh 5.1.0 `compute_stable_poses` with sigma 0: it redraws the same centre of mass until it lies strictly inside the convex hull, which for an open or inconsistently wound mesh it may never do. Every heuristic run that finished took 0.7-27 s (49 runs). The command runner now caps every run whose first argument is the resolved `orient.py` path (`resolvePythonHelper('orient.py')`) at `ORIENTATION_HELPER_TIMEOUT_MS`: default `60000`, accepted `10000..PYTHON_HELPER_TIMEOUT_MS`; an invalid, non-canonical or out-of-range value (one above the helper budget included) falls back to the default, which is itself capped at the helper budget; a value equal to the helper budget restores 3.8.2. A run past the budget ends exactly as before, only sooner: `native.completed` `timeout`, `orientation.fallback` `ORIENTATION_HELPER_TIMEOUT`, `orientation_outcome: fallback_unmodified`, the `ORIENTATION_FALLBACK` receipt warning, and the slice continues with the submitted pose. The reference-apply run of `orient.py` (seven arguments, 0.5-8.2 s live) gets the same budget, and a timeout there takes the existing heuristic fallback. `mesh2stl.py`, `cad2stl.py`, `inspect_mesh.py`, `scale_model.py`, the Bambu reference-pose export (`bambu-studio --orient 1 --export-stl`) and every native slice keep their budgets. `orient.py` and `input-processing.js` are untouched; ending the loop itself changes the generation and is a separate decision.
- **[contract]** Bambu return code -102 (`CLI_GCODE_PATH_IN_UNPRINTABLE_AREA`, exit status 154, `Found G-code in unprintable area of multi-extruder printers after slicing.`) is a placement verdict: 422 `MODEL_OUT_OF_PRINTER_BOUNDS` with the same K2 body the rc 190/192 refusals produce (`model_dimensions_mm`, `model_transform`, `build_volume_limits_mm`; no native text). Live on 2026-10-24 a large part on the H2D sliced for 272 s, its toolpath (the part, its brim, skirt or support) left the mapped extruder's reachable area, and the answer was a generic 500 `INTERNAL_PROCESSING_ERROR` that a consumer reads as an outage. The verdict is recognised from the sentence (Bambu writes it only to `result.json`, which the Bambu path appends to stderr before the check), from the structured `result.json` return code, from the appended `return_code=-102` marker, or from Bambu's own `found error, return -102, exit` line. The exit status alone, any other return code, the generic `found gcode unprintable!` log line, `CLI_GCODE_PATH_OUTSIDE` and the wrapping-detect area stay 500. The part's box is inside the published envelope, so a consumer now says "does not fit" for what is a toolpath reach limit of the machine.
- **[security]** Dependencies updated for advisories published after 3.8.2, which the image gate refused (`--fail-on high`): `Pillow` 12.3.0 -> 13.0.0 in `requirements.txt` (5 critical and 23 high grype matches on 2026-10-26, all fixed in 13.0.0, among them GHSA-v9pv-5gc8-w2m6, GHSA-5x8w-8jj5-q52h, GHSA-8g5g-8vmr-9782, GHSA-332p-7hrc-92wf, GHSA-w889-685w-c8fh), lockfile-only `body-parser` 1.20.6 -> 1.20.9 and `multer` 2.4.0 -> 2.5.0 (the two high npm advisories of 2026-10-22). Pillow is used only by `render_preview.py` (`POST /render`), which needs no API that 13.0.0 removed or changed (RGB canvas, LANCZOS resize, `ImageFont.load_default(size=)`, `textbbox`, PNG save); 13.0.0 requires Python 3.11+, the image runs 3.12. No generation input changes.

### Added
- **[ops]** `scripts/check-generation-inputs.js <base> [--ref <rev>]` proves a change generation-neutral. It reads `processingFiles` and `PROCESSING_SCHEMA` from `bambu-generation.js` at both revisions and requires every listed file and the bundle/build inputs (the generation module, the registry module and `configs/bambu`, the profile readers, `config/paths.js`, `BAMBU_DEFAULT_PROFILES_ROOT`, the `Dockerfile`) to be the same Git blobs; with `--ref` it also recomputes `processing_sha256` at both revisions.
- **[docs]** The OpenAPI document's `info.version` is 3.8.3 (3.8.2 had left it at 3.8.1).

### Unchanged
- The Bambu `measurement_generation` inputs, the catalogue, the registry and every pipeline/receipt file are byte-identical to 3.8.2 (`node scripts/check-generation-inputs.js 4aa2b2d`: all 23 processing files are the same blobs), so no open quote goes stale. The runtime change is confined to `command.js`, `native-bounds.js` and one new `DEFAULTS` key in `config/constants.js`.

## v3.8.2 (2026-10-19, not deployed)

### Fixed
- **[runtime]** A native killed by the system is run once more, alone. Live on 2026-10-18 the container ran `MAX_CONCURRENT_SLICES=2` under its 12 GiB cgroup; two Bambu slices of one customer's 3MF ran at once, `bambustu_main` reached 7.8 GB RSS beside a 4.6 GB sibling and the kernel OOM-killed one (`Memory cgroup out of memory: Killed process ... (bambustu_main)`). The service answered `native.completed` `NATIVE_PROCESSING_FAILED`, then `async.completed` `INTERNAL_PROCESSING_ERROR` (500) after 344 s, and nothing retried. Now an asynchronous job whose generic 500 carries `native.killed_by_system` (SIGKILL, or the Bambu wrapper's exit status 137 for a SIGKILLed child, without the runner's own termination) emits `async.retry_alone`, waits until it is the only active slice (no queued job starts meanwhile), and runs the pipeline once more inside the same `ASYNC_SLICE_DEADLINE_MS`; the stored result is the second run, and a second kill stores the 500 with `retried_alone: true`. The upload is re-pointed at the first run's renamed file (`X<ext>`), so the second run renames it to `X<ext><ext>` and every intermediate path is new. A first answer that may still be retried no longer marks the job captured, so the deadline can end the second run (504). A plain failure, a success, a runner timeout/abort and the synchronous path never retry.
- **[ops]** A failed native or helper is logged. On 2026-10-18 another model failed 7 times in 8 minutes on a helper step after about 180 ms and the log carried no exit code, signal or stderr; the 500 said "The error has been logged for review" while nothing was. `native.completed` with `outcome: failure` now carries `extra` `exit_code`, `signal`, `killed_by_runner` and `stderr_tail` (the last 400 characters, printable ASCII, whitespace collapsed), and the generic 500 path emits one `native.failure_detail` (`error_code` `NATIVE_PROCESS_KILLED` or `NATIVE_PROCESSING_FAILED`) that adds `bambu_return_code` and `bambu_error` from Bambu's `result.json`.

### Added
- **[contract]** The `INTERNAL_PROCESSING_ERROR` 500 of a failed native carries a bounded `native` object: `exit_code`, `signal`, `killed_by_system`. Stderr and paths stay in the log; `errorCode` is unchanged.
- **[ops]** The queue admission handle gains `awaitSolo(signal)`; `getQueueStatus()` gains a non-enumerable `soloHold` (the serialized status is unchanged). A second job asking to run alone while another holds the queue is refused (`SLICE_SOLO_UNAVAILABLE`, no retry) instead of deadlocking.
- **[ops]** Event vocabulary: `async.retry_alone`, `native.failure_detail`; event `extra` admits the diagnostic keys above (`stderr_tail`/`bambu_error` up to 400 characters, the absent ones as `null`).
- **[docs]** The Hostinger runbook explains the single-origin shop and the slice rate limiter (`SLICE_RATE_LIMIT_MAX_REQUESTS=30`, `SLICE_RATE_LIMIT_BURST_CAPACITY=20` in production) and `RATE_LIMIT_EXCEEDED` versus `SLICE_QUEUE_CLIENT_LIMIT`.

### Unchanged
- The Bambu `measurement_generation` inputs, the catalogue, `spawn-file.js` and every pipeline/receipt file are byte-identical to 3.8.1, so no open quote goes stale.

## v3.8.1 (2026-10-06, not deployed)

### Fixed
- **[runtime]** Native process trees are terminated again. The command runner started every native and Python helper through `child_process.execFile`, which forwards only `cwd`/`env`/`gid`/`shell`/`signal`/`uid`/`windowsHide`/`windowsVerbatimArguments` to `spawn` and silently drops `detached`; on POSIX the native therefore never led its own process group, the tree terminator's `kill(-pid, ...)` reached no group (ESRCH), `native.termination_settled` reported success in about 1 ms and nothing was killed, while the abort had already cleared the command timeout. Live on 3.8.0 an async job past `ASYNC_SLICE_DEADLINE_MS` left `bambu-studio` (243 % CPU, 4 GiB), its wrapper and Xvfb running until a manual SIGTERM; a `DELETE` of a running job and a synchronous client disconnect had the same defect (the synchronous `native.completed aborted` appeared only once the native finished on its own). `app/services/slice/spawn-file.js` keeps execFile's exact contract (utf8 buffers, `maxBuffer` cut, `Command failed` error with `code`/`killed`/`signal`/`cmd`, one callback) over `spawn` with `detached` honoured, so the deadline, a cancellation and a disconnect now end in SIGTERM, SIGKILL after the 1 s grace, `native.completed` `aborted`, and the queue slot is released only after the whole tree is gone. Windows (`taskkill /T`) was not affected. Tests drive the real runner and terminator with a real parent + grandchild tree that ignores SIGTERM through the async deadline, a `DELETE` and a synchronous disconnect.

## v3.8.0 (2026-10-05, not deployed)

### Added
- **[contract]** Asynchronous Bambu slice jobs (async contract v1). `POST /bambu/slice` with `Prefer: respond-async` answers `202 Accepted` (`Location`, `Preference-Applied: respond-async`, `Retry-After`, `Cache-Control: no-store`; body `success`, `async_contract: 1`, `job_id` = `sj_` + 32 lowercase hex from a CSPRNG, `status: "queued"`, `status_url`, `poll_after_ms`, `deadline_at`, `deadline_ms`) once every pre-pipeline check passed and the slice queue admitted the job; everything that fails earlier answers synchronously exactly as before and creates no job. The job runs through the same queue and pipeline as a synchronous slice into a captured response, so `GET /bambu/slice/jobs/:job_id` returns the exact synchronous status and JSON body as `result_status` and `result` (plus `result_retry_after_seconds` when that answer carried `Retry-After`); pending reads report `queued`/`running`, `queue_position`, `elapsed_ms`, `deadline_at`, `poll_after_ms` and `Retry-After`. `DELETE /bambu/slice/jobs/:job_id` cancels (204): a queued job leaves the queue, a running job's native process tree is terminated through the same abort path a synchronous disconnect uses. Jobs are bound to the authenticated rotation family that submitted them; unknown, expired, cancelled, evicted, foreign or malformed ids answer 404 `SLICE_JOB_NOT_FOUND`. A client disconnect after the 202 never aborts a job; jobs live in process memory and a restart loses them.
- **[ops]** `ASYNC_SLICE_DEADLINE_MS` (600000, `60000..1800000`; from admission, covering the queue wait and every native step; result 504 `SLICE_DEADLINE_EXCEEDED`), `ASYNC_SLICE_RESULT_TTL_MS` (1800000, `60000..86400000`) and `ASYNC_SLICE_MAX_JOBS` (200, `1..2000`; finished results evicted oldest first, 429 `SLICE_ASYNC_JOBS_FULL` with `Retry-After: 5` when every retained job is live) join the canonical resource policy: invalid values refuse startup. `MAX_SLICE_QUEUE_WAIT_MS` no longer applies to async jobs (the scheduler admits a job with `ignoreQueueWait`); async jobs count toward `MAX_SLICE_QUEUE_LENGTH` and `MAX_SLICE_QUEUE_PER_IP` while queued or running.
- **[ops]** The job routes have their own per-IP token bucket before authentication (`SLICE_JOB_RATE_LIMIT_MAX_REQUESTS` 1200 / `_WINDOW_MS` 60000 / `_BURST_CAPACITY` 60), so polls never consume slice submissions; `GET`/`DELETE /bambu/slice/jobs/:job_id` are slice-audience routes for CORS.
- **[ops]** Structured events `async.accepted`, `async.completed`, `async.expired`, `async.cancelled` and `async.evicted` carry the `sj_` job id and the submission `request_id`; the event `job_id` field accepts the `sj_` shape beside the workspace `job-` shape.
- **[ops]** The container entrypoint admits `EXPECTED_MEMORY_BYTES` up to `12884901888` (12 GiB, was 8 GiB) so a 16 GB host can run `MAX_CONCURRENT_SLICES=2`; the Compose default stays `4294967296`.
- **[ops]** Fairness: when a slot frees, the oldest waiting synchronous request starts before any waiting async job (FIFO within each class; `queue_position` reports that order), so a synchronous client is not pushed into `SLICE_QUEUE_TIMEOUT` by long async jobs while async keeps the full `MAX_CONCURRENT_SLICES`. A captured answer is never overridden by the deadline while its artifact is promoted; eviction takes the submitting key family's own oldest finished result first; every job-route answer (including the limiter's 429 and the 401) is `Cache-Control: no-store`, and status reads carry no ETag (never a 304). A failure after admission cancels the job and waits for its task before the request workspace is released.
- **[security]** Production dependencies updated for advisories published after 3.7.0: `proxy-addr` 2.0.7 -> 2.0.8 (critical GHSA-jqcg-44mw-7w3h, IPv4-mapped IPv6 trust-subnet spoofing behind the trusted proxy), `brace-expansion` 5.0.9 -> 5.0.12 (high GHSA-q2hr-2g5m-vwhr, GHSA-qhr7-859c-m2p7, GHSA-6j4f-fj2g-mc7p), `multer` 2.3.0 -> 2.4.0 with the range floor raised to `^2.4.0` (moderate GHSA-3pph-fpjx-jg34; drops `concat-stream`, `buffer-from`, `readable-stream`, `typedarray`); `npm audit --omit=dev --audit-level=moderate` is clean.

### Unchanged
- Without `Prefer: respond-async` (and on `/prusa/slice`, `/orca/slice`, `/render`) every route answers exactly as in 3.7.0; the async store is never touched on that path (regression tests). Route order, authentication, validation-before-enqueue, the queue's sync wait, pricing, profiles, the catalogue and the Bambu `measurement_generation` are unchanged.

## v3.7.0 (2026-09-22)

### Added
- **[contract]** The opt-in catalogue v3 (`GET /profiles?contract=material-v1`) carries `build_volume_limits_mm.alternative_footprints_inclusive_mm` on every row: the X/Y footprints the slice endpoint admits in addition to `largest_passing_dimensions_inclusive_mm`, up to the same Z, through the API-owned placement. The Bambu P1S rows publish `[{ "x": 238, "y": 256 }]` (the bed excludes an `18 x 28 mm` corner, so admission is `256 x 228` above it or `238 x 256` beside it, as the envelope confirmation runner measured and `bambu-placement.js` enforces); every other row publishes `[]`. The catalogue validator requires at most four exact `{x, y}` pairs, only on Bambu rows (placement admission), each inside the declared bed and extending beyond the triple on exactly one of X and Y, one bed shape per machine across its presets, and a unit test binds every published footprint to the real placement (`+0.1 mm` on either axis is refused). A consumer that checked only the triple refused P1S parts the endpoint had accepted: the R3D plugin moved a `179 x 233.8 x 84.5 mm` customer pose to the H2D on 2026-09-22.

### Unchanged
- Catalogue v2 (`GET /profiles`) is byte-identical: the field is stripped from v2 rows exactly like `material_profiles`, so the v2 `catalogue_sha256` does not move. `machine_resolutions` and `fleet_resolutions` keep the triple on both contracts. Admission, placement, the slice responses and the Bambu `measurement_generation` are unchanged (`profiles.js` and the placement modules are not touched; the publication reads `app/config/constants.js`).

## v3.6.0 (2026-09-15)

### Changed
- **[contract]** `POST /bambu/slice` admits ordinary real-world meshes and describes them instead of refusing them. Measured on the owner's own customer files (2 451 distinct models, 2026-09-15): the 3.5.0 admission refused four of five real STLs — zero-area or duplicated triangles (`degenerate_faces`, the reference Benchy included), a handful of open edges (`open_mesh`), several separate shells in one file (`ambiguous_scope`: a key ring, a llama) — and every Bambu Studio project 3MF (135 of 228: their geometry lives in production-extension parts under `3D/Objects/`, which the old scope check called unloadable). `inspect_mesh.py` (schema `r3d-mesh-inspection-v2`) now drops degenerate and duplicate triangles from its analysis copy, admits open meshes and several shells, and reports `watertight`, `winding_consistent`, `component_count`, `closed_component_count`, `open_edge_count`, `dropped_degenerate_faces`, `dropped_duplicate_faces` and a `volume_source` of `validated_triangle_mesh` (closed, consistently wound) or `signed_volume_estimate` (the divergence integral of a winding-fixed copy; Benchy's 29 open edges still give its 15.5 cm3). Only geometry that cannot print is refused: nothing loads, no finite coordinate, every triangle degenerate, a zero extent or no enclosed volume (HTTP 400 `INVALID_SOURCE_GEOMETRY`, reworded). The submitted geometry is still sliced as-is: nothing is repaired or exported from the analysis. Measured in an isolated container on the production image: Benchy 3613 s / 15.11 g, the 8-shell key ring 1911 s / 12.4 g, the 894-fragment `bottom-v1` 1005 s / 4.8 g, the 5-shell llama 4149 s / 22.95 g — the native slicer produced verified single-part toolpaths for all of them.
- **[contract]** `technical_receipt.geometry` carries the description above (booleans and counts instead of the `true`/`1` literals), `technical_receipt.scope.object_count` / `instance_count` carry the 3MF build's own counts (an STL/OBJ stays `1`/`1`), and an open mesh adds the warning `GEOMETRY_NOT_WATERTIGHT` (`source: geometry`; `warnings` may now hold three entries). `scope.kind` stays `single_part`: one manufacturing unit, one plate, one filament, quantity 1 — everything the file holds prints together. Strict readers update the schema (`app/docs/technical-receipt-openapi.js`).
- **[contract]** 3MF is flattened by the API's own walk of the build (`mesh2stl.py`, 3MF core plus the production extension's external model parts): every build item, through every component with its transform, down to the mesh objects, with the root `unit` applied. A generic loader miscounted instanced parts on real files (nine copies of a nine-item plate, three of a six-item one), so it is no longer used for 3MF. The Bambu scope helper (`inspect_mesh.py --3mf-scope`) rides the same walk and reports the build's counts. Still refused as 422 `AMBIGUOUS_MANUFACTURING_SCOPE`: a build the walk cannot satisfy (missing part or object, unbounded nesting) and a slicer project whose `Metadata/model_settings.config` marks modifier, negative or support-blocker/enforcer parts — those are not the printed geometry their meshes describe. Entity declarations stay refused; external references outside the archive were never followed and still are not.
- The Bambu `measurement_generation` changes with this release (`inspect_mesh.py` and `mesh2stl.py` are part of it); consumers re-read the catalogue before pinning new requests.

## v3.5.0 (2026-09-10)

### Added
- **[contract]** `POST /bambu/slice` accepts the `0.3` layer key on both registered printers. It rides the coarsest vendor process of the printer (`0.28mm Extra Draft @BBL X1C` on the P1S, `0.24mm Standard @BBL H2D` on the H2D) with `layer_height` overridden to 0.3 mm, exactly like the existing `0.1` key rides the 0.12 mm process; the native receipt reports `applied.layer_height_mm: 0.3`. `GET /profiles` publishes eight new Bambu rows (two printers × PLA/PETG/ABS/TPU), 96 rows in total. Measured on the production CLI in an isolated container: a 30 mm PLA cube slices in 1404 s at 0.3 mm on the P1S (1801 s at 0.2 mm) and 1373 s on the H2D.

### Changed
- **[contract]** The Bambu Z ceilings are now `249.9 mm` (P1S) and `324.9 mm` (H2D) instead of `250` / `325`: at 0.3 mm the native slice refuses `250.0` / `325.0` and passes `249.9` / `324.9` (0.2 mm still passes `325.0`), and presets of one printer must publish one ceiling, so Z is the strictest value across the offered layer keys — the rule the H2D-QUOTE tables already followed. X/Y and the P1S alternative footprint are unchanged.
- The Bambu `measurement_generation` changes with this release (the registry is part of the bundle digest); consumers re-read the catalogue before pinning new requests.

## v3.4.0 (2026-09-08)

### Changed
- **[contract]** `POST /bambu/slice` automatic orientation (`orientationMode=auto`, the default) now follows Bambu Studio's own orienter instead of the stable-pose heuristic. The API first asks the CLI for the pose it would print (`bambu-studio --orient 1 --arrange 0 --export-stl`, which needs neither a display nor loaded profiles), then `orient.py` recovers that pose's exact rotation from the export (a Kabsch fit on the triangle centroids, which keep the submitted order; refused above 0.01 mm RMS / 0.05 mm maximum residual) and applies it to the submitted geometry itself. Measurement, sizing, placement, bounds and the final `--orient 0` slice are unchanged, so `model_transform` keeps `transform_schema: 2`, `R_total = R_requested * R_automatic`, and `orientation_outcome` keeps its four values. Prusa, Orca and SLA keep the stable-pose heuristic; it is also the Bambu fallback. Measured on the production CLI in an isolated container: a `60 x 24 x 8 mm` box submitted tilted by 35°/20° now prints flat (8 mm, 974 s, 6.27 g) instead of 39.6 mm / 1991 s / 7.44 g, and a `50 x 20 x 30 mm` wedge rests on its largest face (1288 s / 7.35 g instead of 2333 s / 11.16 g with supports).
- The Bambu `measurement_generation` changes with this release (`orient.py`, `input-processing.js` and `pipeline.js` are part of it); consumers re-read the catalogue before pinning new requests.
- Bambu requests no longer inspect the submitted STL twice: the source-evidence inspection is also the original measurement (same file, same helper, same answer), saving one Python start per request (about 0.7 s for a 20k-triangle model, 1.4 s for 200k, measured on the production image).

### Added
- `orientation.reference_fallback` event (`outcome: heuristic`; `error_code` one of `ORIENTATION_REFERENCE_UNAVAILABLE`, `ORIENTATION_REFERENCE_MISMATCH`, `ORIENTATION_REFERENCE_TIMEOUT`, `ORIENTATION_REFERENCE_OUTPUT_OVERFLOW`; `extra.native_kind: bambu`) whenever the Bambu path degrades to the heuristic. `orient.py` accepts an optional sixth argument, the reference STL, and exits with status 3, `ORIENTATION_REFERENCE_MISMATCH|<reason>` on stdout and stderr, and no output when the reference is not this mesh.

## Bambu material spelling correction (2026-09-07)

- Restore accepted case-insensitive and trimmed material requests at native
  receipt validation: `pla`, `PlA` and ` PLA ` authorize canonical `PLA`
  evidence while other materials remain rejected. Price calculation, native
  command and effective-profile digest semantics are unchanged.
- Processing-source identity changes the Bambu measurement generation; consumers
  must resolve the current catalogue before issuing new pinned requests.
- Correct consumer guidance for Bambu supports identity, the 88-row catalogue
  and model-priced SLA. Separate Opus 5 prompts cover the existing plugin
  deliverable and the LeadPilot receipt/generation catch-up.

## Bambu receipt release (2026-09-07)

- **[contract]** Bambu technical receipt v1, applied native layer/config validation, immutable measurement/build/bundle catalogue identity and optional expected-identity preconditions.
- **[contract]** Bambu requires one closed solid/build instance/plate/filament; verified native totals and artifact bytes precede promotion. Unknown subtotals stay null; successful native warnings are bounded codes.
- **[contract]** Bambu/common dependencies determine automatic-path readiness; optional absent engines remain separately unavailable. No fallback. Prusa material-v1/v3 compatibility retained.
- Signed protected-main release deployed and verified on the Slicer VPS; exact Linux Bambu, catalogue/Prusa, render, Python and isolated Woo order evidence is recorded in `docs/codex/handoff-2026-09-07-bambu-deployed.md`. Complete two-consumer acceptance is not claimed: LeadPilot is stopped by owner instruction, physical calibration is not performed, and shared batch/interactive acceptance remains open.

## v3.3.0 (2026-09-03)

### Added
- **[contract]** SLA quoting for the Elegoo Saturn 4 Ultra on `POST /prusa/slice` (`layerHeight` 0.025 / 0.05): PrusaSlicer generates supports at zero support elevation, so the object prints directly on the plate (measured: no pad is emitted, the layer count equals the object height divided by the layer height, and a support-free model's used material equals its mesh volume), `stats.print_time_seconds` comes from the layer-count time model `sla-layer-time-v1` (`configs/sla/printers.json`, owner-tunable per-layer seconds), `stats.material_used_g = material_used_ml x resin density`, plus `stats.layer_count`, `stats.model_volume_ml`, `stats.support_volume_ml`, `profiles.sla_printer`, `profiles.resin_density_g_cm3`, `profiles.sla_time_model`; SLA is priced again.
- `GET /profiles` publishes six `SATURN4U` SLA rows (two layer heights x three resins) with the declared `218.88 x 122.88 x 220 mm` envelope.
- The API measures the model's own mesh volume for the model-only resin volume: `app/scale_model.py` reports it whenever a scale or rotation transform runs, and otherwise the existing `prusa-slicer --info` measurement supplies it (manifold meshes only, so a non-watertight body reports `null` instead of a signed-volume artifact).

### Fixed
- SLA slicing of any model taller than 25 mm at 0.05 mm failed with `413 SLICE_RESOURCE_LIMIT_EXCEEDED` because the `.sl1` reader applied the 500-entry upload ZIP limit to one PNG per layer; the reader now counts layers with its own bound and reads only `config.ini`.
- Large flat SLA parts no longer exhaust memory in PrusaSlicer's support tree (the profile sets zero support elevation with `pad_around_object`).
- `supports=false` was silently ignored on the SLA path: the request produced the same `supports_enable = 1` profile and the same `effective_profile_sha256` as the default. The SLA runtime profile now carries `supports_enable = 0` for that request, so it is a different effective profile, as the contract already stated for every engine. The pad keys stay untouched: they are not support structures, and at zero elevation PrusaSlicer emits no pad at all.

### Changed
- **[contract]** SLA `hourly_rate` / `estimated_price_huf` / `material_used_g` are numeric again; `print_time_source` is `sla_layer_time_model` (the former `sla_synthetic_estimate` / `sla_sl1_metadata_estimate` values are gone).
- The Prusa SLA invocation centres the model on the Saturn bed (`--center 109.44,61.44`), so every SLA `effective_profile_sha256` changes.
- The `.sl1` artifact is a quote-only raster (768 x 432); a printable `.goo` still needs UVtools conversion (not bundled).

## v3.2.0 (2026-09-02)

Bambu Studio engine overhaul. Consumer-visible contract changes are marked
**[contract]**; the consumer view is `docs/integration-guide.md`.

### Added

- **[contract]** `POST /bambu/slice`: third engine backed by the Bambu Studio `02.08.02.61` headless CLI and the official Bambu Lab (BBL) vendor machine/process/filament chain flattened from `/opt/bambustudio/resources/profiles/BBL` (or `BAMBU_PROFILES_ROOT`). The server-owned registry `configs/bambu/printers.json` (`r3d-bambu-printer-registry-v1`) maps `printerProfile=P1S` (default, `printer` alias) and `H2D` to exact vendor names; layer keys P1S `0.08/0.1/0.12/0.16/0.2/0.24/0.28`, H2D `0.08/0.1/0.12/0.16/0.2/0.24`; materials PLA/PETG/ABS/TPU map to the vendor `Generic` filaments. Success responses add `profiles.printer`, `bed_type`, and `placement_mm {x_min, y_min}`; the retained artifact is the printer-ready `.gcode.3mf` project, listed and downloadable through the artifact routes.
- **[contract]** `POST /render`: slice-authenticated, rate-limited, queue-serialized deterministic `1024 x 768` `image/png` preview of the exact final pose (isometric camera, plate grid, dimension caption; byte-identical output for identical input and options), rendered by `app/render_preview.py` (numpy + Pillow 12.3.0) under a 60 s budget; failures reuse the slice error envelope.
- **[contract]** `supports` request field (`true`/`false`, default `true`) on all engines; any other present value returns `400 INVALID_SUPPORTS`. The default is digest-neutral; `supports=false` is a different effective profile.
- **[contract]** Orca ABS and TPU filament profiles (`configs/orca/filament/ABS_generic.json` 1.04 g/cm3, `TPU_generic.json` 1.24 g/cm3), so all four FDM materials price automatically on every engine.
- **[contract]** Error codes `INVALID_SUPPORTS`, `INVALID_INFILL`, `INVALID_PRINTER_PROFILE`, `INVALID_PROCESS_PROFILE`, `MATERIAL_PROFILE_UNAVAILABLE` (400), `UNSLICEABLE_SOURCE_GEOMETRY` (422, native faulty-mesh/model-load refusal with a path-free `detail`), and `NATIVE_OUTPUT_OVERFLOW` (500); the 429 (`RATE_LIMIT_EXCEEDED`, `SLICE_QUEUE_CLIENT_LIMIT`) and 503 (`SLICE_QUEUE_FULL`, `SLICE_QUEUE_TIMEOUT`, `SLICE_QUEUE_SHUTDOWN`) families are documented in OpenAPI.
- API-owned Bambu placement (`app/services/slice/bambu-bed-geometry.js`, `bambu-placement.js`, `scale_model.py --place-min-x/--place-min-y`) derived from the flattened vendor bed (printable area, first-extruder area on the H2D, `bed_exclude_area` corner on the P1S).
- Image: pinned and SHA-256-verified Bambu Studio AppImage extracted to `/opt/bambustudio` (root-owned, read-only); root-owned `0555` wrapper `/usr/local/bin/bambu-studio` that starts a private Xvfb only for `--export-3mf`; runtime packages `xvfb`, `libgl1`, `libgl1-mesa-dri`, `libglx-mesa0`, `libgstreamer1.0-0`, `libgstreamer-plugins-base1.0-0`; `init: true` in both Compose manifests; the dev overlay mounts `app/render_preview.py`; candidate provenance schema `i7-s3a-candidate-provenance-v2`; the exact-image runtime probe verifies all three executables.
- Integration runners `slicing/full_api_bambu_fdm_test_runner.py`, `slicing/bambu_envelope_confirmation_runner.py`, `render/render_preview_test_runner.py`, and the owner-run `calibration/bambu_reference_comparison_runner.py`; deterministic privacy-safe synthetic fixtures (`common/synthetic_fixtures.py`) and the shared 429-aware slice helper (`common/runner_support.py`).
- Structured event `orientation.fallback` (fixed vocabulary), emitted once per automatic-orientation fallback.
- Documentation: `docs/integration-guide.md` (consumer contract), `docs/codex/handoff-2026-09-02.md`, `docs/codex/history-waves.md` (the pre-3.2.0 wave narrative moved verbatim out of `README.md` and the top-level instruction files), and a 2026-09-02 addendum to `docs/kalibracio-2026-08.md`.

### Changed

- **[contract]** `infill` is a strict integer `0..100` with an optional trailing `%`; it is never clamped and anything else returns `400 INVALID_INFILL`.
- **[contract]** Price rounding uses integer arithmetic: `ceil(max(print_time_seconds, 900) * hourly_rate / 3600)` rounded up to the next 10 HUF. 1980 s at 800 HUF/h is now exactly 440 HUF (previously 450 because of floating-point noise).
- **[contract]** `stats.print_time_source` ranks `total estimated time` first, so Orca and Bambu report the wall-clock total including the start sequence. Orca's shipped generic profile emits `estimated printing time (normal mode)`, so its numbers did not change.
- **[contract]** SLA responses are quote-only: `material_used_g`, `hourly_rate`, and `estimated_price_huf` are always `null`, and `print_time_source` marks the estimate (`sla_sl1_metadata_estimate` / `sla_synthetic_estimate`).
- **[contract]** `keepProportions=true` with several target axes fits the model within the box (smallest ratio wins); NaN/zero/negative ratios are rejected.
- **[contract]** `SLICE_QUEUE_CLIENT_LIMIT` responses carry `Retry-After` and `retryAfterSeconds`; the slice limiter and the queue fairness cap key on the authenticated principal (`req.slicePrincipal`) with client-IP fallback.
- **[contract]** Option and profile validation runs before queue admission, so a `400` never consumes a queue slot.
- **[contract]** `GET /profiles` publishes 82 rows (6 Prusa, 24 Orca including ABS/TPU, 28 Bambu P1S, 24 Bambu H2D) with three engine-scoped fleets (bambu -> H2D, orca and prusa -> H2D-QUOTE) and the measured Bambu envelopes.
- **[contract]** Archive handling tolerates `__MACOSX/`, `.DS_Store`, `Thumbs.db`, `desktop.ini`, and directory entries; 3MF roots match case-insensitively; Bambu/Orca project parts under `Metadata/` and `Auxiliaries/` are admitted; `mesh2stl.py` honours the 3MF `unit` attribute and uses `Scene.to_mesh()`.
- **[contract]** `FILE_PROCESSING_TIMEOUT` is returned only for real timeouts and its message no longer hard-codes 10 minutes; Python helpers run under a 120 s budget clamped to the native budget.
- Bambu invocation is `--arrange 0 --orient 0` (never `--allow-rotations`): Bambu Studio's `--arrange 1` yawed models that did not fit, breaking the rotation-only transform contract. Measured inclusive ceilings replace the provisional pins: P1S `256 x 228 x 250` with the alternative `238 x 256` footprint (L-shaped admission around the `18 x 28 mm` excluded corner), H2D `325 x 320 x 325`; native rc 192/190 refusals map to the K2 `MODEL_OUT_OF_PRINTER_BOUNDS` payload.
- `HTTP_KEEP_ALIVE_TIMEOUT_MS` default is `95000` (bounded `1000..120000`) so idle sockets outlive the reverse proxy's 90 s idle timeout.
- `SLICE_COMMAND_TIMEOUT_MS` is a bounded positive integer (`1000..3600000`, default `600000`); native output beyond the bounded buffer stops the process with `NATIVE_OUTPUT_OVERFLOW` instead of timeout wording.
- Process tree: the post-SIGKILL settle polls up to 10 s and re-kills the group once; an exited child with a live group is terminated instead of refused. A native-runtime quarantine closes admission, drains at most 10 s, and exits with status 70 through an injectable seam so `restart: unless-stopped` recovers.
- Prusa INIs use the `temperature` / `first_layer_temperature` / `bed_temperature` keys.
- `requirements.txt` pins the signed-image versions (gmsh 4.15.2, lxml 6.1.2, networkx 3.6.1, numpy 2.5.2, Pillow 12.3.0, scipy 1.18.1, trimesh 5.1.0) and drops the unused `numpy-stl`.
- Per-slice retention sweep failures are non-fatal to the slice and surface as readiness reason `RETENTION_UNSAFE`; readiness also probes `configs/bambu`.
- `README.md` rewritten as a lean current document; `CLAUDE.md`, `.claude/CLAUDE.md`, `.github/copilot-instructions.md`, `AGENTS.md`, the folder-local guides, the Copilot instruction overlays, and the mirrored agent/skill definitions describe the three-engine state, with the wave narrative replaced by a compact "Current contract" section.
- Package version `3.2.0`.

### Fixed

- Every `/bambu/slice` request answered 500 after a successful native slice because managed artifact names did not admit `.gcode.3mf`.
- An existing `configs/pricing-state/pricing.json` is authoritative: defaults seed only a missing or empty file, so a material removed with `DELETE /pricing/...` no longer resurrects on restart; `getRate` fails closed with `null`; pricing 400/404/409/500 bodies carry stable `errorCode` values (`INVALID_TECHNOLOGY`, `INVALID_MATERIAL`, `INVALID_PRICE`, `MATERIAL_NOT_FOUND`, `MATERIAL_ALREADY_EXISTS`, `PRICING_PERSISTENCE_FAILED`).
- Converter `INVALID_SOURCE_GEOMETRY|<reason>` markers (printed to stdout and stderr with exit 2 by `cad2stl.py` and `mesh2stl.py`) map to HTTP 400 on every path.
- SLA was never meant to be priced automatically; it no longer is.
- The keep-alive default has one source (`DEFAULTS.HTTP_KEEP_ALIVE_TIMEOUT_MS`).
- `render_preview.py` joined the Python helper allowlist and the i4 probe contract lists the native executable failure reasons.

### Removed

- The provisional Bambu admission pins and the Bambu `--arrange 1` invocation.
- The multi-screen J0/J1/J2/J3/J3B/I10..I12 narrative blocks from `README.md` and the top-level instruction files (moved verbatim to `docs/codex/history-waves.md`).
- `numpy-stl` from `requirements.txt`.

### Validation

- Bambu Studio CLI versus the owner's Bambu Studio GUI readings on the ten reference models (supports off): time within -1.1..+0.1 %, mass within 0..0.2 %. OrcaSlicer 2.3.1 with its bundled BBL profiles deviates by up to +24 % and has no H2D profile. Supports on adds +47..+140 % time on overhang-heavy models.
- Production-envelope smoke of the image (40 mm PLA cube, 0.2 mm, 20 %, supports on): Bambu P1S 2453 s / 24.0 g / 550 HUF; Bambu H2D 2452 s / 23.94 g / 550 HUF; Prusa 1980 s / 24.7 g / 440 HUF; Orca 2760 s / 24.2 g / 620 HUF; `POST /render` returned a valid PNG.
- `npm run test:js`, `npm run test:python`, `npm run check:syntax`, and `npm run check:repository-safety` pass on the integration branch; the Bambu matrix, envelope confirmation, render, catalogue (82 rows), admin (`.gcode.3mf`), and orientation runners were updated for the new contract.
- Not done in this release: publication, deployment, route/DNS/allowlist mutation, and consumer-repository changes. Production still runs the signed main candidate `bf5e712`.

## v3.1.4 (2026-05-14)

### Added

- Added `tests/testing-scripts/slicing/unsupported_upload_test_runner.py` to verify former 2D artwork uploads are rejected with stable error codes for both direct upload and ZIP archive paths.
- Kept `scipy` as an explicit Python dependency because stable-pose orientation for supported 3D models depends on it; this preserves post-orientation build-volume validation after removing the former broad `trimesh[easy]` dependency set.

### Removed

- Removed image-to-STL and vector-to-STL slicing support from the public upload pipeline.
  - Deleted the former 2D-to-3D converter scripts and removed raster/vector extensions from upload, ZIP extraction, test discovery, Docker, and CI validation paths.
  - Removed the conversion-specific request option and matching environment configuration because they only applied to the former 2D artwork workflow.
  - Reason: the API is now intentionally model-focused. Accepting 2D artwork as printable geometry created a different product workflow with ambiguous geometry expectations, higher conversion dependency surface, and weaker alignment with the fail-fast model-fidelity policy. Users should upload explicit 3D/CAD source geometry instead.

### Fixed

- Hardened `/admin/download/ALL` by enforcing `MAX_ZIP_ENTRIES` and `MAX_ZIP_UNCOMPRESSED_BYTES` before ZIP streaming begins.
- Corrected admin output listing to reuse the same validated output-file path, symlink, extension, and realpath checks as downloads.
- Updated the admin output test runner to accept HTTP `413` with `BULK_DOWNLOAD_LIMIT_EXCEEDED` when the current output set exceeds configured bulk ZIP limits.
- Updated the full API slice matrix to treat explicitly declared fail-fast geometry/bounds rejections as passing behavior when the status and `errorCode` match exactly.
- Clarified the queue concurrency report so client start-order matching is informational and staggered completion remains the black-box queue serialization signal.
- Aligned `package-lock.json` root metadata with `package.json` and corrected the package `main` entry to `app/server.js`.

### Changed

- Added `app/services/admin-output.service.js` to keep admin output listing/download validation outside route handlers.
- Updated `MAX_ZIP_ENTRIES` default to `500` across runtime constants and `.env.example`, matching the documented bulk export default.
- Bumped package and OpenAPI metadata to `3.1.4`.
- Refined README markdown formatting, endpoint listing, ZIP upload wording, and admin `ALL` bulk-limit documentation.

### Agentic Workflow

- Added explicit tool allowlists to mirrored `.github/agents/*` and `.claude/agents/*` agent definitions.
- Improved orchestrator workflow gates for fast validation, quality review, scoped test selection, docs-sync, and release/tag sequencing.
- Added `.claude/.mcp.template.json` as a credential-free optional Docker MCP template and ignored local `.claude/.mcp.json`.
- Synchronized mirrored skills and docs-sync guidance for agent/skill/MCP workflow assets.

### Validation

- `node --check` passed for all `app/**/*.js` files.
- `python -m py_compile` passed for all `app/**/*.py` and `tests/testing-scripts/**/*.py` files.
- `npm audit --audit-level=high` reported 0 vulnerabilities.
- Docker Compose rebuild completed and `GET /health` returned HTTP 200.
- Pricing, admin output, queue concurrency, rate-limit regression, and full API slicing runners were refreshed with current markdown reports.
- Full API split suite passed 24/24 expected outcomes, including the expected Prusa SLA `MODEL_OUT_OF_PRINTER_BOUNDS` fail-fast rejection for `direct/Creeper.stl`.

## v3.1.3 (2026-05-01)

### Added

- Added `/admin/download/ALL` special token support for ZIP bulk download of all generated output files.
  - Streams a ZIP archive via `archiver` (v7.0.1) added as new runtime dependency.
  - Preserves the same extension allowlist, path containment, symlink, and realpath safety checks as single-file download.
  - Returns `application/zip` content-type with a timestamped `output-files-<timestamp>.zip` filename.
  - Enforces `MAX_ZIP_ENTRIES` and `MAX_ZIP_UNCOMPRESSED_BYTES` limits to prevent resource exhaustion.
  - Added `MAX_ZIP_ENTRIES` and `MAX_ZIP_UNCOMPRESSED_BYTES` environment keys (defaults: 500 entries / 500 MB).

### Changed

- Reorganized test runners from flat `tests/testing-scripts/` layout into domain-specific subdirectories:
  - `tests/testing-scripts/slicing/` — full suite wrapper and engine-specific matrix runners
  - `tests/testing-scripts/admin/` — admin output listing and download tests
  - `tests/testing-scripts/pricing/` — pricing lifecycle tests
  - `tests/testing-scripts/queue/` — queue concurrency tests
  - `tests/testing-scripts/rate_limit/` — rate-limit regression tests
- Extracted `resolveOutputDirectoryPaths()` and `resolveValidatedOutputFile()` helpers in `app/routes/system.routes.js` to reduce inline path-validation duplication.
- Updated OpenAPI definition in `app/docs/swagger-docs.js` to document ALL token behavior, dual content-type response, and fileName parameter description.
- Updated version metadata to `3.1.3` in project manifests and OpenAPI definition.

### Added (Tests)

- Extended `tests/testing-scripts/admin/admin_output_files_test_runner.py` with ALL-token download checks:
  - Unauthorized access to `/admin/download/ALL` is rejected (401/503).
  - Authorized access returns 200 ZIP when output files exist, or 404 when empty.
- Added new focused runner `tests/testing-scripts/rate_limit/rate_limit_regression_test_runner.py`:
  - Probes `/admin/download/ALL` until 429 and validates `ADMIN_RATE_LIMIT_EXCEEDED` + `Retry-After` semantics.
  - Probes `/prusa/slice` until 429 and validates `RATE_LIMIT_EXCEEDED` + `Retry-After` semantics.
  - Reads rate-limit configuration from `.env` with environment defaults as fallback.

### Documentation

- Synced all instruction and guidance files with new paths and ALL-token security rules:
  - `CLAUDE.md`, `.claude/CLAUDE.md`, `.github/copilot-instructions.md`
  - `.github/instructions/repository.instructions.md`, `.github/instructions/app.instructions.md`
  - `.github/instructions/testing-scripts.instructions.md`
  - `app/CLAUDE.md`, `tests/testing-scripts/CLAUDE.md`
  - Both `SKILL.md` testing mirrors and both `test-engineer.md` agent definitions
  - `README.md` — added `/admin/download/:fileName` section with ALL token docs and curl examples

## v3.1.2 (2026-04-30)

### Added

- Added adaptive slice rate limiting with token-bucket behavior to better support short legitimate request bursts while preserving VPS protection limits.
- Added configurable `SLICE_RATE_LIMIT_BURST_CAPACITY` (default `5`) to tune burst handling independently from per-window request limits.
- Added `quality-architect` agent in both agent registries:
  - `.github/agents/quality-architect.md`
  - `.claude/agents/quality-architect.md`
- Added mirrored best-practice quality workflow skill:
  - `.github/skills/best-practice/SKILL.md`
  - `.claude/skills/best-practice/SKILL.md`

### Changed

- Refactored `app/middleware/rateLimit.js` to a class-based OOP design with separated limiter strategies:
  - `FixedWindowRateLimiter` for admin controls
  - `TokenBucketRateLimiter` for slice controls
  - shared middleware wrapper with stable 429 payload contract
- Renamed the mirrored quality skill to `best-practice` and rewrote mirrored skill files as operational playbooks (workflow, guardrails, validation checklists).
- Refactored `app/services/slice/queue.js` to use typed queue-domain errors with centralized queue-to-HTTP mapping metadata (replacing prefix-string control flow).
- Extracted slice success payload composition from `app/services/slice.service.js` into `app/services/slice/response.js` with strategy-style profile and pricing mappers.
- Decomposed `processSlice` in `app/services/slice.service.js` into smaller stage helpers for request parsing, output target resolution, profile resolution, model preparation, and slicer execution.
- Refactored `app/middleware/errorHandler.js` from condition-heavy branching to declarative known-error strategy rules with stable response mapping.
- Refactored `app/routes/pricing.routes.js` by extracting shared technology/material/price validators and persistence helpers to reduce duplicated route control flow.
- Refactored `app/services/pricing.service.js` into a facade delegating persistence to `app/services/pricing/repository.js` and domain/material logic to `app/services/pricing/catalog.js`.
- Preserved public pricing service API contracts for route and slicer modules while introducing explicit repository/catalog boundaries.
- Updated orchestration docs to include the new quality-focused phase between tests and final documentation sync.
- Updated version metadata to `3.1.2` in project manifests and OpenAPI definition.

### Fixed

- `app/server.js`: hardened trust-proxy fallback behavior to avoid risky forwarded-header trust when CIDRs are not configured.
- `app/services/slice.service.js`: ensured temp upload cleanup on invalid option parsing failures.
- `app/services/slice/options.js`: corrected technology-aware default material selection for SLA/FDM paths.

### Documentation

- Synced core instruction files and mirrored guidance (`CLAUDE.md`, `.claude/CLAUDE.md`, `.github/copilot-instructions.md`) with:
  - new quality agent/skill references
  - updated environment key list including burst capacity
  - refreshed synchronization metadata

## v3.1.1 (2026-04-21)

### Security Hardening

- Added dedicated admin endpoint throttling (`ADMIN_RATE_LIMIT_EXCEEDED`) and applied it across all admin-protected routes.
- Hardened admin artifact download path in `app/routes/system.routes.js`:
  - strict extension allowlist (`.gcode`, `.sl1`)
  - parent-path containment checks
  - `lstat` non-symlink target enforcement
  - `realpath` containment verification
- Strengthened forwarded-header trust model:
  - Express trust-proxy now resolved via `TRUST_PROXY` + `TRUST_PROXY_CIDRS`
  - client IP resolution normalized and delegated to Express trust-proxy behavior
- Added request correlation support with propagated `X-Request-Id` and requestId-aware admin/security logs.

### Runtime and Queue Controls

- Added per-client queue fairness cap (`MAX_SLICE_QUEUE_PER_IP`) to prevent single-client queue monopolization.
- Added explicit queue error mapping for client cap violations (`SLICE_QUEUE_CLIENT_LIMIT`, HTTP 429).
- Preserved bounded FIFO behavior with wait-time expiration (`SLICE_QUEUE_TIMEOUT`) and queue-cap protection (`SLICE_QUEUE_FULL`).
- Added configurable admin rate-limit defaults and env controls:
  - `ADMIN_RATE_LIMIT_WINDOW_MS`
  - `ADMIN_RATE_LIMIT_MAX_REQUESTS`

### Python Execution Safety

- Introduced centralized Python runtime resolver in `app/config/python.js`.
- Enforced absolute-path validation when `PYTHON_EXECUTABLE` is set.
- Added safe fallback lookup via `VIRTUAL_ENV` and trusted absolute runtime paths.
- Updated all converter/orientation/transform subprocess calls to use validated `PYTHON_EXECUTABLE`.

### Request Validation

- Added a bounded validation guard for the legacy conversion option parser.

### Docker and Supply Chain

- Added SHA256 verification for downloaded PrusaSlicer and OrcaSlicer AppImages during Docker build.

### Documentation

- Completed full documentation synchronization across:
  - `CLAUDE.md`, `.claude/CLAUDE.md`, `.github/copilot-instructions.md`
  - folder-local guides (`app/CLAUDE.md`, `configs/CLAUDE.md`, `tests/testing-scripts/CLAUDE.md`)
  - instruction overlays in `.github/instructions/*`
- Expanded `README.md` with:
  - detailed `app/*.js` module map
  - queue/rate-limit response semantics by HTTP status
  - consolidated security/runtime change snapshot

### Validation

- Docker-first verification completed against running compose environment.
- Integration test evidence (reports under `tests/testing-scripts/results/`):
  - `pricing_cycle_test_result.md`: 12/12 success
  - `admin_output_files_test_result.md`: pass
  - `queue_concurrency_test_result.md`: 4/4 success

## v3.1.0 (2026-04-08)

### Security Hardening

- **Shell command injection prevention:** Replaced `child_process.exec()` with `child_process.execFile()` across all command execution paths. Python converter/orientation/transform calls, `prusa-slicer --info`, and slicer invocations now use argument arrays instead of string interpolation — eliminates shell injection via crafted filenames or parameters.
  - `app/services/slice/command.js` — core `runCommand()` signature changed from `(cmd: string)` to `(executable, args[])`
  - `app/services/slice/input-processing.js` — all 5 converter/orientation calls updated
  - `app/services/slice/transform.js` — `scale_model.py` call updated
  - `app/services/slice/model-stats.js` — `prusa-slicer --info` call updated
  - `app/services/slice/engine.js` — `buildSlicerCommandArgs()` now returns `string[]` instead of concatenated string
  - `app/services/slice.service.js` — slicer invocation uses spread args

- **Timing-safe admin key comparison:** Admin API key verification in `app/middleware/requireAdmin.js` now uses `crypto.timingSafeEqual()` with fixed-length buffer handling to prevent timing side-channel attacks.

- **IP spoofing prevention:** `app/utils/client-ip.js` now only trusts `X-Forwarded-For` header when `TRUST_PROXY=true` is explicitly configured in environment. Default behavior ignores the header, preventing rate-limit bypass via header spoofing.

- **Rate-limit memory leak fix:** `app/middleware/rateLimit.js` now runs periodic cleanup (`setInterval` with `.unref()`) to evict expired IP buckets, preventing unbounded memory growth under sustained traffic.

- **Upload restriction hardening:** `app/routes/slice.routes.js` changed from `upload.any()` to `upload.single('choosenFile')` with a `fileFilter` that validates file extensions against the known-good set before writing to disk. Prevents arbitrary file field flooding and rejects unsupported formats at upload time.

- **Information disclosure fixes:**
  - `GET /health/detailed` now requires `requireAdmin` middleware — no longer publicly exposes queue state, Python version, or filesystem accessibility
  - Removed internal filesystem `path` fields from `/health/detailed` subsystem response (slicer paths, output directory path)
  - All 500 error responses in `app/routes/system.routes.js` now return generic messages and log details server-side only

- **Multer error handling hardening:** `app/middleware/errorHandler.js` now handles `LIMIT_UNEXPECTED_FILE` (returns 400 with `UNEXPECTED_FILE_FIELD`) and generic `MulterError` (returns 400 with `UPLOAD_ERROR`) instead of falling through as 500 Internal Server Error.

### Changed

- `GET /health/detailed` moved from public to admin-protected endpoint (requires `x-api-key` header)
- `app/services/slice.service.js` — `findUploadedModelFile()` updated for `req.file` (singular) API from `upload.single()`
- Added `TRUST_PROXY` to environment configuration keys across all instruction files

### Documentation

- Updated endpoint classification in all instruction/documentation files (15 files):
  - `README.md`, `CLAUDE.md`, `.claude/CLAUDE.md`, `.github/copilot-instructions.md`
  - `app/CLAUDE.md`, `.github/instructions/app.instructions.md`, `.github/instructions/repository.instructions.md`
  - `.claude/agents/js-developer.md`, `.github/agents/js-developer.md`
- Added security documentation to `README.md`: timing-safe auth, proxy trust, upload validation, rate-limit cleanup
- Updated `VPS settings.md`: added `TRUST_PROXY=true` to `.env` guide, added `X-Forwarded-For` and `X-Forwarded-Proto` proxy headers to Nginx config
- Updated `app/CLAUDE.md`: errorHandler middleware entry, client-ip TRUST_PROXY note, /health/detailed admin note

## v3.0.5 (2026-04-08)

### Added

- Added agentic orchestration workflow with 6 specialized agent definitions:
  - `orchestrator` — plans multi-domain tasks and delegates to parallel sub-agents
  - `js-developer` — owns Node.js + Express code in `app/`
  - `python-developer` — owns Python converters, orientation, and scaling scripts
  - `test-engineer` — owns Python integration test runners and report generation
  - `docs-syncer` — owns all documentation and instruction file synchronization
  - `docker-specialist` — owns Dockerfile, docker-compose, and container lifecycle
- Agent definitions mirrored in `.claude/agents/` and `.github/agents/`
- Added folder-local `CLAUDE.md` instruction files:
  - `app/CLAUDE.md` — app folder structure, endpoint behavior, local rules
  - `configs/CLAUDE.md` — config folder scope, safety constraints, related env keys
  - `tests/testing-scripts/CLAUDE.md` — test runner groups, shared helpers, reporting contract
- Added Copilot instruction overlays for folder-scoped context:
  - `.github/instructions/repository.instructions.md`
  - `.github/instructions/app.instructions.md`
  - `.github/instructions/configs.instructions.md`
  - `.github/instructions/testing-scripts.instructions.md`
  - `.github/instructions/github.instructions.md`

### Changed

- Restructured skill files (`docker-ops`, `testing`, `docs-sync`) into thin command references that point to their corresponding agent definitions for full context
- Migrated orchestration from skill to agent definition (`.claude/agents/orchestrator.md`)
- Rewrote `.claude/CLAUDE.md` and `.github/copilot-instructions.md` from legacy format to standardized multi-agent instruction structure with endpoint snapshots, engine constraints, queue defaults, skill/agent routing, and documentation topology
- Added `GET /`, `GET /health/detailed`, `GET /openapi.json`, `GET /docs` to Copilot and Claude instruction endpoint lists (were missing)
- Added missing environment keys to `.github/copilot-instructions.md`: `JSON_BODY_LIMIT`, `FORM_BODY_LIMIT`, `MAX_UPLOAD_BYTES`, `MAX_ZIP_ENTRIES`, `MAX_ZIP_UNCOMPRESSED_BYTES`

### Fixed

- Fixed README Node.js badge version: `24.11.1` → `20.x` (matches Dockerfile NodeSource repo)
- Fixed README `MAX_UPLOAD_BYTES` default: `250MB` → `100MB` (matches `constants.js`)
- Fixed README `MAX_ZIP_UNCOMPRESSED_BYTES` default: `250MB` → `500MB` (matches `zip.js`)
- Fixed README missing public endpoints: added `GET /health/detailed`, `GET /openapi.json`, `GET /docs`
- Fixed Dockerfile HEALTHCHECK misalignment with docker-compose.yml: `start_period` `5s` → `30s`, `retries` `3` → `5`

### Removed

- Removed legacy `.agents/skills/` directory (replaced by `.claude/agents/` and `.github/agents/`)
- Removed `AGENTS.md` (replaced by agent definitions in agents/ folders)
- Removed stale references to `.github/CLAUDE.md` (file never existed) from all instruction files
- Removed stale references to `.agents/skills/` from all instruction files

## v3.0.4 (2026-03-27)

### Added

- Added clean `requirements.txt` to root for dedicated Python runtime dependency tracking:
  - specifically targets geometry conversion dependencies used by the runtime pipeline
  - enables reliable Docker caching for the Python layer

### Changed

- Deeply optimized `Dockerfile` for size, security, and build speed (2026 DevOps Best Practices):
  - merged system dependencies (`apt-get`) and locale generation into a single layer
  - eliminated `chown -R` duplication by using `COPY --chown=slicer:slicer` for massive size reduction
  - enforced Read-Only dependencies: `/opt/venv` and `node_modules` remain root-owned for security
  - aggregated aggressive cleanup (removal of `npm`, `curl`, `gnupg`, manpages) into a single final layer
  - reorganized user creation (`slicer`) to the beginning of the runtime stage
- Restructured `docker-compose.yml` and `server.js` runtime paths for "Agentic" workflows:
  - redirected all intermediate conversion/extraction files to `uploads/help-files/` to maintain a clean root `uploads/` directory
  - implemented strict cleanup logic ensuring `help-files/` is emptied immediately after slicing
- Cleaned up legacy converter scripts for SonarLint and Pylance compliance:
  - removed unused variables and implicit imports
  - tightened exception handling with specific classes (e.g., `ValueError`)

### Removed

- Removed `requirements.lock` from the root directory:
  - eliminated documentation-specific (MkDocs) dependencies from the production build path to prevent bloatware

## v3.0.3 (2026-03-12)

### Added

- Added comprehensive `GET /health/detailed` endpoint for subsystem diagnostics:
  - returns slicer configuration availability (Prusa, Orca paths)
  - checks Python subprocess availability and version string
  - reports queue status (length, active jobs, concurrency limits)
  - HTTP `200 OK` when all subsystems healthy, `503 DEGRADED` on failure
  - includes timestamp, uptime, and detailed subsystem breakdown
- Added `requirements.lock` file with pinned Python package versions for reproducible builds:
  - captures exact trimesh, numpy, manifold3d, and geometry library versions
- Enhanced `.env.example` with comprehensive documentation:
  - ADMIN_API_KEY, PORT, body limits, rate limiting, queue configuration
  - Python path override, logging level, optional feature flags

### Changed

- Hardened dependency security via `npm audit fix`:
  - resolved high-severity multer vulnerability (DoS via incomplete cleanup and resource exhaustion)
  - updated multer from `<=2.1.0` to latest patched version
- Exported `getQueueStatus()` function from `app/services/slice/queue.js` for health check integration

### Validation

- Verified `/health` endpoint returns uptime (existing behavior preserved)
- Verified `/health/detailed` endpoint:
  - returns `HTTP 200` with `status: OK` when all subsystems available
  - returns `HTTP 503` with `status: DEGRADED` when Python subprocess unavailable (expected Windows condition)
  - includes valid queue status reporting (length, active jobs, limits)
  - includes valid slicer path and storage directory checks

## v3.0.2 (2026-03-65)

### Changed

- Decomposed large orchestration blocks for maintainability:
  - `app/services/slice.service.js` (pipeline helpers + response builder extraction)
  - `tests/testing-scripts/admin_output_files_test_runner.py` (validation helpers)
  - `tests/testing-scripts/pricing_cycle_test_runner.py` (shared mutation/verification step helpers)
- Split full API matrix testing into dedicated per-engine/per-technology runners:
  - `tests/testing-scripts/full_api_orca_fdm_test_runner.py`
  - `tests/testing-scripts/full_api_prusa_fdm_test_runner.py`
  - `tests/testing-scripts/full_api_prusa_sl1_test_runner.py`
  - kept `tests/testing-scripts/full_api_test_runner.py` as a suite wrapper that executes all three and writes a consolidated summary
- Hardened runtime image contents in `Dockerfile` without changing app behavior:
  - removed npm CLI (`npm` / `npx` / `corepack`) from final runtime stage
  - removed build-only runtime tools (`curl`, `gnupg`) after Node installation in final stage
- Updated API testing guide for the split full API runners and report outputs:
  - `tests/testing-scripts/API Test.md`

### Validation

- Verified syntax/quality checks on updated service and test files.
- Verified one end-to-end FDM slicing smoke request after slice service decomposition (`HTTP 200`).
- Verified rebuilt backend container reached healthy state after Dockerfile hardening changes.

## v3.0.1 (2026-03-05)

### Changed

- Hardened Prusa runtime INI update logic in `app/services/slice/profiles.js`:
  - replaced fragile regex line replacement with line-based key upsert
  - normalized mixed line ending handling (`CRLF` / `LF` / `CR`)
- Updated Python geometry dependency stack in `requirements.txt`:
  - added `mapbox-earcut==1.0.1`
  - updated `manifold3d` to `3.4.0` (Python 3.12-compatible)
- Reduced duplicated endpoint literals in test runners by introducing constants:
  - `tests/testing-scripts/full_api_test_runner.py`
  - `tests/testing-scripts/queue_concurrency_test_runner.py`
- Hardened value parsing against unsafe object stringification:
  - `app/services/slice/value-parsers.js`
  - `app/services/slice/profiles.js`
- Confirmed request-time model transform controls in slicing flow:
  - target size configuration on `X`, `Y`, `Z` axes
  - rotation configuration on `X`, `Y`, `Z` axes
  - orientation preprocessing applied before slicing

### Fixed

- Fixed Prusa SLA runtime profile corruption that produced merged INI keys (e.g. `printer_technology = SLA\rlayer_height = ...`) and caused SLA slicing 500 errors.
- Fixed Docker build failure caused by malformed concatenated requirement line in `requirements.txt`.
- Fixed Docker build dependency resolution error for unavailable `manifold3d==0.0.6` on Python 3.12.

### Validation

- Verified targeted SLA-only manual runs for both supported SLA layer heights:
  - `0.05` -> successful `200` responses with `.sl1` creation
  - `0.025` -> successful `200` responses with `.sl1` creation (after rate-limit cooldown)

## v3.0.0 (2026-03-03)

### Added

- Added dedicated dual-slicer public endpoints:
  - `POST /prusa/slice`
  - `POST /orca/slice`
- Added Orca runtime profile support with separated machine/process configs:
  - `configs/orca/Bambu_P1S_0.4_nozzle.json`
  - `configs/orca/FDM_0.1mm.json`
  - `configs/orca/FDM_0.2mm.json`
  - `configs/orca/FDM_0.3mm.json`
- Refactored deployment channel:
  - `Dockerfile` (Ubuntu 24.04 base)
  - `docker-compose.yml` (side-by-side rollout porting)

### Changed

- Updated slicing architecture from legacy fixed-technology routes to engine-based routing:
  - removed old client contract dependence on `POST /slice/FDM` and `POST /slice/SLA`
  - introduced engine-aware processing (`prusa` / `orca`)
- Updated layer-height validation policy:
  - Prusa endpoint allows `0.025`, `0.05`, `0.1`, `0.2`, `0.3`
  - Orca endpoint allows `0.1`, `0.2`, `0.3`
- Added material-to-technology guardrails for all slice requests:
  - invalid pairings now return explicit mismatch validation errors
- Updated response payload contract for slicing success:
  - includes `slicer_engine` in response
- Reworked runtime path model for slicer configs:
  - Prusa profiles moved under `configs/prusa/`
  - Orca profiles under `configs/orca/`

### Validation

- Verified next-channel runtime with full regression suite:
  - full API matrix runner
  - queue concurrency runner
  - pricing lifecycle runner
  - admin output-files runner

### Documentation

- Refreshed README endpoint documentation to the new API behavior (`/prusa/slice`, `/orca/slice`).
- Updated badges to include OrcaSlicer and next Ubuntu channel visibility.

## v2.3.0 (2026-02-26)

### Changed

- Finalized Docker ↔ local workspace synchronization for active runtime paths:
  - shared bind mounts for `input/`, `output/`, and `configs/`
  - shared app-source mounts for JS/PY runtime code in development compose
- Enforced root-only runtime directory policy:
  - removed legacy app-local runtime folders (`app/input`, `app/output`, `app/configs`)
  - removed legacy app-local pricing file (`app/config/pricing.json`)
  - runtime now uses root `configs/pricing.json` as the single pricing source of truth
- Removed project-level logs folder coupling:
  - deleted `./logs:/app/logs` compose binds
  - removed `/app/logs` creation from image build
- Clarified and enforced generated output naming convention:
  - `InputName-output-<timestamp>.gcode`
  - `InputName-output-<timestamp>.sl1`
- Continued decomposition of the earlier oversized slicing flow (`slicing.js` legacy concept) into focused modules:
  - `app/services/slice.service.js`
  - `app/services/slice/command.js`
  - `app/services/slice/queue.js`
  - `app/services/slice/zip.js`

### Repository policy

- Publishing policy updated for tests and runtime artifact folders:
  - `tests/testing-scripts/` remains publishable
  - `tests/testing-files/` is excluded from publication
  - `input/` and `output/` are kept as empty tracked folders (`.gitkeep` only)

### Documentation

- Updated README and test documentation to reflect:
  - new output filename convention
  - root runtime folders and pricing persistence path
  - test publication/ignore behavior and corrected `testing-files` path naming

## v2.2.2 (2026-02-25)

### Added

- Published previously private API testing scripts as public repository assets.
- Added unified shared test helpers:
  - `tests/testing scripts/common/env_utils.py`
  - `tests/testing scripts/common/http_utils.py`
- Added standardized JSON and Markdown report outputs for test runners under:
  - `tests/testing scripts/results/`

### Changed

- Reorganized test assets into dedicated public structure:
  - `tests/testing scripts/` for runners and docs
  - `tests/testing files/` for sample inputs
- Refactored slicing internals by decomposing large service logic into focused modules:
  - queue handling (`app/services/slice/queue.js`)
  - command execution (`app/services/slice/command.js`)
  - ZIP processing (`app/services/slice/zip.js`)
- Improved Docker runtime path resolution for configuration profiles and pricing persistence.
- Fixed pricing persistence in containerized runtime by writing `pricing.json` to writable config storage (`/app/configs/pricing.json`).
- Restored Docker slicing stability by fixing runtime config profile lookup (`FDM_*.ini`, `SLA_*.ini`).

### Validation

- Verified Docker-based integration runs for:
  - admin output-files flow
  - pricing lifecycle flow
  - queue concurrency flow

## v2.2.1 (2026-02-25)

### Added

- Added `.env.template` with required and optional runtime variables.

### Changed

- Added `dotenv` integration so local `npm start` also loads `.env` values.
- Updated package version to `2.2.1`.

### Documentation

- Added a quick setup section to README covering:
  - how to wire `.env.template` into `.env`
  - runtime `input/`, `output/`, and `configs/` folder roles
  - available built-in config profiles (`FDM`/`SLA` `.ini`) and `pricing.json` behavior

## v2.2.0 (2026-02-24)

### Added

- Added protected admin endpoint for generated artifact discovery:
  - `GET /admin/output-files`
  - requires `x-api-key` (`ADMIN_API_KEY` must be configured)
  - returns file metadata from `output/` (`fileName`, `sizeBytes`, `createdAt`, `modifiedAt`)
- Added integration test runner for admin output file listing:
  - `tests/admin_output_files_test_runner.py`

### Changed

- Updated slicing response contract:
  - removed `download_url` from `POST /slice/FDM` and `POST /slice/SLA` success payloads.
- Tightened slice endpoint flood control:
  - default slice rate limit is now `3 requests / 60 seconds / IP`.
  - applies only to slicing POST endpoints (`POST /slice/FDM`, `POST /slice/SLA`).
- Updated slice queue execution policy:
  - requests are accepted and processed in FIFO arrival order.
  - default queue concurrency is now `1` (`MAX_CONCURRENT_SLICES`).
- Updated pricing PATCH behavior:
  - `PATCH /pricing/:technology/:material` now updates existing materials only.
  - returns `400` when material does not exist for the selected technology.
- Standardized pricing material matching behavior:
  - create/update/delete matching is case-insensitive (`PLA`, `pla`, `pLa` are equivalent).
  - new material keys are stored in canonical uppercase form.
- Improved docs and test guidance:
  - README updated for new admin endpoint and response contract changes.
  - `tests/API Test.md` updated with new admin endpoint test workflow.

### Documentation

- OpenAPI/Swagger updated with:
  - admin endpoint schema for `GET /admin/output-files`
  - PATCH summary/validation notes for existing-material-only updates.

## v2.1.2 (2026-02-23)

### Changed

- Refactored slicing error handling and response mapping for clearer API behavior:
  - invalid archive input now returns `INVALID_SOURCE_ARCHIVE`
  - invalid/non-printable source geometry now returns `INVALID_SOURCE_GEOMETRY`
  - 10-minute processing timeout now returns `FILE_PROCESSING_TIMEOUT` with HTTP `422`
- Hardened ZIP processing with runtime path resolution and retry logic to prevent transient `ENOENT` failures on upload extraction.
- Disabled model-size preflight slicing stop. Requests are no longer rejected solely due to build-volume dimension checks.
- Reduced cognitive complexity in `slice.service.js` by extracting request parsing, ZIP extraction, conversion, orientation, slicer argument building, and error handling into focused helper functions.
- Improved Docker runtime compatibility:
  - fixed Python script/runtime path consistency
- Removed filesystem logging dependency on `/logs`:
  - removed `LOGS_DIR` and `RUNTIME_PRICING_FILE` path usage
  - removed `pricing.runtime.json` fallback/write target
  - switched error logger to console-only structured logging

### Documentation

- Updated README API usage wording and examples for clarity and consistency.
- Updated README behavior notes to reflect current slicing policy (no preflight build-volume stop).
- Added README notes on Python test runner execution and interpreting `tests/results` outputs.

## v2.1.1 (2026-02-21)

### Changed

- Standardized OpenAPI/Swagger pricing paths to canonical uppercase technology routes:
  - `POST /pricing/FDM`
  - `POST /pricing/SLA`
  - `PATCH /pricing/FDM/:material`
  - `PATCH /pricing/SLA/:material`
  - `DELETE /pricing/FDM/:material`
  - `DELETE /pricing/SLA/:material`
- Added npm runtime scripts for faster local process start:
  - `npm start`
  - `npm run dev`
- Added IP-based rate limiting for slicing endpoints (`/slice/FDM`, `/slice/SLA`) with configurable limits.
- Added bounded in-memory slicing queue with configurable concurrency, queue length, and queue timeout.
- Added ZIP archive guard logic to mitigate zip bombs and path traversal:
  - max ZIP entries
  - max cumulative uncompressed size
  - encrypted ZIP rejection
  - unsafe path rejection (`../`, absolute paths)
- Added request size hardening:
  - multipart upload limit for model uploads
  - JSON and urlencoded body size limits
- Hardened monitoring exposure by adding Nginx Basic Auth requirement in `ops/monitoring/setup-monitoring.sh` and monitor vhost template.

### Documentation

- Clarified in README that pricing technology path segments are case-sensitive and canonicalized as uppercase (`FDM`, `SLA`).
- Added optional local Node runtime instructions (`npm start`, `npm run dev`) to README.
- Added security/hardening configuration details to README (rate limit, queue settings, ZIP limits, body/upload limits, monitoring Basic Auth usage).

## v2.1.0 (2026-02-20)

### Changed

- Removed legacy `POST /slice` endpoint from the API routing layer.
- Removed deprecated `/slice` operation from OpenAPI/Swagger documentation.
- Kept slicing contract explicit with dedicated endpoints only:
  - `POST /slice/fdm`
  - `POST /slice/sla`

### Documentation

- Updated endpoint documentation to reflect explicit FDM/SLA routing.
- Added retroactive release notes for historical tags.

## v2.0.0 (2026-02-20)

### Stable release

- Stabilized v2 baseline and refreshed release documentation.
- Strengthened public deployment/security guidance in docs.
- Tag message: `v2.0.0 stable release`.

## v1.1.2 (2026-02-19)

### Docs patch (v1.1.2)

- README patch release.
- Tag message: `README.md patch v1.1.2`.

## v1.1.1 (2026-02-19)

### Docs patch (v1.1.1)

- README patch release.
- Tag message: `README.md patch v1.1.1`.

## v1.1.0 (2026-02-19)

### Added

- Endpoint expansion and API structure improvements.
- Public README and project branding update (logo).

### Changed (v1.1.0)

- Refactored large `server.js` into a modular ecosystem.
- Tag message: `Important update v1.1.0: decoupled the big server.js file into a whole ecosystem! New endpoints added!`.

## v1.0.0 (2026-02-19)

### Release

- First stable release for FDM/SLA workflows on CAD and direct 3D inputs.
- Added logging system and GitHub Actions VPS deployment workflow.
- Tag message: `v1.0.0 release`.

## v0.9.2 (2026-02-18)

### Milestone (v0.9.2)

- Added `.zip` input support (first valid supported file in archive is processed).
- Continued work on `.igs/.iges` and archive input handling.
- Tag message: `v0.9.2 milestone`.

## v0.9.1 (2026-02-17)

### Milestone (v0.9.1)

- Accepted `.obj` flow with conversion of incoming models to `.stl`.
- Tag message: `v0.9.1 milestone`.

## v0.9.0 (2026-02-17)

### Milestone (v0.9.0)

- Early SLA price prediction support for `.stl`, `.3mf`, and `.obj`.
- Tag message: `v0.9.0 milestone`.
