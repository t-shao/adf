#!/usr/bin/env bash
# Provision only the toolchain of the ephemeral Ubuntu System CI runner.
# Never change host security policy or grant additional Candidate/Agent privileges.
set -euo pipefail

[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_OS:-}" == Linux ]] ||
  { echo "Use this script only in Linux GitHub Actions CI" >&2; exit 1; }
[[ "$(id -u)" != 0 ]] || { echo "The CI account must remain non-root" >&2; exit 1; }
: "${RUNNER_TEMP:?Missing runner temporary directory}"
: "${GITHUB_ENV:?Missing runner environment file}"

tmp="$(mktemp -d "$RUNNER_TEMP/adf-bwrap.XXXXXX")"
trap 'rm -rf -- "$tmp"' EXIT

# Official Bubblewrap release asset, pinned to its published SHA-256 digest.
version=0.13.1
archive="bubblewrap-$version.tar.xz"
curl --fail --location --retry 3 --proto '=https' --tlsv1.2 \
  "https://github.com/containers/bubblewrap/releases/download/v$version/$archive" \
  --output "$tmp/$archive"
printf '%s  %s\n' '0e85c8702248b8dd64144f594147553650cdd0e4c951690345faace79c217c4d' "$tmp/$archive" |
  sha256sum --check
tar -xJf "$tmp/$archive" -C "$tmp"
meson setup "$tmp/build" "$tmp/bubblewrap-$version" --buildtype=release \
  -Dselinux=enabled -Dman=disabled -Dbash_completion=disabled -Dzsh_completion=disabled
meson compile -C "$tmp/build"

# Only a root-owned, ordinary non-setuid/non-setgid executable is accepted.
sudo install --owner=root --group=root --mode=0755 "$tmp/build/bwrap" /usr/bin/bwrap
test "$(stat -c '%u:%g:%a' /usr/bin/bwrap)" = '0:0:755'
/usr/bin/bwrap --version

# Jammy's userspace headers are 5.15 even on the 6.8 Azure kernel. Import only
# the official 6.8 Landlock UAPI header into the build's private include path.
# This does not modify the kernel; the existing runtime ABI >= 3 probe is mandatory.
uapi="$(mktemp -d "$RUNNER_TEMP/adf-uapi.XXXXXX")"
mkdir -p "$uapi/linux"
header="$uapi/linux/landlock.h"
curl --fail --location --retry 3 --proto '=https' --tlsv1.2 \
  'https://raw.githubusercontent.com/torvalds/linux/e8f897f4afef0031fe618a8e94127a0934896aba/include/uapi/linux/landlock.h' \
  --output "$header"
printf '%s  %s\n' 'edd4f072270e389cb5cd7ab8ca34753640e58089464bfdf48cb594912ee6b61e' "$header" |
  sha256sum --check
grep -q '^#define LANDLOCK_ACCESS_FS_TRUNCATE' "$header"
printf 'CPLUS_INCLUDE_PATH=%s\n' "$uapi" >> "$GITHUB_ENV"
echo "Pinned upstream isolation toolchain prepared; real isolation preflight is still required."
