#!/usr/bin/env bash
# Builds or takes an Outpost image, starts it with Docker Compose and checks it
# end to end: setup and sign-in across restarts, `outpost doctor`, the media
# tools and real previews, PDF search, Calendar, Contacts, DAV and Mail.
#
# Usage: scripts/test-docker.sh [--compose dev|reference]
#
#   dev        compose.yaml at the repository root, built from source behind
#              Caddy over local HTTPS (default).
#   reference  deploy/docker-compose.yml: Outpost behind Caddy over HTTPS with
#              the reference trusted-proxy setting, as an operator runs it.
#
# OUTPOST_IMAGE runs the smoke on an image that is already built, such as a
# release candidate pulled by digest, instead of building one. The image must
# be for this machine's architecture, so emulation cannot pass for a native run.
# OUTPOST_EXPECT_VERSION checks the version a release build reports.
#
# The commands run inside the container are single-quoted on purpose.
# shellcheck disable=SC2016
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
mode=dev
while (($# > 0)); do
    case $1 in
    --compose)
        (($# >= 2)) || { echo "test-docker: --compose needs dev or reference" >&2; exit 2; }
        mode=$2
        shift 2
        ;;
    -h | --help)
        echo "usage: scripts/test-docker.sh [--compose dev|reference]"
        exit 0
        ;;
    *)
        echo "test-docker: unknown argument: $1" >&2
        exit 2
        ;;
    esac
done

project="outpost-smoke-$mode-$(date +%s)-$$"
built_image=""
case $mode in
dev)
    # Keep compose.yaml's shipped defaults for OUTPOST_DOMAIN, OUTPOST_PUBLIC_URL,
    # and OUTPOST_TRUSTED_PROXIES, publishing Caddy on ephemeral loopback ports.
    export OUTPOST_HTTP_PORT=127.0.0.1:0
    export OUTPOST_HTTPS_PORT=127.0.0.1:0
    unset OUTPOST_DOMAIN OUTPOST_PUBLIC_URL OUTPOST_TRUSTED_PROXIES OUTPOST_HTTPS_ENFORCEMENT CADDY_IMAGE
    public_url=https://localhost
    compose=(docker compose --env-file /dev/null -f compose.yaml)
    front=(caddy 443)
    ;;
reference)
    # Caddy serves "localhost" with its own internal certificate authority,
    # on loopback ports Docker picks. Outpost keeps the reference file's
    # default trusted proxies, so this checks that setting as shipped.
    export OUTPOST_DOMAIN=localhost
    export OUTPOST_PUBLIC_URL=https://localhost
    export OUTPOST_HTTP_PORT=127.0.0.1:0
    export OUTPOST_HTTPS_PORT=127.0.0.1:0
    unset OUTPOST_TRUSTED_PROXIES OUTPOST_HTTPS_ENFORCEMENT CADDY_IMAGE
    public_url=$OUTPOST_PUBLIC_URL
    compose=(docker compose --env-file /dev/null -f deploy/docker-compose.yml)
    front=(caddy 443)
    if [[ -z ${OUTPOST_IMAGE:-} ]]; then
        # The reference file has no build section, so the image is built
        # below, once cleanup is in place to remove it.
        built_image="outpost-smoke:$project"
        OUTPOST_IMAGE=$built_image
    fi
    ;;
*)
    echo "test-docker: --compose must be dev or reference, not '$mode'" >&2
    exit 2
    ;;
esac
# The project name goes on first, so cleanup only ever touches this run.
compose+=(-p "$project")
scratch=$(mktemp -d)
cleanup() {
    local status=$?
    if ((status != 0)); then
        "${compose[@]}" logs --no-color || true
    fi
    "${compose[@]}" down --volumes --rmi local || true
    if [[ -n $built_image ]]; then
        docker image rm "$built_image" >/dev/null || true
    fi
    rm -rf -- "$scratch"
}
trap cleanup EXIT
build=(--build)
if [[ -n ${OUTPOST_IMAGE:-} ]]; then
    # pull_policy never keeps Compose from fetching a published image in its place.
    printf 'services:\n  outpost:\n    image: "%s"\n    pull_policy: never\n' "$OUTPOST_IMAGE" >"$scratch/image.yaml"
    compose+=(-f "$scratch/image.yaml")
    build=()
