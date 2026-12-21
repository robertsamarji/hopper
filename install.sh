#!/bin/sh
set -eu

# Hopper standalone binary installer
# Usage: curl -fsSL https://raw.githubusercontent.com/robertsamarji/hopper/main/install.sh | sh

TMP_DIR=""
STAGED_BIN=""

cleanup() {
  if [ -n "$STAGED_BIN" ] && [ -e "$STAGED_BIN" ]; then
    rm -f "$STAGED_BIN"
  fi
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
}

trap cleanup EXIT
trap 'cleanup; exit 129' HUP
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

err() {
  printf 'Error: %s\n' "$1" >&2
}

die() {
  err "$1"
  exit 1
}

detect_os() {
  raw_os="$(uname -s 2>/dev/null || true)"
  case "$raw_os" in
    Darwin)
      printf 'darwin'
      ;;
    Linux)
      printf 'linux'
      ;;
    *)
      die "Unsupported operating system: ${raw_os:-unknown}. Hopper supports macOS (darwin-arm64, darwin-x64) and glibc Linux (linux-x64, linux-arm64)."
      ;;
  esac
}

detect_arch() {
  raw_arch="$(uname -m 2>/dev/null || true)"
  case "$raw_arch" in
    arm64 | aarch64)
      printf 'arm64'
      ;;
    x86_64 | amd64)
      printf 'x64'
      ;;
    *)
      die "Unsupported CPU architecture: ${raw_arch:-unknown}. Hopper supports arm64 and x64."
      ;;
  esac
}

check_not_musl() {
  if command -v ldd >/dev/null 2>&1; then
    ldd_output="$(ldd --version 2>&1 || true)"
    if printf '%s\n' "$ldd_output" | grep -qi 'musl'; then
      die "Unsupported Linux C library: musl detected (Alpine/musl is not supported). Hopper standalone binaries require glibc Linux."
    fi
  fi

  for musl_loader in /lib/ld-musl-*; do
    if [ -e "$musl_loader" ]; then
      die "Unsupported Linux C library: musl detected (${musl_loader}). Hopper standalone binaries require glibc Linux."
    fi
  done
}

detect_downloader() {
  if command -v curl >/dev/null 2>&1; then
    printf 'curl'
    return 0
  fi
  if command -v wget >/dev/null 2>&1; then
    printf 'wget'
    return 0
  fi
  die "Neither curl nor wget was found on PATH. Install curl or wget and re-run this installer."
}

download_file() {
  dl_tool="$1"
  dl_url="$2"
  dl_dest="$3"

  if [ "$dl_tool" = "curl" ]; then
    if ! curl -fsSL "$dl_url" -o "$dl_dest"; then
      die "Failed to download ${dl_url}"
    fi
  else
    if ! wget -qO "$dl_dest" "$dl_url"; then
      die "Failed to download ${dl_url}"
    fi
  fi
}

compute_sha256() {
  hash_file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$hash_file" | awk '{ print $1 }'
    return 0
  fi
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$hash_file" | awk '{ print $1 }'
    return 0
  fi
  die "Neither sha256sum nor shasum was found on PATH. Cannot verify download integrity."
}

normalize_dir() {
  dir_val="$1"
  while [ "${dir_val%/}" != "$dir_val" ] && [ "$dir_val" != "/" ]; do
    dir_val="${dir_val%/}"
  done
  printf '%s' "$dir_val"
}

is_in_path() {
  needle="$(normalize_dir "$1")"
  old_ifs="${IFS}"
  IFS=':'
  for entry in ${PATH:-}; do
    if [ -n "$entry" ]; then
      normalized_entry="$(normalize_dir "$entry")"
      if [ "$normalized_entry" = "$needle" ]; then
        IFS="${old_ifs}"
        return 0
      fi
    fi
  done
  IFS="${old_ifs}"
  return 1
}

print_path_hint() {
  target_dir="$1"
  shell_name="${SHELL:-}"

  printf '\n%s is not currently in your PATH.\n' "$target_dir"
  case "$shell_name" in
    */fish)
      printf 'Add it to your fish PATH by running:\n\n'
      printf '  fish_add_path "%s"\n' "$target_dir"
      ;;
    */zsh)
      printf 'Add it to your PATH by adding this line to ~/.zshrc:\n\n'
      printf '  export PATH="%s:$PATH"\n' "$target_dir"
      ;;
    */bash)
      printf 'Add it to your PATH by adding this line to ~/.bashrc:\n\n'
      printf '  export PATH="%s:$PATH"\n' "$target_dir"
      ;;
    *)
      printf 'Add it to your PATH by adding this line to ~/.profile:\n\n'
      printf '  export PATH="%s:$PATH"\n' "$target_dir"
      ;;
  esac
}

