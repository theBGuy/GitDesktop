#!/usr/bin/env bash
# Each macOS test job compiles the library's tests with one half of the large test
# modules left out (GD_TEST_HALF, read by build.rs). This compares the tests of both
# halves, by name, with every test `cargo test` runs, on a runner that has the memory
# to compile them all. Out of its sight: a test that Linux doesn't compile, and a half
# set for the Mac's target alone. It lives here because the gate in rust-tests.yml signs
# this folder. Its own tests: P14 in scripts/check-rust-gate.test.mjs.
# Usage: compare-test-halves.sh [<path of Cargo.toml>]
set -euo pipefail
export LC_ALL=C
unset GD_TEST_HALF
manifest=${1:-src-tauri/Cargo.toml}
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT

names() {
  cargo test --manifest-path "$manifest" "$@" -- --list --format terse | sed -n 's/: test$//p' | sort
}
# No doctests: they run on Linux alone. A name listed twice is a test of another
# program, which the macOS jobs' `--lib` leaves out.
names --lib --bins --tests > "$out/all"
for half in 1 2; do
  GD_TEST_HALF=$half names --lib > "$out/$half"
done
sort -u "$out/1" "$out/2" > "$out/both"

count() { wc -l < "$out/$1" | tr -d ' '; }
echo "tests: $(count all) in all, $(count 1) in half 1, $(count 2) in half 2"
failed=0
complain() {
  echo "::error::$1"
  failed=1
}
if ! cmp -s "$out/all" "$out/both"; then
  complain "the two macOS halves and the full build hold different tests"
  comm -23 "$out/all" "$out/both" | sed 's/^/in neither half: /'
  comm -13 "$out/all" "$out/both" | sed 's/^/only in a half: /'
fi
for half in 1 2; do
  if [ "$(count $half)" -ge "$(count all)" ]; then
    complain "half $half leaves no test out"
  fi
done
exit $failed
