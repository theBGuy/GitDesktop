#!/usr/bin/env bash
# Run from the repo root. Reject bundled libwayland-client and $APPDIR-derived
# variables that the startup scripts or the launcher binary set outside the
# `allowed` list below (exactly the union of agent.rs's child-env tables).
# Check the bundled AppRun and the cached and executed copies of linuxdeploy
# and the AppImage plugin. CI requires their pin exports.
# Check the pinned runtime input; CI also requires its pin exports.
set -euo pipefail

appimage=$(find src-tauri/target/release/bundle/appimage -maxdepth 1 -name '*.AppImage' -print -quit 2>/dev/null || true)
if [ -z "$appimage" ]; then
  echo "No AppImage found under src-tauri/target/release/bundle/appimage"
  exit 1
fi
workdir=$(mktemp -d)
cp "$appimage" "$workdir/app.AppImage"
chmod +x "$workdir/app.AppImage"
# --appimage-extract avoids FUSE, which GitHub runners don't provide.
(cd "$workdir" && ./app.AppImage --appimage-extract >/dev/null)
[ -f "$workdir/squashfs-root/AppRun" ] && [ -r "$workdir/squashfs-root/AppRun" ] &&
  [ -x "$workdir/squashfs-root/AppRun" ] || {
  echo "FAIL: the bundle has no readable, executable AppRun entry point"
  exit 1
}
wrapped="$workdir/squashfs-root/AppRun.wrapped"
[ ! -e "$wrapped" ] && [ ! -L "$wrapped" ] || { [ -f "$wrapped" ] && [ -x "$wrapped" ]; } || {
  echo "FAIL: the bundle's AppRun.wrapped launcher is not an executable file"
  exit 1
}
# Match any soname: a bundled copy breaks EGL wherever it is placed.
found=$(find "$workdir/squashfs-root" -name 'libwayland-client.so*' -print -quit)
if [ -n "$found" ]; then
  echo "FAIL: $(basename "$appimage") bundles $found"
  exit 1
fi
echo "OK: $(basename "$appimage") does not bundle libwayland-client"
# A CLI bump that renames a cached tool, or a moved tool directory, silently
# bypasses the seed. The pins must match the executed tool and bundled launcher.
tools_dir="src-tauri/target/release/bundle/appimage/tools"
require_linuxdeploy_entry() {
  local dir=$1 suffix=$2 expected=$3 tool
  local entries=()
  for tool in "$dir"/linuxdeploy-*"$suffix"; do
    [ -e "$tool" ] || [ -L "$tool" ] || continue
    case "${tool##*/}" in linuxdeploy-plugin-*) continue ;; esac
    entries+=("${tool##*/}")
  done
  if [ "${#entries[@]}" -ne 1 ] || [ "${entries[0]}" != "$expected" ]; then
    echo "FAIL: expected only $expected in $dir; found:"
    if [ "${#entries[@]}" -eq 0 ]; then
      echo "none"
    else
      printf '%s\n' "${entries[@]}"
    fi
    exit 1
  fi
}

require_pinned_hash() {
  local file=$1 expected=$2 hash
  if [ ! -f "$file" ] || ! hash=$(sha256sum "$file" 2>/dev/null); then
    echo "FAIL: missing or unreadable pinned tool $file"
    exit 1
  fi
  hash="${hash%% *}"
  if [ "$hash" != "$expected" ]; then
    echo "FAIL: expected SHA256 $expected for $file; found $hash"
    exit 1
  fi
}

if [ -n "${GD_LINUXDEPLOY_PIN:-}" ]; then
  if [ -z "${GD_LINUXDEPLOY_SHA256:-}" ]; then
    echo "FAIL: GD_LINUXDEPLOY_PIN=$GD_LINUXDEPLOY_PIN without GD_LINUXDEPLOY_SHA256"
    exit 1
  fi
  cache_dir="${XDG_CACHE_HOME:-$HOME/.cache}/tauri"
  linuxdeploy_dir="${GD_LINUXDEPLOY_PIN%.AppImage}"
  require_linuxdeploy_entry "$cache_dir" "" "$linuxdeploy_dir"
  cached="$cache_dir/$linuxdeploy_dir/$GD_LINUXDEPLOY_PIN"
  require_pinned_hash "$cached" "$GD_LINUXDEPLOY_SHA256"
  require_linuxdeploy_entry "$tools_dir" ".AppImage" "$GD_LINUXDEPLOY_PIN"
  executed="$tools_dir/$GD_LINUXDEPLOY_PIN"
  if [ ! -f "$executed" ] \
    || ! linuxdeploy_marker=$(od -An -tx1 -j8 -N3 "$executed" | awk '{$1=$1; print}') \
    || [ "$linuxdeploy_marker" != "00 00 00" ]; then
    echo "FAIL: expected 00 00 00 at offset 8 in $executed; found ${linuxdeploy_marker:-none}"
    exit 1
  fi
  reference="$workdir/$GD_LINUXDEPLOY_PIN"
  if ! cp "$cached" "$reference" \
    || ! dd if=/dev/zero of="$reference" bs=1 count=3 seek=8 conv=notrunc status=none; then
    echo "FAIL: could not create the patched reference from $cached"
    exit 1
  fi
  if ! cmp "$reference" "$executed"; then
    echo "FAIL: $executed does not match the pinned $cached with bytes 8-10 zeroed"
    exit 1
  fi
  echo "OK: the bundler ran the pinned $GD_LINUXDEPLOY_PIN"