main() {
  OS="$(detect_os)"
  ARCH="$(detect_arch)"

  if [ "$OS" = "linux" ]; then
    check_not_musl
  fi

  DOWNLOADER="$(detect_downloader)"

  if ! command -v tar >/dev/null 2>&1; then
    die "tar is required to extract Hopper archives. Install tar and re-run this installer."
  fi

  if [ -n "${HOPPER_INSTALL_DIR:-}" ]; then
    INSTALL_DIR="$HOPPER_INSTALL_DIR"
  else
    if [ -z "${HOME:-}" ]; then
      die "HOME is not set. Set HOPPER_INSTALL_DIR explicitly to choose an installation directory."
    fi
    INSTALL_DIR="${HOME}/.local/bin"
  fi
  INSTALL_DIR="$(normalize_dir "$INSTALL_DIR")"

  RELEASES_URL="${HOPPER_RELEASES_URL:-https://github.com/robertsamarji/hopper/releases}"
  RELEASES_URL="${RELEASES_URL%/}"

  if [ -n "${HOPPER_VERSION:-}" ]; then
    case "$HOPPER_VERSION" in
      v*)
        VERSION_TAG="$HOPPER_VERSION"
        ;;
      *)
        VERSION_TAG="v${HOPPER_VERSION}"
        ;;
    esac
    BASE_DOWNLOAD_URL="${RELEASES_URL}/download/${VERSION_TAG}"
  else
    BASE_DOWNLOAD_URL="${RELEASES_URL}/latest/download"
  fi

  ARCHIVE_NAME="hopper-${OS}-${ARCH}.tar.gz"
  ARCHIVE_URL="${BASE_DOWNLOAD_URL}/${ARCHIVE_NAME}"
  CHECKSUMS_URL="${BASE_DOWNLOAD_URL}/checksums.txt"

  TMP_DIR="$(mktemp -d)"
  ARCHIVE_PATH="${TMP_DIR}/${ARCHIVE_NAME}"
  CHECKSUMS_PATH="${TMP_DIR}/checksums.txt"

  download_file "$DOWNLOADER" "$ARCHIVE_URL" "$ARCHIVE_PATH"
  download_file "$DOWNLOADER" "$CHECKSUMS_URL" "$CHECKSUMS_PATH"

  EXPECTED_SHA="$(awk -v target="$ARCHIVE_NAME" '$2 == target || $2 == ("*" target) { print $1; exit }' "$CHECKSUMS_PATH" | tr '[:upper:]' '[:lower:]')"
  if [ -z "$EXPECTED_SHA" ]; then
    die "Checksum entry for ${ARCHIVE_NAME} not found in checksums.txt."
  fi

  ACTUAL_SHA="$(compute_sha256 "$ARCHIVE_PATH" | tr '[:upper:]' '[:lower:]')"
  if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
    die "SHA-256 checksum mismatch for ${ARCHIVE_NAME} (expected ${EXPECTED_SHA}, got ${ACTUAL_SHA}). Aborting installation."
  fi

  tar -xzf "$ARCHIVE_PATH" -C "$TMP_DIR"

  EXTRACTED_BIN="${TMP_DIR}/hopper"
  if [ ! -f "$EXTRACTED_BIN" ]; then
    die "Downloaded archive ${ARCHIVE_NAME} did not contain expected hopper executable."
  fi

  mkdir -p "$INSTALL_DIR"
  STAGED_BIN="$(mktemp "${INSTALL_DIR}/.hopper.XXXXXX")"
  cp "$EXTRACTED_BIN" "$STAGED_BIN"
  chmod 0755 "$STAGED_BIN"
  mv -f "$STAGED_BIN" "${INSTALL_DIR}/hopper"
  STAGED_BIN=""

  INSTALLED_PATH="${INSTALL_DIR}/hopper"
  INSTALLED_VERSION="$("$INSTALLED_PATH" --version 2>/dev/null || true)"

  if [ -n "$INSTALLED_VERSION" ]; then
    printf 'Installed %s at %s\n' "$INSTALLED_VERSION" "$INSTALLED_PATH"
  else
    printf 'Installed hopper at %s\n' "$INSTALLED_PATH"
  fi

  if ! is_in_path "$INSTALL_DIR"; then
    print_path_hint "$INSTALL_DIR"
  fi

  printf '\nNext step: run `hopper setup` to configure credentials and verify prerequisites.\n'
}

main "$@"
