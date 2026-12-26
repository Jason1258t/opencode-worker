#!/bin/sh
# Produce an unsigned, offline-testable preview of the committed tree.
set -eu
umask 077
if [ "$#" != 2 ]; then
  echo "usage: scripts/preview.sh linux-amd64|darwin-arm64 NEW_DIRECTORY" >&2
  exit 2
fi
case "$1" in linux-amd64|darwin-arm64) ;; *) echo "unsupported target" >&2; exit 2;; esac
target=$1
# Match the compiler and standard library used in the release checks.
[ "$(go env GOVERSION)" = go1.27.5 ] || {
  echo "preview requires Go 1.27.5 (set GOTOOLCHAIN=go1.27.5)" >&2
  exit 1
}
parent=$(CDPATH= cd -- "$(dirname "$2")" && pwd -P)
out=$parent/$(basename "$2")
cd "$(dirname "$0")/.."
commit=$(git rev-parse --verify HEAD)
tree=$(git rev-parse "$commit^{tree}")
git diff --quiet "$commit" -- || { echo "commit tracked edits before packaging" >&2; exit 1; }
[ ! -e "$out" ] && [ ! -L "$out" ] || { echo "output already exists" >&2; exit 1; }
tmp=$(mktemp -d "$parent/.forge-build.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
mkdir "$tmp/src" "$tmp/package"
git archive --format=tar -o "$tmp/source.tar" "$commit"
tar -xf "$tmp/source.tar" -C "$tmp/src"
cd "$tmp/src"
name=forge-spirits-preview-$commit-$target
bundle=$tmp/$name
mkdir "$bundle"
# Never bundle untracked operator profiles or the host's data directory.
cp -R deploy "$bundle/"
mkdir -p "$bundle/docs/github-app"
cp docs/github-app/acceptance.png docs/github-app/acceptance.svg "$bundle/docs/github-app/"
mkdir -p "$bundle/worker/skills/contractor"
cp worker/skills/contractor/SKILL.md "$bundle/worker/skills/contractor/"
mkdir -p "$bundle/scripts" "$bundle/docs/release" "$bundle/worker/office" \
  "$bundle/integration/chain" "$bundle/integration/upgrade" "$bundle/integration/ocw-transition"
cp scripts/release.py "$bundle/scripts/"
cp docs/release/forge-spirits-v1.pub "$bundle/docs/release/"
cp worker/office/example.json "$bundle/worker/office/"
cp integration/chain/run.py integration/chain/fixture.py "$bundle/integration/chain/"
cp integration/upgrade/*.py "$bundle/integration/upgrade/"
cp integration/ocw-transition/*.py "$bundle/integration/ocw-transition/"
cp README.md "$bundle/"
# Include user and operations guides with their relative paths intact.
find . -type f -name '*.md' ! -name AGENTS.md ! -name SKILL.md -print >"$tmp/guides"
while IFS= read -r guide; do
  mkdir -p "$bundle/$(dirname "$guide")"
  cp "$guide" "$bundle/$guide"
done <"$tmp/guides"
(
  cd frontend
  npm ci --no-audit --no-fund --ignore-scripts
  npm run build
  mv dist "$bundle/ui"
)
export GOOS=${target%-*} GOARCH=${target#*-} CGO_ENABLED=0 GOWORK=off
export GOFLAGS="-p=1 -ldflags=-s"
scripts/build.sh "$bundle/bin"
test -x "$bundle/bin/forge-spirits"
test -x "$bundle/bin/forge-dispatch"
test -x "$bundle/bin/forge-backend-shared"
test -s "$bundle/ui/index.html"
{
  echo "channel=preview"
  echo "source=$commit"
  echo "tree=$tree"
  echo "target=$target"
  echo "go=$(go env GOVERSION)"
  echo "node=$(node --version)"
  echo "npm=$(npm --version)"
} >"$bundle/BUILD"
python3 -IB scripts/inventory.py "$bundle"
rm -rf frontend/node_modules
digest() {
  if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}
(
  cd "$bundle"
  find . -type f ! -name SHA256SUMS -print | LC_ALL=C sort >"$tmp/files"
  while IFS= read -r file; do digest "$file"; done <"$tmp/files" >SHA256SUMS
  digest -c SHA256SUMS >/dev/null
)
cd "$tmp/package"
python3 -IB "$tmp/src/scripts/package_preview.py" "$bundle" "$name.tar.gz"
digest "$name.tar.gz" >SHA256SUMS
digest -c SHA256SUMS
mkdir "$out"
mv "$name.tar.gz" SHA256SUMS "$out/"
echo "$out/$name.tar.gz"
