#!/usr/bin/env bash
# Checks, on an installed node, that the gateway sends the configured
# OpenRouter provider routing rule with both kinds of request: chat turns and
# llm-task calls. openrouter-routing-probe.mjs runs the installed OpenClaw on a
# copy of the rendered config and reads the requests it makes, next to a
# control copy of the runtime whose OpenRouter plugin is as packaged; there the
# llm-task request must lack the rule, or the probe could not fail.
# The probe runs as the service user with the gateway's own node binary.
# Run as root. Usage: verify-openrouter-routing.sh [restore-packaged-plugin]
# restore-packaged-plugin checks nothing: it takes the patch out of the
# installed runtime, which leaves it as a release without the patch installed it.
set -euo pipefail
trap 'echo "::error::$0 failed at line $LINENO: $BASH_COMMAND"' ERR

here="$(cd "$(dirname "$0")" && pwd)"
patches="$here/../../src/openclaw/runtime-patches.ts"
gateway_unit=sovereign-openclaw-gateway.service
service_user="${SERVICE_USER:-sovereign-node}"
openclaw_home="${OPENCLAW_SERVICE_HOME:-/var/lib/sovereign-node/openclaw-home}"
openclaw_config="$openclaw_home/.openclaw/openclaw.json5"
mode="${1:-verify}"
plugin=dist/extensions/openrouter/index.js

pid="$(systemctl show -p MainPID --value "$gateway_unit")"
if [[ -z "$pid" || "$pid" == "0" ]]; then
  echo "::error::$gateway_unit has no main process"
  exit 1
fi
node_bin="$(readlink -f "/proc/$pid/exe")"
# The unit runs [<node>] <openclaw> gateway run ...; the gateway retitles its
# process, so /proc/<pid>/cmdline no longer carries the entry.
exec_start="$(systemctl show -p ExecStart --value "$gateway_unit")"
openclaw_entry=""
read -r -a words <<<"$(sed -n 's/.*argv\[\]=\([^;]*\);.*/\1/p' <<<"$exec_start")"
for word in "${words[@]}"; do
  [[ "$word" == "gateway" ]] && break
  resolved="$(readlink -f "$word" || true)"
  if [[ "$resolved" == */openclaw.mjs ]]; then
    openclaw_entry="$resolved"
    break
  fi
done
if [[ -z "$openclaw_entry" ]]; then
  echo "::error::cannot find openclaw.mjs in the ExecStart of $gateway_unit: $exec_start"
  exit 1
fi
package_root="$(dirname "$openclaw_entry")"
runtime_dir="$(dirname "$(dirname "$package_root")")"
echo "gateway: $node_bin $openclaw_entry"

sha_of() { sha256sum "$1" | cut -d' ' -f1; }
expected_sha() { sed -n "s/^ *$1: \"\([0-9a-f]\{64\}\)\",\$/\1/p" "$patches"; }

restore_packaged_plugin() {
  sed -i '/^\t*wrapSimpleCompletionStreamFn: /d' "$1/$plugin"
  if [[ "$(sha_of "$1/$plugin")" != "$(expected_sha originalSha256)" ]]; then
    echo "::error::$1/$plugin without the patch is not the file the OpenClaw package ships"
    exit 1
  fi
}

if [[ "$(sha_of "$package_root/$plugin")" != "$(expected_sha patchedSha256)" ]]; then
  echo "::error::$package_root/$plugin is not the patched plugin"
  exit 1
fi
case "$mode" in
  verify) ;;
  restore-packaged-plugin)
    restore_packaged_plugin "$package_root"
    echo "restored the packaged $package_root/$plugin"
    exit 0
    ;;
  *)
    echo "unknown mode: $mode" >&2
    exit 64
    ;;
esac

# The checkout sits under /home, which the service user may not read.
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
control_root="$scratch/control-runtime/node_modules/openclaw"
cp -a "$runtime_dir" "$scratch/control-runtime"
restore_packaged_plugin "$control_root"
for name in openrouter-routing-probe.mjs openrouter-redirect-preload.mjs; do
  install -m 0644 "$here/$name" "$scratch/$name"
done
install -m 0600 -o "$service_user" "$openclaw_config" "$scratch/openclaw.json5"
install -d -m 0700 -o "$service_user" "$scratch/work"
chown "$service_user:" "$scratch"
probe_rc=0
(cd "$scratch" && sudo -u "$service_user" -- env -i PATH=/usr/local/bin:/usr/bin:/bin \
  "$node_bin" "$scratch/openrouter-routing-probe.mjs" \
  "$openclaw_entry" "$control_root/openclaw.mjs" \
  "$scratch/openclaw.json5" "$scratch/work") >"$scratch/summary.json" || probe_rc=$?
jq . "$scratch/summary.json" || cat "$scratch/summary.json"
if [[ "$probe_rc" -ne 0 ]]; then
  for log in "$scratch"/work/*/gateway.log; do
    [[ -f "$log" ]] || continue
    echo "=== $log ==="
    tail -n 80 "$log"
  done
  exit 1
fi
