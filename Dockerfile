FROM --platform=$BUILDPLATFORM node:26-trixie-slim AS web-build
WORKDIR /src/web
COPY packages/api-client/package.json /src/packages/api-client/package.json
COPY packages/mail-composer-core/package.json /src/packages/mail-composer-core/package.json
COPY packages/notes-editor-core/package.json /src/packages/notes-editor-core/package.json
COPY packages/tasks-quick-add/package.json /src/packages/tasks-quick-add/package.json
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY packages/api-client/src/ /src/packages/api-client/src/
COPY packages/mail-composer-core/src/ /src/packages/mail-composer-core/src/
COPY packages/notes-editor-core/src/ /src/packages/notes-editor-core/src/
COPY packages/tasks-quick-add/src/ /src/packages/tasks-quick-add/src/
COPY web/index.html web/tsconfig.json web/vite.config.ts ./
COPY web/public/ ./public/
COPY web/src/ ./src/
RUN npm run build

FROM --platform=$BUILDPLATFORM golang:1.27.5-trixie AS go-build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd/ ./cmd/
COPY internal/ ./internal/
COPY web/*.go ./web/
COPY --from=web-build /src/web/build/ ./web/build/
ARG TARGETOS
ARG TARGETARCH
ARG OUTPOST_VERSION=0.0.0-dev
RUN CGO_ENABLED=0 GOOS="$TARGETOS" GOARCH="$TARGETARCH" GOFLAGS=-tags=webui \
    go build -trimpath \
    -ldflags "-X github.com/tumbleweedlabs/outpost/internal/version.ServerVersion=${OUTPOST_VERSION:-0.0.0-dev}" \
    -o /outpost ./cmd/outpost

FROM --platform=$BUILDPLATFORM debian:trixie-slim AS llama-fetch
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
ARG TARGETOS=linux
ARG TARGETARCH
ARG LLAMA_CPP_VERSION=b13171
RUN set -eu; \
    test "$TARGETOS" = "linux" || { echo "unsupported TARGETOS: $TARGETOS" >&2; exit 1; }; \
    case "$TARGETARCH" in \
        amd64) \
            pkg_arch="x64"; \
            sha256="9dfd06783e12d2d03db426fa77497f380acea847b8b3ce1c24b9d6b11b401e9b"; \
            ;; \
        arm64) \
            pkg_arch="arm64"; \
            sha256="3e4742f96a224d3e28f5eddb9e35dbe69927e63f9abde50fd42231038c4e237d"; \
            ;; \
        *) \
            echo "unsupported TARGETARCH: $TARGETARCH" >&2; \
            exit 1; \
            ;; \
    esac; \
    url="https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_CPP_VERSION}/llama-${LLAMA_CPP_VERSION}-bin-ubuntu-${pkg_arch}.tar.gz"; \
    curl -fsSL --retry 3 --retry-delay 2 -o /tmp/llama.tar.gz "$url"; \
    printf '%s  /tmp/llama.tar.gz\n' "$sha256" | sha256sum -c -; \
    mkdir -p /tmp/llama-extract /out/usr/local/lib/llama /out/usr/share/doc/outpost/llama.cpp; \
    tar -xzf /tmp/llama.tar.gz -C /tmp/llama-extract; \
    src="/tmp/llama-extract/llama-${LLAMA_CPP_VERSION}"; \
    cp -a \
        "$src/llama-server" \
        "$src/libllama-server-impl.so" \
        "$src"/libllama-common.so* \
        "$src"/libllama.so* \
        "$src"/libmtmd.so* \
        "$src"/libggml*.so* \
        /out/usr/local/lib/llama/; \
    chmod 0755 /out/usr/local/lib/llama/llama-server; \
    install -m 0644 "$src/LICENSE" /out/usr/share/doc/outpost/llama.cpp/LICENSE; \
    printf 'component: llama.cpp (llama-server)\nversion: %s\nlicense: MIT\nsource: https://github.com/ggml-org/llama.cpp/tree/%s\nrelease: https://github.com/ggml-org/llama.cpp/releases/tag/%s\ntarball: %s\nsha256: %s\n' \
        "$LLAMA_CPP_VERSION" "$LLAMA_CPP_VERSION" "$LLAMA_CPP_VERSION" "$url" "$sha256" \
        > /out/usr/share/doc/outpost/llama.cpp/source.txt; \
    chmod 0644 /out/usr/share/doc/outpost/llama.cpp/source.txt; \
    rm -rf /tmp/llama.tar.gz /tmp/llama-extract

FROM debian:trixie-slim
LABEL org.opencontainers.image.source="https://github.com/tumbleweedlabs/outpost" \
      org.opencontainers.image.licenses="Apache-2.0"
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        ca-certificates ffmpeg libgomp1 libheif-plugin-libde265 libssl3t64 libstdc++6 libvips-tools poppler-utils \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 outpost \
    && useradd --uid 10001 --gid 10001 --create-home outpost \
    && install -d -m 0700 -o outpost -g outpost /var/lib/outpost

COPY LICENSE NOTICE /usr/share/doc/outpost/
COPY notices/ /usr/share/doc/outpost/notices/
COPY --from=llama-fetch /out/usr/local/lib/llama/ /usr/local/lib/llama/
COPY --from=llama-fetch /out/usr/share/doc/outpost/llama.cpp/ /usr/share/doc/outpost/llama.cpp/
# The Debian base supplies prlimit through its Essential util-linux package.
# Register llama-server's shared libraries and record the exact Debian source
# versions for the CLI tools and their dependencies.
RUN ln -s /usr/local/lib/llama/llama-server /usr/local/bin/llama-server \
    && printf '/usr/local/lib/llama\n' > /etc/ld.so.conf.d/llama.conf \
    && ldconfig \
    && test -x /usr/local/bin/llama-server \
    && test -s /usr/share/doc/outpost/llama.cpp/LICENSE \
    && test -s /usr/share/doc/outpost/llama.cpp/source.txt \
    && test -x /usr/bin/prlimit \
    && dpkg-query -W -f='${source:Package}\t${source:Version}\n' > /tmp/outpost-sources \
    && sort -u /tmp/outpost-sources > /tmp/outpost-sources-sorted \
    && awk '{ gsub(/:/, "%3A", $2); gsub(/[+]/, "%2B", $2); \
              print "https://snapshot.debian.org/package/" $1 "/" $2 "/" }' \
        /tmp/outpost-sources-sorted > /usr/share/doc/outpost/debian-sources.txt \
    && rm /tmp/outpost-sources /tmp/outpost-sources-sorted
COPY --from=go-build /outpost /usr/local/bin/outpost
COPY --from=go-build /usr/local/go/LICENSE /usr/local/go/PATENTS /usr/share/doc/outpost/go-toolchain/

ENV HOME=/home/outpost OUTPOST_DATA_DIR=/var/lib/outpost
EXPOSE 8080
USER 10001:10001
ENTRYPOINT ["outpost"]
CMD ["serve"]
