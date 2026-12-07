#!/usr/bin/env bash
# Private A/B of slicer 3.11.0 before publication. A = the live 3.10.0 image as it is;
# B = the same image with every changed application file bind-mounted read-only over
# /app (patch/MAP from make-patch-311.sh); C (optional) = B + PYTHON_HELPER_ZYGOTE=on.
# No published port, internal network, throwaway keys. No secret is printed.
#
# The container, network and compose project keep the 3.9.0/3.10.0 names
# (r3d-s390-private, r3d-s390-internal, project r3d-s390): compose.private.yml
# hard-codes container_name and the network name, and ab-client.js/lane-probe.js
# address r3d-s390-private. Only the work dir is this release's own.
#
# Usage: ab-311.sh <prepare|side A|B|C|heavy A|B|C|lane A|B|C|ready-generation B|compare|down>
#   prepare             throwaway env, data dirs, the patch (sha256-checked), compose overrides,
#                       the corpus (make-corpus.js + make-heavy-311.py, inside the image, no network)
#   side S              catalogue, capabilities and the corpus twice (heavy cases and the bomb skipped)
#   heavy S             each heavy case in a fresh container (900 s case timeout)
#   lane S              lane-probe.js: /ready while the normal slot AND the lane are busy
#                       (B and C: 200 throughout; A: 503 seen)
#   ready-generation B  B's catalogue_sha256 / body_sha256 (v2, v3) and measurement_generation
#   compare             A<->B (generation and service_version may move) and B<->C (strict)
#   down                remove the private project, network, work dir and throwaway keys
# Environment: R3D_S390_MEMORY_BYTES (default 3 GiB; heavy cases may need 6 GiB, raise it
# only after `run-private-ab.sh --execute heavy-gate` passes).
set -uo pipefail
IMG="ghcr.io/botond1/3d-printer-slicer-api@sha256:d120fb2a4c48a660ae21c6335ab84ad0bcb36572f3ddd0d92ba0f75a95e56bcb"
CTL=/root/r3d-311-control-20261207
AB=$CTL/pack/private-ab
PATCH_SRC=$CTL/pack/patch
KEYS=/root/r3d-s390-keys/private.env
WORK=/srv/r3d-s311-ab
PRIV=r3d-s390-private
CONFIGS=/opt/rocket3d/slicer-api-5794efad764af0eb79a52747ce123c5e60c5ac44/configs
SKIP="bomb3mf-auto,ellipsoid540k-auto,ellipsoid540k-open-preserve,ellipsoid540k-open-auto,pillars900-open-preserve"
HEAVY="ellipsoid540k-auto,ellipsoid540k-open-preserve,ellipsoid540k-open-auto,pillars900-open-preserve,ellipsoid200k-3mf-auto,ellipsoid500k-3mf-auto,multipart150k-3mf-preserve"
SKIP="$SKIP,ellipsoid200k-3mf-auto,ellipsoid500k-3mf-auto,multipart150k-3mf-preserve"
MEM="${R3D_S390_MEMORY_BYTES:-3221225472}"

