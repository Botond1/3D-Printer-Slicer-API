#!/usr/bin/env bash
# Workstation helper of the 3.11.0 private A/B: the patch directory side B mounts.
#
# Usage: make-patch-311.sh <repo root> <base ref> <new out dir>
#   <base ref>  the 3.10.0 source of the image side A runs (2dfde7822349913fdf6cf74506cd86b2911184b1)
#
# Reads (never writes) the repository: `git diff --name-status <base> -- app` for
# tracked changes (base vs the working tree) and `git ls-files --others
# --exclude-standard -- app` for new files not yet tracked. Every added or
# modified app/ file is copied to <out>/app/<path>; <out>/MAP gets one line
# "app/<path> /app/<path>" (the image copies app/ to /app); <out>/MANIFEST holds
# sha256sum lines for `sha256sum -c` on the VPS. A deleted or renamed app/ file
# cannot be expressed by a read-only bind mount: the script stops.
# Copy the whole <out> dir to $CTL/pack/patch on the VPS (ab-311.sh prepare installs it).
set -euo pipefail

REPO="${1:-}"; BASE="${2:-}"; OUT="${3:-}"
[ -n "$REPO" ] && [ -n "$BASE" ] && [ -n "$OUT" ] || { echo "usage: make-patch-311.sh <repo root> <base ref> <new out dir>" >&2; exit 2; }
[ -d "$REPO/app" ] || { echo "STOP $REPO has no app/ dir" >&2; exit 2; }
[ ! -e "$OUT" ] || { echo "STOP $OUT exists" >&2; exit 2; }

changes="$(git -C "$REPO" diff --name-status --no-renames "$BASE" -- app)"
untracked="$(git -C "$REPO" ls-files --others --exclude-standard -- app)"
files=()
while IFS=$'\t' read -r status path; do
  [ -n "${status:-}" ] || continue
  case "$status" in
    A|M) files+=("$path") ;;
    *) echo "STOP $status $path: only added or modified files can be bind-mounted" >&2; exit 3 ;;
  esac
done <<< "$changes"
while IFS= read -r path; do
  [ -n "$path" ] && files+=("$path")
done <<< "$untracked"
[ "${#files[@]}" -gt 0 ] || { echo "STOP no app/ file differs from $BASE" >&2; exit 3; }

mkdir -p "$OUT"
: > "$OUT/MAP"
for path in "${files[@]}"; do
  case "$path" in app/*) ;; *) echo "STOP unexpected path $path" >&2; exit 3 ;; esac
  case "$path" in *' '*|*'..'*) echo "STOP unsafe path $path" >&2; exit 3 ;; esac
  case "$path" in */__pycache__/*|*.pyc) continue ;; esac
  mkdir -p "$OUT/$(dirname "$path")"
  cp -p -- "$REPO/$path" "$OUT/$path"
  printf '%s /app/%s\n' "$path" "${path#app/}" >> "$OUT/MAP"
done
( cd "$OUT" && cut -d' ' -f1 MAP | xargs sha256sum > MANIFEST )
echo "patch: $(wc -l < "$OUT/MAP") file(s) against $BASE in $OUT"
cat "$OUT/MAP"
if grep -q '^app/helper_zygote.py ' "$OUT/MAP"; then echo "side C is possible (app/helper_zygote.py present)"; else echo "no app/helper_zygote.py: side C will refuse to start"; fi