fi
# The host and port the public URL names; requests are routed to the
# published port with curl --connect-to.
public_authority=${public_url#*://}
[[ $public_authority == *:* ]] || public_authority+=":443"

if [[ -n $built_image ]]; then
    docker build -t "$built_image" .
fi
if [[ -n ${OUTPOST_IMAGE:-} ]]; then
    docker image inspect -- "$OUTPOST_IMAGE" >/dev/null
    image_arch=$(docker image inspect --format '{{.Architecture}}' -- "$OUTPOST_IMAGE")
    server_arch=$(docker version --format '{{.Server.Arch}}')
    if [[ $image_arch != "$server_arch" ]]; then
        echo "$OUTPOST_IMAGE is for $image_arch but this Docker host is $server_arch: run the smoke on a matching machine" >&2
        exit 1
    fi
fi
echo "Running the Docker smoke with the $mode Compose file"

tls_args=()
request() {
    curl --fail --silent --show-error --max-time 10 --noproxy '*' \
        --connect-to "$public_authority:127.0.0.1:$port" ${tls_args[@]+"${tls_args[@]}"} \
        -H "Origin: $public_url" "$@"
}

# Each startup stage gets its own window, generous for a busy shared runner.
wait_for_outpost() {
    local published deadline
    published=$("${compose[@]}" port "${front[@]}")
    port=${published##*:}
    if [[ ${#tls_args[@]} -eq 0 ]]; then
        deadline=$((SECONDS + 90))
        # Trust Caddy's local authority, which it writes once it has started.
        until "${compose[@]}" exec -T caddy cat /data/caddy/pki/authorities/local/root.crt >"$scratch/caddy-root.crt" 2>/dev/null &&
            [[ -s $scratch/caddy-root.crt ]]; do
            if ((SECONDS >= deadline)); then
                echo "Caddy did not create its local certificate authority" >&2
                return 1
            fi
            sleep 1
        done
        tls_args=(--cacert "$scratch/caddy-root.crt")
    fi
    deadline=$((SECONDS + 90))
    until request "$public_url/readyz" >/dev/null 2>&1; do
        if ((SECONDS >= deadline)); then
            echo "Outpost did not become ready" >&2
            return 1
        fi
        sleep 1
    done
    request "$public_url/healthz" >/dev/null
}

"${compose[@]}" up ${build[@]+"${build[@]}"} -d
wait_for_outpost

outpost_cid=$("${compose[@]}" ps -q outpost)
outpost_ports=$(docker inspect --format '{{json .HostConfig.PortBindings}}' "$outpost_cid")
if [[ $outpost_ports != "{}" && $outpost_ports != "null" ]]; then
    echo "Expected outpost to publish no host ports behind Caddy, got '$outpost_ports'" >&2
    exit 1
fi

echo "Checking the embedded SPA and fresh Instance"
request "$public_url/setup" -o "$scratch/setup.html"
asset_count=0
while IFS= read -r asset; do
    [[ -n $asset ]] || continue
    request "$public_url$asset" -o "$scratch/app.js"
    test -s "$scratch/app.js"
    asset_count=$((asset_count + 1))
done < <(grep -o 'src="/assets/[^"]*\.js"' "$scratch/setup.html" | sed 's/^src="//; s/"$//')
test "$asset_count" -gt 0
request "$public_url/third-party-licenses.md" -o "$scratch/third-party-licenses.md"
test -s "$scratch/third-party-licenses.md"
grep -q "OFL-1.1" "$scratch/third-party-licenses.md"
request "$public_url/api/v1/meta" |
    jq -e '.initialized == false and .insecure_http_warning == false and ((.sign_in_refused_reason // "") == "")'
if [[ -n ${OUTPOST_EXPECT_VERSION:-} ]]; then
    request "$public_url/api/v1/meta" | jq -e --arg version "$OUTPOST_EXPECT_VERSION" '.server_version == $version'
fi
user_id=$(request -H 'Content-Type: application/json' \
    -d '{"email":"docker-smoke@example.test","password":"test-only docker smoke password"}' \
    "$public_url/api/v1/auth/setup" |
    jq -er '.user | select(.is_admin) | .id | select(startswith("usr_"))')

echo "Checking Caddy redirects plain HTTP to HTTPS"
published=$("${compose[@]}" port caddy 80)
redirect=$(curl --silent --show-error --max-time 10 --noproxy '*' -o /dev/null -w '%{http_code} %{redirect_url}' \
    --connect-to "localhost:80:127.0.0.1:${published##*:}" http://localhost/setup)
[[ $redirect == "308 https://localhost/setup" ]] || {
    echo "Expected a 308 redirect to https://localhost/setup, got '$redirect'" >&2
    exit 1
}

echo "Checking outpost doctor passes in the container"
doctor_status=0
"${compose[@]}" exec -T outpost outpost doctor --json >"$scratch/doctor.json" || doctor_status=$?
jq -r '.checks[] | "  [\(.status)] \(.id): \(.message)"' "$scratch/doctor.json" || true
if ((doctor_status != 0)); then
    echo "outpost doctor exited with status $doctor_status" >&2
    exit 1
fi
# The image ships every media tool, so here they are a pass, not a warning.
jq -e '.counts.fail == 0 and all(.checks[]; .status != "fail")
    and any(.checks[]; .id == "media_tools" and .status == "pass")
    and any(.checks[]; .id == "public_url_proxy" and .status == "pass")' "$scratch/doctor.json" >/dev/null

echo "Checking the non-root runtime, media tools, and source attributions"
"${compose[@]}" exec -T outpost sh -eu -c '
    test "$(id -u)" = 10001
    test -w "$HOME"
    ffmpeg -version > /tmp/ffmpeg-version
    ! grep -q -- --enable-nonfree /tmp/ffmpeg-version || exit 1
    ffprobe -version >/dev/null
    prlimit --version >/dev/null
    vipsheader --version
    vips --version
    vips -l foreign | grep -q heifload
    test "$(dpkg-query -W -f="\${db:Status-Status}" libheif-plugin-libde265)" = installed
    pdftoppm -v
    pdftotext -v
    llama-server --version
    test -s /usr/share/doc/outpost/LICENSE
    test -s /usr/share/doc/outpost/NOTICE
    grep -q "^- github.com/go-chi/chi/v5 " /usr/share/doc/outpost/NOTICE
    grep -q "^- react " /usr/share/doc/outpost/NOTICE
    grep -q "/package/ffmpeg/[^/]*%3A" /usr/share/doc/outpost/debian-sources.txt
    for package in ffmpeg libvips-tools poppler-utils libheif-plugin-libde265 libde265-0 libgomp1 libssl3t64 libstdc++6 util-linux; do
        source=$(dpkg-query -W -f="\${source:Package}" "$package")
        grep -q "/package/$source/" /usr/share/doc/outpost/debian-sources.txt
        test -s "/usr/share/doc/$package/copyright"
    done
    test -s /usr/share/doc/outpost/llama.cpp/LICENSE
    test -s /usr/share/doc/outpost/llama.cpp/source.txt
    grep -q "^version: b13171$" /usr/share/doc/outpost/llama.cpp/source.txt
    grep -q "^source: https://github.com/ggml-org/llama.cpp/tree/b13171$" /usr/share/doc/outpost/llama.cpp/source.txt
    grep -q "^sha256: [0-9a-f]\{64\}$" /usr/share/doc/outpost/llama.cpp/source.txt
    test -s /usr/share/doc/outpost/notices/dependencies.csv
    grep -q "^go,github.com/go-chi/chi/v5," /usr/share/doc/outpost/notices/dependencies.csv
    grep -q "^web,react," /usr/share/doc/outpost/notices/dependencies.csv
    test -s /usr/share/doc/outpost/notices/go-licenses.txt
    grep -q "^Go Standard Library (The Go Authors)$" /usr/share/doc/outpost/notices/go-licenses.txt
    grep -q "^github.com/go-chi/chi/v5 (" /usr/share/doc/outpost/notices/go-licenses.txt
    test -s /usr/share/doc/outpost/notices/web-licenses.txt
    grep -q "^react (" /usr/share/doc/outpost/notices/web-licenses.txt
    test -s /usr/share/doc/outpost/go-toolchain/LICENSE
    test -s /usr/share/doc/outpost/go-toolchain/PATENTS
'
master_key_checksum=$("${compose[@]}" exec -T outpost sha256sum /var/lib/outpost/master.key)

verify_persistence() {
    wait_for_outpost
    request "$public_url/api/v1/meta" |
        jq -e '.initialized == true and .insecure_http_warning == false and ((.sign_in_refused_reason // "") == "")'
    request -H 'Content-Type: application/json' -D "$scratch/login.headers" -c "$scratch/cookies" \
        -d '{"identifier":"docker-smoke@example.test","password":"test-only docker smoke password"}' \
        "$public_url/api/v1/auth/login" >/dev/null
    tr -d '\r' <"$scratch/login.headers" |
        grep -qiE '^set-cookie:[[:space:]]*__Host-outpost_session=[^;]+(;[^;]*)*;[[:space:]]*secure([[:space:]]*;|[[:space:]]*$)' || {
        echo "Expected Secure __Host-outpost_session cookie over HTTPS" >&2
        cat "$scratch/login.headers" >&2
        return 1
    }
    request -b "$scratch/cookies" "$public_url/api/v1/me" |
        jq -e --arg id "$user_id" '.id == $id and .is_admin == true'
    test "$master_key_checksum" = "$("${compose[@]}" exec -T outpost sha256sum /var/lib/outpost/master.key)"
}

echo "Checking persistence after restart"
"${compose[@]}" restart outpost
verify_persistence

echo "Checking embedded PDF text search in the packaged image"
drive_items="$public_url/api/v1/drive/items"
# A new Workspace starts with only Notes, so the smoke makes its own folder.
files_id=$(request -b "$scratch/cookies" -H 'Content-Type: application/json' -d '{"name":"Files"}' \
    "$drive_items/folders" | jq -er 'select(.kind == "folder") | .id')
pdf_id=$(request -b "$scratch/cookies" -H 'Content-Type: application/octet-stream' \
    --data-binary @testdata/search/embedded-text.pdf \
    "$drive_items/upload?parent_id=$files_id&name=itinerary.pdf" | jq -er '.id')
deadline=$((SECONDS + 30))
until request -b "$scratch/cookies" "$public_url/api/v1/drive/search?q=marigoldcompass" |
    jq -e --arg id "$pdf_id" '.items[] | select(.id == $id) | .body_snippet.text | contains("marigoldcompass")' >/dev/null; do
    if ((SECONDS >= deadline)); then
        echo "Packaged Drive search did not extract the uploaded PDF" >&2
        exit 1
    fi
    sleep 1
done

echo "Checking real HEIC, TIFF, PDF, and video previews through Drive"
request -b "$scratch/cookies" "$public_url/api/v1/me/capabilities" |
    jq -e '.drive.preview_tools | .heic_tiff and .pdf_cover and .video_poster and .video_metadata'
upload_preview_fixture() {
    local file=$1
    request -b "$scratch/cookies" -H 'Content-Type: application/octet-stream' \
        --data-binary "@$file" "$drive_items/upload?parent_id=$files_id&name=${file##*/}" | jq -er '.id'
}
assert_picture() {
    local id=$1 variant=$2 type=$3 width=$4 height=$5
    local deadline=$((SECONDS + 35)) status
    while true; do
        status=$(request -b "$scratch/cookies" -D "$scratch/preview.headers" -o "$scratch/preview.img" \
            -w '%{http_code}' "$drive_items/$id/$variant")
        if [[ $status == 200 ]]; then
            break
        fi
        if [[ $status != 202 ]] || ((SECONDS >= deadline)); then
            echo "Expected a generated $variant for $id, got HTTP $status" >&2
            return 1
        fi
        sleep 1
    done
    grep -qi "^content-type: $type" "$scratch/preview.headers"
    if grep -aq 'Outpost fixture private description' "$scratch/preview.img"; then
        echo "Preview retained private image metadata" >&2
        return 1
    fi
    "${compose[@]}" exec -T outpost sh -eu -c '
        sample=$(mktemp)
        trap "rm -f -- \"$sample\"" EXIT
        cat > "$sample"
        test "$(vipsheader -f width "$sample")" = "$1"
        test "$(vipsheader -f height "$sample")" = "$2"
    ' sh "$width" "$height" < "$scratch/preview.img"
}
for format in heic tiff; do
    photo_id=$(upload_preview_fixture "testdata/previews/oriented.$format")
    assert_picture "$photo_id" thumbnail image/webp 200 400
    assert_picture "$photo_id" preview image/webp 960 1920
done
assert_picture "$pdf_id" thumbnail image/png 310 400
video_id=$(upload_preview_fixture testdata/previews/seek.webm)
assert_picture "$video_id" thumbnail image/png 96 64
request -b "$scratch/cookies" "$drive_items/$video_id/metadata" |
    jq -e '.handler == "video" and .video.width == 96 and .video.height == 64 and .video.duration_seconds == 6 and .video.video_codec == "vp9"'

echo "Checking real FFmpeg seeks on large MP4s with leading and trailing movie headers"
"${compose[@]}" exec -T outpost sh -eu -c '
    fixtures=$(mktemp -d)
    trap "rm -rf -- \"$fixtures\"" EXIT
    cd "$fixtures"
    ffmpeg -nostdin -v error -f lavfi -i color=c=blue:s=640x360:r=24 -t 8 -threads 1 \
        -c:v libx264 -b:v 12M -minrate 12M -maxrate 12M -bufsize 12M \
        -x264-params nal-hrd=cbr:filler=1 tail.mp4
    ffmpeg -nostdin -v error -i tail.mp4 -c copy -movflags +faststart front.mp4
    tar -cf - tail.mp4 front.mp4
' | tar -xf - -C "$scratch"
for layout in tail front; do
    movie="$scratch/$layout.mp4"
    test "$(wc -c < "$movie")" -gt 8388608
    movie_id=$(upload_preview_fixture "$movie")
    assert_picture "$movie_id" thumbnail image/png 400 225
    request -b "$scratch/cookies" "$drive_items/$movie_id/metadata" |
        jq -e '.video.width == 640 and .video.height == 360 and .video.duration_seconds == 8 and .video.video_codec == "h264"'
done

echo "Checking Calendar, Contacts, and native DAV in the packaged image"
api="$public_url/api/v1"
post_json() {
    request -b "$scratch/cookies" -H 'Content-Type: application/json' -d "$2" "$api$1"
}
calendar=$(post_json /calendars '{"name":"Docker calendar"}')
calendar_slug=$(jq -er '.slug' <<<"$calendar")
event_id=$(post_json /calendar/events "$(jq -nc --arg id "$(jq -r '.id' <<<"$calendar")" \
    '{calendar_id: $id, summary: "Docker smoke tidepoolsignal", start: "2027-03-14"}')" | jq -er '.id')
address_book=$(post_json /address-books '{"name":"Docker contacts"}')
book_slug=$(jq -er '.slug' <<<"$address_book")
contact_id=$(post_json "/address-books/$(jq -r '.id' <<<"$address_book")/contacts" \
    '{"first_name":"Wren","last_name":"Tidepoolsignal"}' | jq -er '.id')
request -b "$scratch/cookies" "$api/search?q=tidepoolsignal" |
    jq -e --arg event "$event_id" --arg contact "$contact_id" \
        '(.calendar | map(.id) | index($event)) != null and (.contacts | map(.id) | index($contact)) != null'
dav_user=$(request -b "$scratch/cookies" "$api/me/dav" | jq -er '.username')
dav_password=$(post_json /me/app-passwords '{"label":"Docker smoke"}' | jq -er '.password')
dav() {
    request -u "$dav_user:$dav_password" "$@"
}
test "$(request -o /dev/null -w '%{http_code} %{redirect_url}' "$public_url/.well-known/caldav")" = \
    "307 $public_url/dav/"
dav -X OPTIONS -D "$scratch/dav.headers" -o /dev/null "$public_url/dav/"
grep -qi '^dav: .*calendar-access, addressbook' "$scratch/dav.headers"
propfind='<d:propfind xmlns:d="DAV:"><d:prop><d:displayname/></d:prop></d:propfind>'
dav -X PROPFIND -H 'Depth: 1' -H 'Content-Type: application/xml' -d "$propfind" \
    "$public_url/dav/$dav_user/calendars/" | grep -q "/dav/$dav_user/calendars/$calendar_slug/"
dav "$public_url/dav/$dav_user/calendars/$calendar_slug/$event_id.ics" | grep -q 'SUMMARY:Docker smoke tidepoolsignal'
dav -X PROPFIND -H 'Depth: 1' -H 'Content-Type: application/xml' -d "$propfind" \
    "$public_url/dav/$dav_user/contacts/" | grep -q "/dav/$dav_user/contacts/$book_slug/"
dav "$public_url/dav/$dav_user/contacts/$book_slug/$contact_id.vcf" | grep -q 'FN:Wren Tidepoolsignal'

echo "Checking Mail in the packaged image"
request -b "$scratch/cookies" "$api/me/capabilities" | jq -e '.features.mail == true'
request -b "$scratch/cookies" "$api/mail/providers" |
    jq -e '[.items[].id] == ["gmail","microsoft365","fastmail","icloud","generic","pop3"] and all(.items[]; .enabled)'
for path in mail/accounts mail/conversations mail/folders mail/outbox; do
    request -b "$scratch/cookies" "$api/$path" | jq -e '.items == []'
done
request -b "$scratch/cookies" "$api/search?q=tidepoolsignal" | jq -e '.mail == []'

echo "Checking persistence and OUTPOST_HTTPS_ENFORCEMENT=enforce after container replacement"
if [[ $mode == dev ]]; then
    # Exercise compose.yaml's own OUTPOST_HTTPS_ENFORCEMENT env forwarding directly
    # (plus custom-port HTTP->HTTPS redirect preserving OUTPOST_PUBLIC_URL's port).
    OUTPOST_HTTPS_ENFORCEMENT=enforce "${compose[@]}" up -d --force-recreate outpost
    verify_persistence
    dav "$public_url/dav/$dav_user/calendars/$calendar_slug/$event_id.ics" | grep -q 'SUMMARY:Docker smoke tidepoolsignal'
    OUTPOST_HTTPS_ENFORCEMENT=enforce "${compose[@]}" exec -T outpost outpost doctor --json >"$scratch/doctor-enforce.json"
    jq -e '.counts.fail == 0 and all(.checks[]; .status != "fail")
        and any(.checks[]; .id == "public_url_proxy" and .status == "pass" and (.message | contains("https_enforcement=enforce")))' "$scratch/doctor-enforce.json" >/dev/null

    echo "Checking custom published HTTPS port redirect preserves the port"
    OUTPOST_PUBLIC_URL=https://localhost:8443 OUTPOST_HTTPS_ENFORCEMENT=enforce "${compose[@]}" up -d --force-recreate caddy
    published=$("${compose[@]}" port caddy 80)
    custom_redirect=""
    deadline=$((SECONDS + 30))
    until custom_redirect=$(curl --silent --show-error --max-time 10 --noproxy '*' -o /dev/null -w '%{http_code} %{redirect_url}' \
        --connect-to "localhost:80:127.0.0.1:${published##*:}" http://localhost/setup 2>/dev/null) &&
        [[ $custom_redirect == "308 https://localhost:8443/setup" ]]; do
        if ((SECONDS >= deadline)); then
            echo "Expected a 308 redirect to https://localhost:8443/setup, got '$custom_redirect'" >&2
            exit 1
        fi
        sleep 1
    done
else
    cat >"$scratch/enforce.yaml" <<'YAML'
services:
  outpost:
    environment:
      OUTPOST_HTTPS_ENFORCEMENT: "enforce"
YAML
    "${compose[@]}" -f "$scratch/enforce.yaml" up -d --force-recreate outpost
    verify_persistence
    dav "$public_url/dav/$dav_user/calendars/$calendar_slug/$event_id.ics" | grep -q 'SUMMARY:Docker smoke tidepoolsignal'
    "${compose[@]}" -f "$scratch/enforce.yaml" exec -T outpost outpost doctor --json >"$scratch/doctor-enforce.json"
    jq -e '.counts.fail == 0 and all(.checks[]; .status != "fail")
        and any(.checks[]; .id == "public_url_proxy" and .status == "pass" and (.message | contains("https_enforcement=enforce")))' "$scratch/doctor-enforce.json" >/dev/null
fi
