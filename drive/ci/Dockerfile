# Reproducible Linux test container for Outpost Drive Wave 1+ (ADR-0039).
# Bundles pinned Rust, Go (matching repo go.mod with SHA-256 verification),
# FUSE3, Qt6/KF6 + qmllint, Python GI, Tauri v2 Linux build dependencies, and
# pinned cargo-deny so macOS/Docker contributors can run all Linux Drive checks locally.
FROM debian:trixie-slim

ARG DEBIAN_FRONTEND=noninteractive
ARG GO_VERSION=1.27.5
ARG RUST_TOOLCHAIN=1.100.1
ARG CARGO_DENY_VERSION=0.22.3
ARG NFPM_VERSION=2.49.2
ARG APPIMAGE_RUNTIME_TAG=20251108
ARG TARGETARCH

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    build-essential \
    ca-certificates \
    cmake \
    curl \
    dbus \
    desktop-file-utils \
    extra-cmake-modules \
    file \
    fuse3 \
    gir1.2-glib-2.0 \
    gir1.2-gtk-4.0 \
    git \
    jq \
    libayatana-appindicator3-dev \
    libdbus-1-dev \
    libfuse3-dev \
    libgtk-3-dev \
    libkf6coreaddons-dev \
    libkf6kio-dev \
    libkf6widgetsaddons-dev \
    librsvg2-dev \
    libsecret-1-dev \
    libssl-dev \
    libwebkit2gtk-4.1-dev \
    make \
    ninja-build \
    nodejs \
    npm \
    openssl \
    patchelf \
    pkg-config \
    python3 \
    python3-gi \
    python3-pytest \
    qml6-module-qtquick \
    qt6-base-dev \
    qt6-declarative-dev \
    qt6-declarative-dev-tools \
    rpm \
    shellcheck \
    squashfs-tools \
    xvfb \
    xz-utils \
    && rm -rf /var/lib/apt/lists/*

# Install pinned nfpm (.deb/.rpm split packager) with SHA-256 verification.
RUN set -eux; \
    arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
    case "$arch" in \
        amd64) \
            nfpm_tarball="nfpm_${NFPM_VERSION}_Linux_x86_64.tar.gz"; \
            nfpm_sha="494554fc9105c0bcea5c5e8e6cb9b4ac155ff5b22f27501c9e9e8d8803ca1c15" \
            ;; \
        arm64) \
            nfpm_tarball="nfpm_${NFPM_VERSION}_Linux_arm64.tar.gz"; \
            nfpm_sha="c8fbda66464c76d0dff238ac6edbca5d818c14b333a10611f7dd9a492b7cefde" \
            ;; \
        *) echo "Unsupported arch for nfpm: $arch" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/goreleaser/nfpm/releases/download/v${NFPM_VERSION}/${nfpm_tarball}" -o "/tmp/${nfpm_tarball}"; \
    echo "${nfpm_sha}  /tmp/${nfpm_tarball}" | sha256sum -c -; \
    tar -C /usr/local/bin -xzf "/tmp/${nfpm_tarball}" nfpm; \
    chmod 0755 /usr/local/bin/nfpm; \
    rm -f "/tmp/${nfpm_tarball}"; \
    nfpm --version

# Install pinned AppImage Type 2 runtime with SHA-256 verification for offline CI AppImage builds.
RUN set -eux; \
    arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
    case "$arch" in \
        amd64) \
            rt_name="runtime-x86_64"; \
            rt_sha="2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d" \
            ;; \
        arm64) \
            rt_name="runtime-aarch64"; \
            rt_sha="00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444" \
            ;; \
        *) echo "Unsupported arch for AppImage runtime: $arch" >&2; exit 1 ;; \
    esac; \
    install -d -m 0755 /usr/local/share/outpost-drive-ci; \
    curl -fsSL "https://github.com/AppImage/type2-runtime/releases/download/${APPIMAGE_RUNTIME_TAG}/${rt_name}" \
        -o "/usr/local/share/outpost-drive-ci/${rt_name}"; \
    echo "${rt_sha}  /usr/local/share/outpost-drive-ci/${rt_name}" | sha256sum -c -; \
    chmod 0755 "/usr/local/share/outpost-drive-ci/${rt_name}"

# Install Go matching go.mod and verify its SHA-256 against go.dev release metadata.
RUN set -eux; \
    arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
    case "$arch" in \
        amd64|arm64) go_arch="$arch" ;; \
        *) echo "Unsupported arch: $arch" >&2; exit 1 ;; \
    esac; \
    tarball="go${GO_VERSION}.linux-${go_arch}.tar.gz"; \
    expected_sha=$(curl -fsSL "https://go.dev/dl/?mode=json&include=all" | \
        jq -r --arg f "$tarball" '.[] | .files[] | select(.filename == $f) | .sha256' | head -n 1); \
    test -n "$expected_sha"; \
    curl -fsSL "https://go.dev/dl/${tarball}" -o "/tmp/${tarball}"; \
    echo "${expected_sha}  /tmp/${tarball}" | sha256sum -c -; \
    tar -C /usr/local -xzf "/tmp/${tarball}"; \
    rm -f "/tmp/${tarball}"

ENV PATH="/usr/local/go/bin:/usr/local/cargo/bin:${PATH}"
ENV RUSTUP_HOME="/usr/local/rustup"
ENV CARGO_HOME="/usr/local/cargo"
ENV GOPATH="/cache/go"
ENV GOCACHE="/cache/go-build"
ENV CARGO_TARGET_DIR="/cache/cargo-target"

# Install pinned Rust toolchain with rustfmt and clippy, plus pinned cargo-deny.
RUN set -eux; \
    curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain "${RUST_TOOLCHAIN}" --component rustfmt,clippy; \
    cargo --version; \
    rustc --version; \
    cargo install --locked cargo-deny --version "${CARGO_DENY_VERSION}"; \
    cargo-deny --version; \
    rm -rf /usr/local/cargo/registry/src /usr/local/cargo/registry/cache /usr/local/cargo/git

# Expose Qt6 qmllint on PATH alongside standard tools.
RUN if [ -x /usr/lib/qt6/bin/qmllint ] && [ ! -e /usr/local/bin/qmllint ]; then \
        ln -s /usr/lib/qt6/bin/qmllint /usr/local/bin/qmllint; \
    fi

WORKDIR /workspace