abc() { # the measurement client: same image, internal network, read-only
  docker run --rm --name "r3d-s390-ab-client-$$-$RANDOM" \
    --network r3d-s390-internal --env-file "$KEYS" -e AB_CAPABILITIES_EXPECT=200 \
    --read-only --user 999:999 --cap-drop ALL --security-opt no-new-privileges:true \
    --tmpfs /tmp:rw,nosuid,nodev,noexec,size=16m \
    --memory 512m --cpus 0.5 --pids-limit 64 --oom-score-adj 1000 \
    -v "$AB":/client:ro -v "$WORK/corpus":/corpus:ro -v "$WORK/out":/out \
    --entrypoint node "$IMG" "$@"
}
offline() { # offline <entrypoint> <args...>: no network, writes only where mounted
  docker run --rm --network none --read-only --user 999:999 --cap-drop ALL --security-opt no-new-privileges:true \
    --tmpfs /tmp:rw,nosuid,nodev,noexec,size=64m --memory 2g --cpus 1 \
    -v "$AB":/client:ro -v "$WORK/corpus":/corpus -v "$WORK/out":/out \
    --entrypoint "$1" "$IMG" "${@:2}"
}
step() { echo "=== $(date -u +%H:%M:%S) $*"; "$@"; local rc=$?; echo "=== exit $rc ($1 ${2:-} ${3:-} ${4:-})"; return $rc; }
state() { docker inspect -f '{{.State.Status}} oom={{.State.OOMKilled}} restarts={{.RestartCount}}' $PRIV; }
peak() { cat "/sys/fs/cgroup/system.slice/docker-$(docker inspect -f '{{.Id}}' $PRIV).scope/memory.peak" 2>/dev/null; }
wait_healthy() { for _ in $(seq 1 60); do [ "$(docker inspect -f '{{.State.Health.Status}}' $PRIV 2>/dev/null)" = "healthy" ] && return 0; sleep 5; done; return 1; }
need_side() { case "${1:-}" in A|B|C) ;; *) echo "STOP side must be A, B or C"; exit 2 ;; esac; }
up() { # up A|B|C
  local files=(-f "$AB/compose.private.yml")
  case "$1" in
    B) files+=(-f "$CTL/compose.patch.yml") ;;
    C) [ -f "$WORK/patch/app/helper_zygote.py" ] || { echo "STOP side C needs app/helper_zygote.py in the patch"; exit 1; }
       files+=(-f "$CTL/compose.patch.yml" -f "$CTL/compose.zygote.yml") ;;
  esac
  R3D_S390_IMAGE="$IMG" R3D_S390_CHILD_OOM_SCORE_ADJ=1000 R3D_S390_ENV_FILE="$KEYS" R3D_S390_CONFIGS_DIR="$CONFIGS" \
    R3D_S390_MEMORY_BYTES="$MEM" docker compose -p r3d-s390 "${files[@]}" up --detach --pull never --force-recreate
  [ "$(docker inspect --format '{{.HostConfig.OomScoreAdj}}' $PRIV)" = "1000" ] || { echo "STOP oom_score_adj"; exit 1; }
  [ -z "$(docker port $PRIV)" ] || { echo "STOP a port is published"; exit 1; }
  wait_healthy || { echo "STOP not healthy"; docker logs --tail 30 $PRIV 2>&1 | cut -c1-300; exit 1; }
  local zygote; zygote="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' $PRIV | grep -c '^PYTHON_HELPER_ZYGOTE=on$')"
  echo "up $1: $(docker inspect -f '{{.Config.Image}} mem={{.HostConfig.Memory}}' $PRIV) mounts=$(docker inspect -f '{{len .Mounts}}' $PRIV) zygote=$zygote"
}