elif [ "${GITHUB_ACTIONS:-}" = "true" ]; then
  echo "FAIL: the pin-linuxdeploy action did not export GD_LINUXDEPLOY_PIN"
  exit 1
fi
if [ -n "${GD_APPRUN_SHA256:-}" ]; then
  launcher="$workdir/squashfs-root/AppRun.wrapped"
  if [ ! -e "$launcher" ] && [ ! -L "$launcher" ]; then
    launcher="$workdir/squashfs-root/AppRun"
  fi
  launcher_hash=$(sha256sum "$launcher" 2>/dev/null) || launcher_hash=none
  launcher_hash="${launcher_hash%% *}"
  if [ "$launcher_hash" != "$GD_APPRUN_SHA256" ]; then
    echo "FAIL: the bundled AppRun launcher is not the pinned build"
    echo "$launcher_hash"
    exit 1
  fi
  echo "OK: the bundled AppRun launcher is the pinned build"
elif [ "${GITHUB_ACTIONS:-}" = "true" ]; then
  echo "FAIL: the pin-linuxdeploy action did not export GD_APPRUN_SHA256"
  exit 1
fi

require_appimage_plugin_entry() {
  local dir=$1 expected=$2 tool
  local plugin_files=()
  for tool in "$dir"/linuxdeploy-plugin-appimage*; do
    [ -e "$tool" ] || [ -L "$tool" ] || continue
    plugin_files+=("${tool##*/}")
  done
  if [ "${#plugin_files[@]}" -ne 1 ] || [ "${plugin_files[0]}" != "$expected" ]; then
    echo "FAIL: expected only $expected in $dir; found:"
    if [ "${#plugin_files[@]}" -eq 0 ]; then
      echo "none"
    else
      printf '%s\n' "${plugin_files[@]}"
    fi
    exit 1
  fi
}

# The plugin is not dd-patched: its cached and executed bytes must still match the seed.
if [ -n "${GD_PLUGIN_APPIMAGE_SHA256:-}" ]; then
  cache_dir="${XDG_CACHE_HOME:-$HOME/.cache}/tauri"
  plugin_dir="linuxdeploy-plugin-appimage-x86_64"
  require_appimage_plugin_entry "$cache_dir" "$plugin_dir"
  plugin="linuxdeploy-plugin-appimage.AppImage"
  require_pinned_hash "$cache_dir/$plugin_dir/$plugin" "$GD_PLUGIN_APPIMAGE_SHA256"
  require_appimage_plugin_entry "$tools_dir" "$plugin"
  require_pinned_hash "$tools_dir/$plugin" "$GD_PLUGIN_APPIMAGE_SHA256"
  echo "OK: the cached and executed AppImage plugin copies match the pinned build"
elif [ "${GITHUB_ACTIONS:-}" = "true" ]; then
  echo "FAIL: the pin-linuxdeploy action did not export GD_PLUGIN_APPIMAGE_SHA256"
  exit 1
fi

# Input-side only: appimagetool writes sections into the embedded runtime,
# so the bundle's runtime bytes can't be compared against this pin.
if [ -n "${GD_RUNTIME_SHA256:-}" ]; then
  runtime_hash=$(sha256sum "${LDAI_RUNTIME_FILE:-}" 2>/dev/null) || runtime_hash=none
  runtime_hash="${runtime_hash%% *}"
  if [ "$runtime_hash" != "$GD_RUNTIME_SHA256" ]; then
    echo "FAIL: LDAI_RUNTIME_FILE is missing or is not the pinned runtime"
    echo "$runtime_hash"
    exit 1
  fi
  echo "OK: the AppImage runtime input is the pinned build"
