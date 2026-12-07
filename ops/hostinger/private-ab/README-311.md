# Slicer 3.11.0: private A/B and cutover (operator sequence)

A = the live 3.10.0 image (`sha256:d120fb2a…6bcb`) as it is. B = the same image with the
3.11.0 application files bind-mounted read-only over `/app`. C (optional) = B +
`PYTHON_HELPER_ZYGOTE=on`; it starts only when the patch carries `app/helper_zygote.py`.
The private container keeps the 3.10.0 names (`r3d-s390-private`, network
`r3d-s390-internal`, project `r3d-s390`): `compose.private.yml` hard-codes them.
Nothing here touches the live container until step 9.

## On the workstation

1. `bash ops/hostinger/private-ab/make-patch-311.sh <repo> 2dfde7822349913fdf6cf74506cd86b2911184b1 <out>`
   (reads `git diff --name-status` and untracked `app/` files; writes `<out>/app/…`, `MAP`, `MANIFEST`).
2. `python3 -I ops/hostinger/cutover/make-controls-311.py <dir>` and note the two SHA-256 lines.

## On the VPS (CTL=/root/r3d-311-control-20261207)

3. Copy into `$CTL/pack/`: `private-ab/` (ab-311.sh, ab-client.js, lane-probe.js, make-corpus.js,
   make-heavy-311.py, compose.private.yml, run-private-ab.sh), `patch/` (step 1),
   `cutover/` (deploy-311.sh, make-controls-311.py).
4. `bash $CTL/pack/private-ab/ab-311.sh prepare`: MANIFEST check, throwaway keys, compose
   overrides, corpus built inside the image without network (prints file hashes).
5. `ab-311.sh side A`, `side B` (and `side C`), then `heavy A`, `heavy B`, `lane A`, `lane B`.
   Heavy cases at 6 GiB only with `R3D_S390_MEMORY_BYTES=6442450944` after
   `run-private-ab.sh --execute heavy-gate`.
6. `ab-311.sh compare`: A↔B with the generation allowed to move; B↔C strict when C ran.
7. `ab-311.sh ready-generation B`: paste the printed `catalogue_sha256` / `body_sha256` /
   `body_bytes` (v2, v3) into `tests/golden/catalogue-3.11.0.json` and
   `CATALOGUE_SHA256_3_11_0`; diff `out/B/golden-rows.json` against the golden rows.
8. `ab-311.sh down` once the evidence is copied off.

## Cutover (owner's word only)

9. `mkdir -p $CTL/models`; copy `cube.stl`, `block.stl` from
   `/root/r3d-310-control-20261116/models`; `python3 -I $CTL/pack/cutover/make-controls-311.py $CTL/models`
   (hashes must equal step 2). Then `deploy-311.sh --execute capture` (8 slices on 3.10.0),
   `deploy-311.sh deploy <ref> <sha> <generation>` (dry run), then with `--execute`.
   Rollback: `deploy-311.sh --execute rollback`.

## What PASS means

- **compare A↔B** exit 0: every case `equal`. The only allowed move is
  `measurement_generation` (one value per side, different) and `service_version`; every other
  receipt identity field, status/errorCode, and both catalogues (rows without the generation)
  equal; print time and grams of B inside A's band (±1 % or A's own spread).
- **heavy**: every case answered on both sides with equal identity; the 3MF cases are expected
  much faster on B (`elapsed_ms`), facts unchanged. A case killed by memory is "not measured".
- **lane A** shows a 503 while the big job and the lane job run; **lane B/C** exit 0: every
  `/ready` poll in that window 200, the cube finishes before the pillars.
- **ready-generation B**: rows and `/capabilities` carry one generation, equal to
  `d3a9af1e…92ee` (the golden); exit 0.
- **deploy-311.sh** prints `PASS post-checks`: same catalogue rows on the new generation,
  control facts inside the capture's ±1 %, `/ready` 200 after the slices, 5 inspections logged.
  Anything else prints STOP; rollback is the operator's decision.