case "${1:-}" in
  prepare)
    [ -f "$PATCH_SRC/MAP" ] && [ -f "$PATCH_SRC/MANIFEST" ] || { echo "STOP copy make-patch-311.sh's output to $PATCH_SRC first"; exit 1; }
    ( cd "$PATCH_SRC" && sha256sum --quiet -c MANIFEST ) || { echo "STOP the patch does not match its MANIFEST"; exit 1; }
    [ ! -e "$WORK" ] || { echo "STOP $WORK exists"; exit 1; }
    bash "$AB/run-private-ab.sh" --execute prepare || exit 1
    printf 'EXPORT_ROUTE_ENABLED=true\nARTIFACT_TTL_MS=3600000\nMAX_UPLOAD_BYTES=125829120\nSLICE_SERVICE_WOOCOMMERCE_API_KEY_PREVIOUS=%s\n' "$(openssl rand -hex 32)" >> "$KEYS"
    install -d -m 0755 "$WORK"
    install -d -o 999 -g 999 -m 0700 "$WORK/out"
    install -d -o 999 -g 999 -m 0755 "$WORK/corpus"
    cp -r "$PATCH_SRC" "$WORK/patch"
    chmod -R a+rX "$WORK/patch"
    { echo "services:"; echo "  private:"; echo "    volumes:"
      while read -r name target; do
        [ -f "$WORK/patch/$name" ] || { echo "missing patch $name" >&2; exit 1; }
        printf '      - type: bind\n        source: %s\n        target: %s\n        read_only: true\n' "$WORK/patch/$name" "$target"
      done < "$WORK/patch/MAP"; } > "$CTL/compose.patch.yml" || exit 1
    echo "patch binds: $(grep -c 'type: bind' "$CTL/compose.patch.yml")"
    if [ -f "$WORK/patch/app/helper_zygote.py" ]; then
      printf 'services:\n  private:\n    environment:\n      PYTHON_HELPER_ZYGOTE: "on"\n' > "$CTL/compose.zygote.yml"
      echo "side C prepared (PYTHON_HELPER_ZYGOTE=on)"
    else
      rm -f "$CTL/compose.zygote.yml"; echo "no app/helper_zygote.py in the patch: side C is not available"
    fi
    step offline node /client/make-corpus.js /corpus || exit 1
    step offline python3 -I -B /client/make-heavy-311.py /corpus || exit 1
    chmod -R a+rX "$WORK/corpus"
    ;;
  side)
    S="${2:-}"; need_side "$S"; up "$S"
    step abc /client/ab-client.js ready 5 "$S"
    step abc /client/ab-client.js catalogue "$S"
    step abc /client/ab-client.js capabilities "$S"
    for run in 1 2; do
      step abc /client/ab-client.js corpus "$S" "$run" --skip "$SKIP"
      echo "state run $run: $(state) peak=$(peak)"
    done
    docker logs $PRIV > "$CTL/log-side-$S.txt" 2>&1
    ;;
  heavy)
    S="${2:-}"; need_side "$S"
    for id in ${HEAVY//,/ }; do
      up "$S"
      step abc /client/ab-client.js corpus "$S" 1 --only "$id"
      echo "heavy $S $id: $(state) peak=$(peak)"
      docker logs $PRIV > "$CTL/log-heavy-$S-$id.txt" 2>&1
    done
    ;;
  lane)
    S="${2:-}"; need_side "$S"; up "$S"
    step abc /client/lane-probe.js "$S"; rc=$?
    docker logs $PRIV > "$CTL/log-lane-$S.txt" 2>&1
    echo "lane $S: $([ "$rc" -eq 0 ] && echo PASS || echo "FAIL (exit $rc)")"
    exit "$rc"
    ;;
  ready-generation)
    [ "${2:-}" = "B" ] || { echo "usage: ab-311.sh ready-generation B"; exit 2; }
    up B
    step abc /client/ab-client.js catalogue B || exit 1
    step abc /client/ab-client.js capabilities B || exit 1
    step abc /client/ab-client.js golden-values B
    ;;
  compare)
    docker run --rm --network none --read-only --user 999:999 --cap-drop ALL -e AB_GENERATION_MOVES=1 \
      -v "$AB":/client:ro -v "$WORK/corpus":/corpus:ro -v "$WORK/out":/out \
      --entrypoint node "$IMG" /client/ab-client.js compare A B; echo "compare A B exit=$?"
    if [ -d "$WORK/out/C" ]; then
      docker run --rm --network none --read-only --user 999:999 --cap-drop ALL \
        -v "$AB":/client:ro -v "$WORK/corpus":/corpus:ro -v "$WORK/out":/out \
        --entrypoint node "$IMG" /client/ab-client.js compare B C; echo "compare B C exit=$?"
    fi
    ;;
  down)
    R3D_S390_IMAGE=unused R3D_S390_ENV_FILE="$KEYS" R3D_S390_CONFIGS_DIR="$CONFIGS" \
      docker compose -p r3d-s390 -f "$AB/compose.private.yml" down --volumes --timeout 30
    docker network inspect r3d-s390-internal >/dev/null 2>&1 && docker network rm r3d-s390-internal
    rm -r -- /srv/r3d-s390-private "$WORK"
    shred -u "$KEYS" && rmdir /root/r3d-s390-keys
    docker ps -a --format '{{.Names}}' | grep -c 'r3d-s390' || true
    ;;
  *) sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