elif [ "${GITHUB_ACTIONS:-}" = "true" ]; then
  echo "FAIL: the pin-linuxdeploy action did not export GD_RUNTIME_SHA256"
  exit 1
fi

# Every variable a startup script or the launcher binary points into the bundle
# must also be stripped from the environment of the tools we spawn; this list
# exactly mirrors the union of APPDIR_PATHLIST_VARS + APPDIR_SCALAR_VARS in
# src-tauri/src/agent.rs, enforced by check-appimage-env-twins.mjs.
# Scans the generated AppRun wrapper, its hooks, and the NAME=%s environment
# strings in the binary launcher (AppRun.wrapped, or AppRun itself when it is
# a binary); each of those counts as $APPDIR-derived, since the launcher fills
# that leading %s with its own directory. Script shape limit: only single-line
# `export NAME=…` is matched — `NAME=…; export NAME` and `declare -x` are out
# of scope (linuxdeploy emits single-line exports).
allowed=" LD_LIBRARY_PATH PATH XDG_DATA_DIRS GTK_PATH"
allowed="$allowed GST_PLUGIN_SYSTEM_PATH GST_PLUGIN_SYSTEM_PATH_1_0"
allowed="$allowed GI_TYPELIB_PATH"
allowed="$allowed PYTHONHOME PYTHONPATH PERLLIB QT_PLUGIN_PATH"
allowed="$allowed GSETTINGS_SCHEMA_DIR GTK_EXE_PREFIX GTK_DATA_PREFIX"
allowed="$allowed GTK_IM_MODULE_FILE GDK_PIXBUF_MODULE_FILE"
allowed="$allowed GIO_EXTRA_MODULES GIO_MODULE_DIR"
allowed="$allowed APPDIR " # expected hook re-export, also stripped from children
scripts=0
unknown=""
for script in "$workdir"/squashfs-root/AppRun "$workdir"/squashfs-root/apprun-hooks/*.sh; do
  [ -f "$script" ] || continue
  scripts=$((scripts + 1))
  # -I so a binary AppRun yields no matches instead of "Binary file matches".
  if ! exported=$( { grep -IE '^[[:space:]]*export[[:space:]]+[A-Za-z_][A-Za-z0-9_]*=.*\$\{?APPDIR' "$script" || [ $? -eq 1 ]; } \
    | sed -E 's/^[[:space:]]*export[[:space:]]+([A-Za-z_][A-Za-z0-9_]*)=.*/\1/'); then
    echo "FAIL: cannot read $script"
    exit 1
  fi
  for name in $exported; do
    case "$allowed" in
      *" $name "*) ;;
      *) unknown="$unknown $name" ;;
    esac
  done
done
launcher_vars=0
for launcher in "$workdir"/squashfs-root/AppRun "$workdir"/squashfs-root/AppRun.wrapped; do
  [ -e "$launcher" ] || continue
  if [ ! -r "$launcher" ]; then
    echo "FAIL: cannot read $launcher"
    exit 1
  fi
  if grep -Iq . "$launcher"; then
    continue
  elif [ $? -ne 1 ]; then
    echo "FAIL: cannot read $launcher"
    exit 1
  fi
  if ! exported=$( { grep -aoE '[A-Za-z_][A-Za-z0-9_]*=%s' "$launcher" || [ $? -eq 1 ]; } \
    | sed 's/=%s$//' | sort -u); then
    echo "FAIL: cannot read $launcher"
    exit 1
  fi
  if [ -z "$exported" ]; then
    if grep -aq LD_LIBRARY_PATH "$launcher"; then
      echo "FAIL: $(basename "$launcher") sets variables in a format this guard cannot parse"
      exit 1
    elif [ $? -ne 1 ]; then
      echo "FAIL: cannot read $launcher"
      exit 1
    fi
  fi
  for name in $exported; do
    launcher_vars=$((launcher_vars + 1))
    case "$allowed" in
      *" $name "*) ;;
      *) unknown="$unknown $name" ;;
    esac
  done
done
if [ -n "$unknown" ]; then
  echo "FAIL: the bundle sets \$APPDIR-derived var(s) the app does not strip:$unknown"
  echo "      add them to APPDIR_PATHLIST_VARS / APPDIR_SCALAR_VARS in src-tauri/src/agent.rs"
  exit 1
fi
echo "OK: every \$APPDIR-derived export in $scripts startup script(s) and $launcher_vars launcher binary variable(s) is stripped from child processes"
