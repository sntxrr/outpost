# Reproducible Linux test container for Outpost Drive Wave 1+ (ADR-0039).
# Bundles pinned Rust, Go (matching repo go.mod with SHA-256 verification),
# FUSE3, Qt6/KF6 + qmllint, Python GI, Tauri v2 Linux build dependencies, and
# pinned cargo-deny so macOS/Docker contributors can run all Linux Drive checks locally.
FROM debian:trixie-slim

ARG DEBIAN_FRONTEND=noninteractive
ARG GO_VERSION=1.27.5
ARG RUST_TOOLCHAIN=1.100.1
ARG CARGO_DENY_VERSION=0.22.3
ARG TARGETARCH

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    build-essential \
    ca-certificates \
    cmake \
    curl \
    dbus \
    extra-cmake-modules \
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
    shellcheck \
    xvfb \
    xz-utils \
    && rm -rf /var/lib/apt/lists/*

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
