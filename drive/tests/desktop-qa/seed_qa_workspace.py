#!/usr/bin/env python3
"""Automated fixture generator for Outpost Drive real-desktop QA (Ticket #1306 / ADR-0039).

Populates an Outpost test Workspace (either an existing Instance via `--server`
or a self-contained local compiled HTTPS server via `--local-dev`) with:
  1. Large (>10 MiB) `online_only` photo (PNG & JPEG), PDF, and MP4 video under
     `DesktopQA/LargeMedia/` (with verifiable markers at offset 256 KiB).
  2. Multi-select test files under `DesktopQA/MultiSelect/`.
  3. Markdown notes + `.obsidian/` vault files under `Notes/` (honestly handling
     `internal/drive/local.go`'s `external_tool` API restriction: seeded via
     Local Disk Workspace + `POST /api/v1/drive/rescan` when `--server-data-dir`
     or `--local-dev` is used, and transparently reported otherwise).
  4. Local-only ignored `.git/` directory + editor lock/swap files
     (`.~lock.report.docx#`, `.DS_Store`, `draft.swp`, `notes.md~`, `#autosave.md#`)
     inside the mounted Drive folder (`--mountpoint`) so QA verifies they stay
     local-only and never sync to the server.
  5. A real live 2-device conflict on `DesktopQA/Conflicts/quarterly-plan.md`
     with authentic device attribution (`QA Remote Laptop`, source `drive`) when
     `--create-conflict` is enabled against a mounted `outpost-drive` daemon.

Synchronizes strictly on observable events (`"listening with TLS"`, IPC push
events, HTTP responses) — zero `time.sleep` waits.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import http.client
import json
import os
import secrets
import select
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

import fixtures  # noqa: E402

DRIVE_PROTOCOL_REVISION = "1"
OAUTH_CLIENT_ID = "outpost-drive"
DEFAULT_REMOTE_DEVICE_NAME = "QA Remote Laptop"
DEFAULT_LOCAL_EMAIL = "qa@example.test"
DEFAULT_LOCAL_USERNAME = "qa"
DEFAULT_LOCAL_PASSWORD = "desktop qa correct horse battery staple"
START_TIMEOUT_SECS = 30.0
HTTP_TIMEOUT_SECS = 30.0


def allocate_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def generate_ephemeral_pki(work_dir: Path) -> tuple[Path, Path, Path]:
    """Generates a distinct ephemeral root CA (`ca.crt`) signing an end-entity
    server leaf certificate (`server.crt` / `server.key`) accepted by both
    OpenSSL/Python and strict `rustls-webpki` (`outpost-drive --ca-cert`).
    """
    ca_cnf = work_dir / "ca.cnf"
    ca_key = work_dir / "ca.key"
    ca_cert = work_dir / "ca.crt"
    srv_cnf = work_dir / "server.cnf"
    srv_key = work_dir / "server.key"
    srv_csr = work_dir / "server.csr"
    srv_cert = work_dir / "server.crt"

    ca_cnf.write_text(
        "[req]\n"
        "distinguished_name = req_dn\n"
        "x509_extensions = v3_ca\n"
        "prompt = no\n"
        "\n"
        "[req_dn]\n"
        "CN = Outpost Desktop QA Ephemeral CA\n"
        "\n"
        "[v3_ca]\n"
        "basicConstraints = critical,CA:TRUE\n"
        "keyUsage = critical,keyCertSign,cRLSign\n"
        "subjectKeyIdentifier = hash\n",
        encoding="utf-8",
    )
    srv_cnf.write_text(
        "[req]\n"
        "distinguished_name = req_dn\n"
        "req_extensions = v3_req\n"
        "prompt = no\n"
        "\n"
        "[req_dn]\n"
        "CN = 127.0.0.1\n"
        "\n"
        "[v3_req]\n"
        "basicConstraints = critical,CA:FALSE\n"
        "keyUsage = critical,digitalSignature,keyEncipherment\n"
        "extendedKeyUsage = serverAuth\n"
        "subjectAltName = IP:127.0.0.1,DNS:localhost\n",
        encoding="utf-8",
    )

    cmds = [
        [
            "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
            "-keyout", str(ca_key), "-out", str(ca_cert), "-days", "2",
            "-config", str(ca_cnf), "-extensions", "v3_ca",
        ],
        [
            "openssl", "req", "-new", "-newkey", "rsa:2048", "-nodes",
            "-keyout", str(srv_key), "-out", str(srv_csr),
            "-config", str(srv_cnf),
        ],
        [
            "openssl", "x509", "-req", "-in", str(srv_csr),
            "-CA", str(ca_cert), "-CAkey", str(ca_key), "-CAcreateserial",
            "-out", str(srv_cert), "-days", "2",
            "-extfile", str(srv_cnf), "-extensions", "v3_req",
        ],
    ]
    for cmd in cmds:
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if proc.returncode != 0:
            raise RuntimeError(
                f"openssl failed generating ephemeral PKI ({' '.join(cmd[:3])}): {proc.stderr.strip()}"
            )
    return ca_cert, srv_cert, srv_key


def stop_process(proc: subprocess.Popen[Any]) -> None:
    if proc.poll() is not None:
        return
    try:
        proc.terminate()
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=5)
    except OSError:
        pass


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(  # type: ignore[override]
        self,
        req: urllib.request.Request,
        fp: Any,
        code: int,
        msg: str,
        headers: http.client.HTTPMessage,
        newurl: str,
    ) -> None:
        return None


@dataclass
class HttpResponse:
    status: int
    headers: dict[str, str]
    set_cookies: list[str]
    body: bytes

    def json(self) -> Any:
        return json.loads(self.body.decode("utf-8"))


class OutpostApiClient:
    """Minimal zero-dependency HTTPS/HTTP client for Outpost `/api/v1` endpoints."""

    def __init__(self, base_url: str, ca_cert_path: Path | None = None) -> None:
        self.base_url = base_url.rstrip("/")
        self.ca_cert_path = ca_cert_path
        self.session_cookie: str = ""
        self.user_id: str = ""

        handlers: list[Any] = [urllib.request.ProxyHandler({}), _NoRedirectHandler()]
        if self.base_url.startswith("https://"):
            if ca_cert_path is not None:
                ctx = ssl.create_default_context(cafile=str(ca_cert_path))
            else:
                ctx = ssl.create_default_context()
            handlers.append(urllib.request.HTTPSHandler(context=ctx))
        self._opener = urllib.request.build_opener(*handlers)

    def request(
        self,
        method: str,
        path_or_url: str,
        *,
        body: bytes | None = None,
        json_body: Any = None,
        headers: dict[str, str] | None = None,
        use_cookie: bool = True,
        bearer_token: str | None = None,
        include_origin: bool = False,
        include_drive_protocol: bool = False,
        timeout: float = HTTP_TIMEOUT_SECS,
    ) -> HttpResponse:
        url = (
            path_or_url
            if path_or_url.startswith(("http://", "https://"))
            else f"{self.base_url}{path_or_url}"
        )
        req_headers: dict[str, str] = {}
        if use_cookie and self.session_cookie:
            req_headers["Cookie"] = self.session_cookie
        if bearer_token is not None:
            req_headers["Authorization"] = f"Bearer {bearer_token}"
        if include_origin:
            req_headers["Origin"] = self.base_url
        if include_drive_protocol:
            req_headers["X-Outpost-Drive-Protocol"] = DRIVE_PROTOCOL_REVISION

        data = body
        if json_body is not None:
            data = json.dumps(json_body).encode("utf-8")
            req_headers["Content-Type"] = "application/json"

        if headers:
            req_headers.update(headers)

        req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
        try:
            with self._opener.open(req, timeout=timeout) as resp:
                raw_body = resp.read()
                hdrs = {k.lower(): v for k, v in resp.headers.items()}
                cookies = resp.headers.get_all("Set-Cookie") or []
                return HttpResponse(
                    status=resp.status,
                    headers=hdrs,
                    set_cookies=cookies,
                    body=raw_body,
                )
        except urllib.error.HTTPError as err:
            raw_body = err.read()
            hdrs = {k.lower(): v for k, v in err.headers.items()}
            cookies = err.headers.get_all("Set-Cookie") or []
            return HttpResponse(
                status=err.code,
                headers=hdrs,
                set_cookies=cookies,
                body=raw_body,
            )

    def _capture_session_cookie(self, resp: HttpResponse) -> None:
        parts = [c.split(";", 1)[0].strip() for c in resp.set_cookies if "=" in c]
        if not parts:
            raise RuntimeError(f"expected Set-Cookie header in auth response (status={resp.status})")
        self.session_cookie = "; ".join(parts)

    def setup_first_user(self, email: str, username: str, password: str) -> str:
        resp = self.request(
            "POST",
            "/api/v1/auth/setup",
            json_body={"email": email, "username": username, "password": password},
            use_cookie=False,
            include_origin=True,
        )
        if resp.status != 201:
            raise RuntimeError(
                f"POST /api/v1/auth/setup failed ({resp.status}): {resp.body.decode('utf-8', 'replace')}"
            )
        self._capture_session_cookie(resp)
        body = resp.json()
        user_id = (body.get("user") or {}).get("id") or body.get("id") or ""
        if not user_id:
            raise RuntimeError(f"setup response missing user id: {body!r}")
        self.user_id = str(user_id)
        return self.user_id

    def login_session(self, identifier: str, password: str) -> str:
        resp = self.request(
            "POST",
            "/api/v1/auth/login",
            json_body={"identifier": identifier, "password": password},
            use_cookie=False,
            include_origin=True,
        )
        if resp.status != 200:
            raise RuntimeError(
                f"POST /api/v1/auth/login failed ({resp.status}): {resp.body.decode('utf-8', 'replace')}"
            )
        self._capture_session_cookie(resp)
        body = resp.json()
        user_id = (body.get("user") or {}).get("id") or body.get("id") or ""
        if not user_id:
            me = self.request("GET", "/api/v1/auth/me")
            if me.status == 200:
                me_body = me.json()
                user_id = (me_body.get("user") or {}).get("id") or me_body.get("id") or ""
        if not user_id:
            raise RuntimeError(f"login response missing user id: {body!r}")
        self.user_id = str(user_id)
        return self.user_id

    def approve_oauth_authorize_url(self, authorize_url: str, *, hit_callback: bool = True) -> str:
        """Approves an `outpost-drive` OAuth PKCE authorize URL using the active web session.

        Returns the final `redirect_to` loopback callback URL.
        """
        authz = self.request("GET", authorize_url, use_cookie=True)
        if authz.status != 302:
            raise RuntimeError(
                f"GET {authorize_url} expected 302 redirect to consent, got {authz.status}: "
                f"{authz.body.decode('utf-8', 'replace')}"
            )
        location = authz.headers.get("location", "")
        if not location:
            raise RuntimeError("authorize 302 response missing Location header")
        parsed_loc = urllib.parse.urlparse(location)
        qs = urllib.parse.parse_qs(parsed_loc.query)
        approval_ids = qs.get("approval")
        if not approval_ids:
            raise RuntimeError(f"consent redirect missing approval query param: {location!r}")
        approval_id = approval_ids[0]

        consent = self.request(
            "POST",
            f"/api/v1/oauth/consent/{approval_id}",
            json_body={"decision": "allow"},
            use_cookie=True,
            include_origin=True,
        )
        if consent.status != 200:
            raise RuntimeError(
                f"POST /api/v1/oauth/consent/{approval_id} failed ({consent.status}): "
                f"{consent.body.decode('utf-8', 'replace')}"
            )
        redirect_to = consent.json().get("redirect_to", "")
        if not redirect_to:
            raise RuntimeError(f"consent approval missing redirect_to: {consent.body!r}")

        if hit_callback:
            cb_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with cb_opener.open(urllib.request.Request(redirect_to, method="GET"), timeout=15) as cb_resp:
                if cb_resp.status != 200:
                    raise RuntimeError(f"loopback OAuth callback returned HTTP {cb_resp.status}")
        return str(redirect_to)

    def mint_drive_oauth_token(
        self,
        device_name: str = DEFAULT_REMOTE_DEVICE_NAME,
        app_version: str = "0.1.0-desktop-qa",
    ) -> dict[str, Any]:
        """Executes a full OAuth 2.0 PKCE S256 grant for `outpost-drive` so uploads
        from a second device carry authentic `last_modified_device_name` and
        `last_modified_source = "drive"` attribution.
        """
        verifier = base64.urlsafe_b64encode(secrets.token_bytes(32)).rstrip(b"=").decode("ascii")
        challenge = (
            base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest())
            .rstrip(b"=")
            .decode("ascii")
        )
        state = base64.urlsafe_b64encode(secrets.token_bytes(24)).rstrip(b"=").decode("ascii")
        port = allocate_loopback_port()
        redirect_uri = f"http://127.0.0.1:{port}/oauth/callback"

        params = urllib.parse.urlencode(
            {
                "client_id": OAUTH_CLIENT_ID,
                "response_type": "code",
                "redirect_uri": redirect_uri,
                "state": state,
                "code_challenge": challenge,
                "code_challenge_method": "S256",
                "scope": "drive:read drive:write offline_access",
                "drive_protocol_revision": DRIVE_PROTOCOL_REVISION,
                "device_name": device_name,
                "device_platform": "linux",
                "app_version": app_version,
            }
        )
        authorize_url = f"{self.base_url}/api/v1/oauth/authorize?{params}"
        redirect_to = self.approve_oauth_authorize_url(authorize_url, hit_callback=False)

        parsed_cb = urllib.parse.urlparse(redirect_to)
        cb_qs = urllib.parse.parse_qs(parsed_cb.query)
        if cb_qs.get("state", [""])[0] != state:
            raise RuntimeError(f"OAuth callback state mismatch: {redirect_to!r}")
        code = cb_qs.get("code", [""])[0]
        if not code:
            raise RuntimeError(f"OAuth callback missing code: {redirect_to!r}")

        form = urllib.parse.urlencode(
            {
                "grant_type": "authorization_code",
                "client_id": OAUTH_CLIENT_ID,
                "code": code,
                "redirect_uri": redirect_uri,
                "code_verifier": verifier,
                "drive_protocol_revision": DRIVE_PROTOCOL_REVISION,
                "device_name": device_name,
                "device_platform": "linux",
                "app_version": app_version,
            }
        ).encode("utf-8")
        tok_resp = self.request(
            "POST",
            "/api/v1/oauth/token",
            body=form,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
            use_cookie=False,
            include_drive_protocol=True,
        )
        if tok_resp.status != 200:
            raise RuntimeError(
                f"POST /api/v1/oauth/token failed ({tok_resp.status}): "
                f"{tok_resp.body.decode('utf-8', 'replace')}"
            )
        return dict(tok_resp.json())

    def list_drive_items_recursive(
        self,
        *,
        show_hidden: bool = True,
        bearer_token: str | None = None,
    ) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = []
        cursor: str | None = None
        while True:
            q: dict[str, str] = {"recursive": "true", "limit": "1000"}
            if show_hidden:
                q["show_hidden"] = "true"
            if cursor:
                q["cursor"] = cursor
            path = f"/api/v1/drive/items?{urllib.parse.urlencode(q)}"
            resp = self.request(
                "GET",
                path,
                use_cookie=(bearer_token is None),
                bearer_token=bearer_token,
                include_drive_protocol=(bearer_token is not None),
            )
            if resp.status != 200:
                raise RuntimeError(
                    f"GET {path} failed ({resp.status}): {resp.body.decode('utf-8', 'replace')}"
                )
            body = resp.json()
            items.extend(body.get("items") or [])
            cursor = body.get("next_cursor")
            if not body.get("has_more") or not cursor:
                break
        return items

    def ensure_folder_path(
        self,
        rel_dir: str,
        *,
        bearer_token: str | None = None,
    ) -> str:
        """Creates each segment of `rel_dir` (e.g. `DesktopQA/LargeMedia`) idempotently
        and returns the leaf folder's `id`.
        """
        segments = [seg for seg in rel_dir.strip("/").split("/") if seg]
        if not segments:
            raise ValueError("rel_dir must not be empty")

        existing_by_path = {
            item["path"]: item["id"]
            for item in self.list_drive_items_recursive(
                show_hidden=True, bearer_token=bearer_token
            )
            if item.get("kind") == "folder" and item.get("path")
        }

        parent_id: str | None = None
        built = ""
        for seg in segments:
            built = f"{built}/{seg}" if built else seg
            if built in existing_by_path:
                parent_id = existing_by_path[built]
                continue
            payload: dict[str, Any] = {"name": seg}
            if parent_id is not None:
                payload["parent_id"] = parent_id
            resp = self.request(
                "POST",
                "/api/v1/drive/items/folders",
                json_body=payload,
                use_cookie=(bearer_token is None),
                bearer_token=bearer_token,
                include_origin=(bearer_token is None),
                include_drive_protocol=(bearer_token is not None),
            )
            if resp.status == 409:
                refreshed = {
                    item["path"]: item["id"]
                    for item in self.list_drive_items_recursive(
                        show_hidden=True, bearer_token=bearer_token
                    )
                    if item.get("kind") == "folder" and item.get("path")
                }
                if built not in refreshed:
                    raise RuntimeError(f"folder {built!r} returned 409 but was not found on relist")
                parent_id = refreshed[built]
                existing_by_path[built] = parent_id
                continue
            if resp.status not in (200, 201):
                raise RuntimeError(
                    f"POST /api/v1/drive/items/folders ({built}) failed ({resp.status}): "
                    f"{resp.body.decode('utf-8', 'replace')}"
                )
            folder_id = str(resp.json()["id"])
            parent_id = folder_id
            existing_by_path[built] = folder_id

        assert parent_id is not None
        return parent_id

    def probe_create_folder(
        self,
        name: str,
        parent_id: str | None = None,
        *,
        bearer_token: str | None = None,
    ) -> HttpResponse:
        payload: dict[str, Any] = {"name": name}
        if parent_id is not None:
            payload["parent_id"] = parent_id
        return self.request(
            "POST",
            "/api/v1/drive/items/folders",
            json_body=payload,
            use_cookie=(bearer_token is None),
            bearer_token=bearer_token,
            include_origin=(bearer_token is None),
            include_drive_protocol=(bearer_token is not None),
        )

    def upload_file(
        self,
        parent_id: str | None,
        name: str,
        content: bytes,
        *,
        bearer_token: str | None = None,
        replace: bool = False,
        if_match: str | None = None,
    ) -> dict[str, Any]:
        q: dict[str, str] = {"name": name}
        if parent_id:
            q["parent_id"] = parent_id
        if replace:
            q["collision"] = "replace"
        path = f"/api/v1/drive/items/upload?{urllib.parse.urlencode(q)}"
        extra_headers: dict[str, str] = {
            "Content-Type": "application/octet-stream",
            "Content-Length": str(len(content)),
        }
        if if_match:
            extra_headers["If-Match"] = if_match

        resp = self.request(
            "POST",
            path,
            body=content,
            headers=extra_headers,
            use_cookie=(bearer_token is None),
            bearer_token=bearer_token,
            include_origin=(bearer_token is None),
            include_drive_protocol=(bearer_token is not None),
            timeout=120.0,
        )
        if resp.status not in (200, 201):
            raise RuntimeError(
                f"POST {path} failed ({resp.status}): {resp.body.decode('utf-8', 'replace')}"
            )
        parsed = dict(resp.json())
        if "etag" not in parsed and "etag" in resp.headers:
            parsed["etag"] = resp.headers["etag"]
        return parsed

    def upsert_file(
        self,
        parent_id: str | None,
        rel_path: str,
        content: bytes,
        existing_by_path: dict[str, dict[str, Any]],
        *,
        bearer_token: str | None = None,
    ) -> dict[str, Any]:
        """Creates `rel_path` if absent, skips if identical SHA-256 already exists on
        the server, or replaces it safely with `If-Match: write_etag` when changed.
        """
        existing = existing_by_path.get(rel_path)
        sha_hex = hashlib.sha256(content).hexdigest()
        if existing is not None:
            if (
                existing.get("content_sha256") == sha_hex
                and existing.get("size_bytes") == len(content)
            ):
                return existing
            etag = existing.get("write_etag")
            uploaded = self.upload_file(
                parent_id,
                Path(rel_path).name,
                content,
                bearer_token=bearer_token,
                replace=True,
                if_match=str(etag) if etag else None,
            )
            existing_by_path[rel_path] = uploaded
            return uploaded

        uploaded = self.upload_file(
            parent_id,
            Path(rel_path).name,
            content,
            bearer_token=bearer_token,
            replace=False,
        )
        existing_by_path[rel_path] = uploaded
        return uploaded

    def revoke_oauth_token(self, token: str) -> None:
        """Best-effort RFC 7009 token revocation so ephemeral QA device sessions do
        not accumulate in `Signed-in devices`.
        """
        form = urllib.parse.urlencode(
            {
                "client_id": OAUTH_CLIENT_ID,
                "token": token,
            }
        ).encode("utf-8")
        try:
            self.request(
                "POST",
                "/api/v1/oauth/revoke",
                body=form,
                headers={"Content-Type": "application/x-www-form-urlencoded"},
                use_cookie=False,
                include_drive_protocol=True,
                timeout=10.0,
            )
        except OSError:
            pass

    def trigger_rescan(self, *, bearer_token: str | None = None) -> None:
        resp = self.request(
            "POST",
            "/api/v1/drive/rescan",
            use_cookie=(bearer_token is None),
            bearer_token=bearer_token,
            include_origin=(bearer_token is None),
            include_drive_protocol=(bearer_token is not None),
        )
        if resp.status not in (200, 202, 204):
            raise RuntimeError(
                f"POST /api/v1/drive/rescan failed ({resp.status}): "
                f"{resp.body.decode('utf-8', 'replace')}"
            )


class LocalOutpostServer:
    """Boots a real compiled `outpost` binary over direct loopback HTTPS with an
    ephemeral self-signed TLS certificate, synchronizing strictly on the JSON
    `"listening with TLS"` stdout event (zero `time.sleep` waits).
    """

    def __init__(self, outpost_bin: Path, work_dir: Path | None = None) -> None:
        self._outpost_bin = outpost_bin.resolve()
        self._owns_workdir = work_dir is None
        self.work_dir = (
            Path(tempfile.mkdtemp(prefix="outpost-desktop-qa-srv-"))
            if work_dir is None
            else work_dir
        )
        self.data_dir: Path = self.work_dir / "data"
        self.ca_cert_path: Path = self.work_dir / "ca.crt"
        self.cert_path: Path = self.work_dir / "server.crt"
        self.key_path: Path = self.work_dir / "server.key"
        self.base_url: str = ""
        self.proc: subprocess.Popen[bytes] | None = None
        self._stdout_path: Path = self.work_dir / "outpost-stdout.log"
        self._stderr_path: Path = self.work_dir / "outpost-stderr.log"
        self._stderr_fh: Any = None
        self._stdout_drainer: threading.Thread | None = None
        self.api: OutpostApiClient | None = None

    def start(
        self,
        *,
        email: str = DEFAULT_LOCAL_EMAIL,
        username: str = DEFAULT_LOCAL_USERNAME,
        password: str = DEFAULT_LOCAL_PASSWORD,
    ) -> OutpostApiClient:
        self.ca_cert_path, self.cert_path, self.key_path = generate_ephemeral_pki(self.work_dir)
        last_err = ""
        for attempt in range(1, 4):
            self.data_dir = self.work_dir / f"data-{attempt}"
            self.data_dir.mkdir(parents=True, exist_ok=True)
            try:
                ready_addr = self._start_once()
                self.base_url = f"https://{ready_addr}"
                api = OutpostApiClient(self.base_url, ca_cert_path=self.ca_cert_path)
                readyz = api.request("GET", "/readyz", use_cookie=False)
                if readyz.status != 200:
                    raise RuntimeError(f"GET /readyz returned {readyz.status}")
                api.setup_first_user(email=email, username=username, password=password)
                self.api = api
                return api
            except Exception as exc:
                last_err = f"attempt {attempt}/3: {exc}"
                self.stop(remove_workdir=False)
        raise RuntimeError(f"failed to start local outpost HTTPS server:\n{last_err}")

    def _start_once(self) -> str:
        port = allocate_loopback_port()
        listen_addr = f"127.0.0.1:{port}"
        public_url = f"https://{listen_addr}"

        env = {k: v for k, v in os.environ.items() if not k.startswith("OUTPOST_")}
        env.update(
            {
                "OUTPOST_DATA_DIR": str(self.data_dir),
                "OUTPOST_LISTEN_ADDR": listen_addr,
                "OUTPOST_PUBLIC_URL": public_url,
                "OUTPOST_LOG_FORMAT": "json",
                "OUTPOST_TLS_CERT_FILE": str(self.cert_path),
                "OUTPOST_TLS_KEY_FILE": str(self.key_path),
                "OUTPOST_HTTPS_ENFORCEMENT": "enforce",
            }
        )
        self._stderr_fh = open(self._stderr_path, "wb")
        self.proc = subprocess.Popen(
            [str(self._outpost_bin), "serve"],
            cwd=str(self.data_dir),
            env=env,
            stdout=subprocess.PIPE,
            stderr=self._stderr_fh,
        )
        assert self.proc.stdout is not None
        fd = self.proc.stdout.fileno()
        buf = b""
        collected: list[str] = []
        deadline = time.monotonic() + START_TIMEOUT_SECS

        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise RuntimeError(
                    "timed out waiting for outpost 'listening with TLS'\n"
                    + "\n".join(collected)
                )
            readable, _, _ = select.select([fd], [], [], remaining)
            if not readable:
                continue
            chunk = os.read(fd, 4096)
            if not chunk:
                rc = self.proc.wait(timeout=5)
                stderr_text = ""
                if self._stderr_path.is_file():
                    stderr_text = self._stderr_path.read_text(encoding="utf-8", errors="replace")
                raise RuntimeError(
                    f"outpost exited before listening with TLS (rc={rc})\n"
                    f"stdout:\n{''.join(collected)}\nstderr:\n{stderr_text}"
                )
            buf += chunk
            while b"\n" in buf:
                raw_line, buf = buf.split(b"\n", 1)
                line = raw_line.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                collected.append(line)
                try:
                    parsed = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(parsed, dict) and parsed.get("msg") == "listening with TLS":
                    addr = parsed.get("addr")
                    if isinstance(addr, str) and addr:
                        self._start_stdout_drainer(buf)
                        return addr

    def _start_stdout_drainer(self, initial_buf: bytes) -> None:
        """Drains `outpost` JSON stdout into a log file on a daemon thread so long
        `--local-dev` sessions can never block the server on a full stdout pipe.
        """
        proc = self.proc
        if proc is None or proc.stdout is None:
            return
        stdout_pipe = proc.stdout
        log_path = self._stdout_path

        def _drain() -> None:
            try:
                with open(log_path, "ab") as log_fh:
                    if initial_buf:
                        log_fh.write(initial_buf)
                    while True:
                        chunk = stdout_pipe.read(8192)
                        if not chunk:
                            break
                        log_fh.write(chunk)
            except OSError:
                pass

        self._stdout_drainer = threading.Thread(target=_drain, daemon=True)
        self._stdout_drainer.start()

    def stop(self, *, remove_workdir: bool = True) -> None:
        if self.proc is not None:
            stop_process(self.proc)
            if self.proc.stdout is not None:
                try:
                    self.proc.stdout.close()
                except OSError:
                    pass
            self.proc = None
        if self._stdout_drainer is not None:
            self._stdout_drainer.join(timeout=2.0)
            self._stdout_drainer = None
        if self._stderr_fh is not None:
            try:
                self._stderr_fh.close()
            except OSError:
                pass
            self._stderr_fh = None
        if remove_workdir and self._owns_workdir and self.work_dir.exists():
            import shutil

            shutil.rmtree(self.work_dir, ignore_errors=True)


def find_workspace_notes_dir_by_canary(
    data_dir: Path,
    canary_rel_path: str,
    canary_token: bytes,
) -> Path:
    """Safely locates the signed-in user's exact Workspace `Notes/` directory inside
    `OUTPOST_DATA_DIR` by matching a unique per-run canary token written to
    `canary_rel_path`. Fails closed if zero or multiple Workspaces match so a
    multi-user Instance can never have another user's Workspace modified.
    """
    canary_name = Path(canary_rel_path).name
    canary_rel_parts = Path(canary_rel_path).parts
    matches: list[Path] = []

    for root, _dirs, files in os.walk(data_dir):
        if canary_name not in files:
            continue
        candidate = Path(root) / canary_name
        if ".trash" in candidate.parts or "staging" in candidate.parts:
            continue
        if len(candidate.parts) < len(canary_rel_parts):
            continue
        if candidate.parts[-len(canary_rel_parts) :] != canary_rel_parts:
            continue
        try:
            raw = candidate.read_bytes()
        except OSError:
            continue
        if canary_token in raw:
            workspace_root = candidate.parents[len(canary_rel_parts) - 1]
            notes_dir = workspace_root / "Notes"
            if notes_dir.is_dir():
                matches.append(notes_dir)

    if len(matches) == 1:
        return matches[0]
    if not matches:
        raise FileNotFoundError(
            f"could not locate signed-in user's Workspace Notes/ directory under {data_dir} "
            f"via canary {canary_rel_path!r}"
        )
    raise RuntimeError(
        f"ambiguous Workspace match under {data_dir} ({len(matches)} matches: {matches!r}); "
        "refusing to write Notes/.obsidian/"
    )


def is_outpost_fuse_mounted(mountpoint: Path) -> bool:
    """Checks `/proc/self/mountinfo` on Linux to confirm `mountpoint` is an active
    Outpost Drive FUSE3 mount (`fuse.outpost`).
    """
    mountinfo = Path("/proc/self/mountinfo")
    if not mountinfo.is_file():
        return True
    target = str(mountpoint.resolve()).replace(" ", r"\040")
    raw_target = str(mountpoint).replace(" ", r"\040")
    for line in mountinfo.read_text(encoding="utf-8", errors="replace").splitlines():
        fields = line.split()
        if len(fields) < 5:
            continue
        if fields[4] not in (target, raw_target):
            continue
        if " - " in line:
            post_sep = line.split(" - ", 1)[1].split()
            if post_sep and post_sep[0] == "fuse.outpost":
                return True
    return False


@dataclass
class SeedResult:
    server_url: str
    user_id: str
    remote_device_name: str
    large_media: dict[str, dict[str, Any]] = field(default_factory=dict)
    multi_select: dict[str, dict[str, Any]] = field(default_factory=dict)
    notes_seeded: list[str] = field(default_factory=list)
    obsidian_api_probe_status: int | None = None
    obsidian_api_probe_body: str = ""
    obsidian_seeding_mode: str = ""
    obsidian_seeded_paths: list[str] = field(default_factory=list)
    conflict_item_id: str = ""
    conflict_initial_etag: str = ""
    conflict_path: str = fixtures.CONFLICT_FILE_REL
    local_ignored_paths: list[str] = field(default_factory=list)
    live_conflict_id: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "server_url": self.server_url,
            "user_id": self.user_id,
            "remote_device_name": self.remote_device_name,
            "large_media": self.large_media,
            "multi_select": self.multi_select,
            "notes_seeded": self.notes_seeded,
            "obsidian": {
                "api_probe_status": self.obsidian_api_probe_status,
                "api_probe_body": self.obsidian_api_probe_body,
                "seeding_mode": self.obsidian_seeding_mode,
                "seeded_paths": self.obsidian_seeded_paths,
            },
            "conflict": {
                "path": self.conflict_path,
                "item_id": self.conflict_item_id,
                "initial_etag": self.conflict_initial_etag,
                "live_conflict_id": self.live_conflict_id,
            },
            "local_ignored_paths": self.local_ignored_paths,
        }


def seed_server_fixtures(
    api: OutpostApiClient,
    *,
    remote_bearer_token: str | None = None,
    remote_device_name: str = DEFAULT_REMOTE_DEVICE_NAME,
    server_data_dir: Path | None = None,
    large_file_bytes: int = fixtures.DEFAULT_LARGE_FILE_BYTES,
) -> tuple[SeedResult, str]:
    """Populates the remote Outpost Workspace with all server-side Desktop QA fixtures.

    Returns `(SeedResult, remote_bearer_token)` so callers can optionally trigger
    a real 2-device edit conflict against a mounted `outpost-drive` daemon.
    """
    if remote_bearer_token is None:
        tok = api.mint_drive_oauth_token(device_name=remote_device_name)
        remote_bearer_token = str(tok["access_token"])

    result = SeedResult(
        server_url=api.base_url,
        user_id=api.user_id,
        remote_device_name=remote_device_name,
    )

    # 1. Create folder hierarchy.
    large_dir_id = api.ensure_folder_path(
        fixtures.LARGE_MEDIA_DIR, bearer_token=remote_bearer_token
    )
    multi_dir_id = api.ensure_folder_path(
        fixtures.MULTI_SELECT_DIR, bearer_token=remote_bearer_token
    )
    conflicts_dir_id = api.ensure_folder_path(
        fixtures.CONFLICTS_DIR, bearer_token=remote_bearer_token
    )
    ignored_dir_id = api.ensure_folder_path(
        fixtures.IGNORED_REPO_DIR, bearer_token=remote_bearer_token
    )
    notes_dir_id = api.ensure_folder_path("Notes", bearer_token=remote_bearer_token)
    notes_daily_id = api.ensure_folder_path("Notes/Daily", bearer_token=remote_bearer_token)

    existing_by_path: dict[str, dict[str, Any]] = {
        item["path"]: item
        for item in api.list_drive_items_recursive(
            show_hidden=True, bearer_token=remote_bearer_token
        )
        if item.get("kind") == "file" and item.get("path")
    }

    # Seed a normal README inside LocalIgnoredRepo (carrying a unique per-run canary so
    # `--server-data-dir` can pinpoint this exact user's Workspace safely on multi-user
    # Instances) while local `.git/` + lock/swap files stay strictly local.
    run_canary = f"qa-run:{secrets.token_hex(12)}".encode("ascii")
    readme_rel = f"{fixtures.IGNORED_REPO_DIR}/README.md"
    api.upsert_file(
        ignored_dir_id,
        readme_rel,
        (
            b"# Local Ignored Files QA Folder\n\n"
            b"Inside a mounted Outpost Drive, `.git/`, `.~lock.report.docx#`, `.DS_Store`, "
            b"`draft.swp`, `notes.md~`, and `#autosave.md#` live beside this file locally "
            b"and must never create Pending Changes or upload to the server.\n\n"
            b"<!-- " + run_canary + b" -->\n"
        ),
        existing_by_path,
        bearer_token=remote_bearer_token,
    )

    # 2. Upload >10 MiB valid PNG, JPEG, PDF, and MP4 fixtures.
    media_specs = [
        (fixtures.LARGE_PNG_REL, fixtures.generate_large_png(large_file_bytes)),
        (fixtures.LARGE_JPEG_REL, fixtures.generate_large_jpeg(large_file_bytes)),
        (fixtures.LARGE_PDF_REL, fixtures.generate_large_pdf(large_file_bytes)),
        (fixtures.LARGE_MP4_REL, fixtures.generate_large_mp4(large_file_bytes)),
    ]
    for rel_path, payload in media_specs:
        uploaded = api.upsert_file(
            large_dir_id,
            rel_path,
            payload,
            existing_by_path,
            bearer_token=remote_bearer_token,
        )
        result.large_media[rel_path] = {
            "id": uploaded["id"],
            "size_bytes": len(payload),
            "write_etag": uploaded.get("write_etag") or uploaded.get("etag") or "",
        }

    # 3. Upload multi-select files.
    for rel_path, payload in fixtures.MULTI_SELECT_FILES.items():
        uploaded = api.upsert_file(
            multi_dir_id,
            rel_path,
            payload,
            existing_by_path,
            bearer_token=remote_bearer_token,
        )
        result.multi_select[rel_path] = {
            "id": uploaded["id"],
            "size_bytes": len(payload),
            "write_etag": uploaded.get("write_etag") or uploaded.get("etag") or "",
        }

    # 4. Upload Obsidian Markdown notes.
    for rel_path, payload in fixtures.OBSIDIAN_NOTES_FILES.items():
        parent_id = notes_daily_id if rel_path.startswith("Notes/Daily/") else notes_dir_id
        api.upsert_file(
            parent_id,
            rel_path,
            payload,
            existing_by_path,
            bearer_token=remote_bearer_token,
        )
        result.notes_seeded.append(rel_path)

    # 5. Probe `.obsidian` creation via REST API honestly (internal/drive/local.go classifies
    #    `.obsidian` as `external_tool`, rejecting REST folder creation with HTTP 422 invalid_name).
    probe = api.probe_create_folder(".obsidian", notes_dir_id, bearer_token=remote_bearer_token)
    result.obsidian_api_probe_status = probe.status
    result.obsidian_api_probe_body = probe.body.decode("utf-8", errors="replace").strip()

    if probe.status in (200, 201, 409):
        # Server API accepted `.obsidian` directly (future server support).
        obs_dir_id = api.ensure_folder_path("Notes/.obsidian", bearer_token=remote_bearer_token)
        for rel_path, payload in fixtures.OBSIDIAN_VAULT_FILES.items():
            api.upsert_file(
                obs_dir_id,
                rel_path,
                payload,
                existing_by_path,
                bearer_token=remote_bearer_token,
            )
            result.obsidian_seeded_paths.append(rel_path)
        result.obsidian_seeding_mode = "rest_api"
    elif server_data_dir is not None:
        # Mirror a real existing Local Disk Obsidian vault + trigger Drive rescan so
        # `GET /api/v1/drive/items?recursive=true&show_hidden=true` indexes `Notes/.obsidian/`.
        notes_disk = find_workspace_notes_dir_by_canary(server_data_dir, readme_rel, run_canary)
        obs_disk = notes_disk / ".obsidian"
        obs_disk.mkdir(parents=True, exist_ok=True)
        for rel_path, payload in fixtures.OBSIDIAN_VAULT_FILES.items():
            sub_rel = rel_path.removeprefix("Notes/")
            dest = notes_disk / sub_rel
            if dest.exists():
                existing_bytes = dest.read_bytes()
                if existing_bytes != payload:
                    raise RuntimeError(
                        f"refusing to overwrite existing {dest} whose contents differ from "
                        "the QA fixture (protecting existing Obsidian vault data)"
                    )
            else:
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(payload)
            result.obsidian_seeded_paths.append(rel_path)
        api.trigger_rescan(bearer_token=remote_bearer_token)
        result.obsidian_seeding_mode = "local_disk_rescan"
    else:
        result.obsidian_seeding_mode = "blocked_by_server_external_tool_api_policy"

    # 6. Seed base version of the 2-device conflict file from `remote_device_name`.
    conflict_uploaded = api.upsert_file(
        conflicts_dir_id,
        fixtures.CONFLICT_FILE_REL,
        (
            b"# Q4 Delivery Plan (v1 base)\n\n"
            b"Shared baseline created before two devices edited this file concurrently.\n"
        ),
        existing_by_path,
        bearer_token=remote_bearer_token,
    )
    result.conflict_item_id = str(conflict_uploaded["id"])
    result.conflict_initial_etag = str(
        conflict_uploaded.get("write_etag") or conflict_uploaded.get("etag") or ""
    )

    return result, remote_bearer_token


def seed_local_ignored_files(mountpoint: Path) -> list[str]:
    """Creates local-only `.git/` + editor lock/swap files inside a mounted Outpost Drive."""
    created: list[str] = []
    for rel_path, payload in fixtures.LOCAL_IGNORED_FILES.items():
        dest = mountpoint / rel_path
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(payload)
        created.append(rel_path)
    return created


def ipc_call(
    socket_path: Path,
    method: str,
    params: dict[str, Any] | None = None,
    *,
    timeout: float = 15.0,
) -> dict[str, Any]:
    """Single-request NDJSON IPC call against a live `outpost-drive` Unix socket."""
    req_id = f"qa-{secrets.token_hex(6)}"
    frame: dict[str, Any] = {"v": 1, "id": req_id, "method": method}
    if params is not None:
        frame["params"] = params

    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.settimeout(timeout)
        sock.connect(str(socket_path))
        sock.sendall((json.dumps(frame, separators=(",", ":")) + "\n").encode("utf-8"))
        fh = sock.makefile("rb")
        while True:
            raw = fh.readline()
            if not raw:
                raise RuntimeError(f"EOF waiting for IPC response to {method}")
            msg = json.loads(raw.decode("utf-8"))
            if msg.get("id") == req_id:
                return dict(msg)


class IpcSubscription:
    """Persistent NDJSON push subscription on `$XDG_RUNTIME_DIR/outpost-drive/ipc.sock`."""

    def __init__(self, socket_path: Path, events: list[str] | None = None) -> None:
        self._sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self._sock.settimeout(15.0)
        self._sock.connect(str(socket_path))
        self._buf = b""
        req_id = f"sub-{secrets.token_hex(6)}"
        frame = {
            "v": 1,
            "id": req_id,
            "method": "subscribe",
            "params": {"events": events or []},
        }
        self._sock.sendall((json.dumps(frame, separators=(",", ":")) + "\n").encode("utf-8"))
        while True:
            msg = self._read_frame(deadline=time.monotonic() + 15.0)
            if msg.get("id") == req_id:
                if not msg.get("ok"):
                    raise RuntimeError(f"IPC subscribe failed: {msg!r}")
                break

    def _read_frame(self, deadline: float) -> dict[str, Any]:
        while b"\n" not in self._buf:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("timed out waiting for IPC NDJSON frame")
            readable, _, _ = select.select([self._sock], [], [], remaining)
            if not readable:
                continue
            chunk = self._sock.recv(65536)
            if not chunk:
                raise EOFError("IPC subscription socket closed by daemon")
            self._buf += chunk
        raw_line, self._buf = self._buf.split(b"\n", 1)
        return dict(json.loads(raw_line.decode("utf-8")))

    def next_event(self, timeout: float = 15.0) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        while True:
            msg = self._read_frame(deadline)
            if "event" in msg:
                return msg

    def close(self) -> None:
        try:
            self._sock.close()
        except OSError:
            pass

    def __enter__(self) -> IpcSubscription:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()


def trigger_live_two_device_conflict(
    api: OutpostApiClient,
    *,
    remote_bearer_token: str,
    mountpoint: Path,
    socket_path: Path,
    conflict_rel_path: str = fixtures.CONFLICT_FILE_REL,
    timeout: float = 20.0,
) -> dict[str, Any]:
    """Produces a real live 2-device conflict on `conflict_rel_path`:
      1. Ensures the file is visible on the mounted FUSE tree.
      2. Pauses local daemon sync over IPC.
      3. Writes a distinct local edit through the FUSE mount.
      4. Concurrently uploads a competing edit from the second OAuth device
         (`remote_bearer_token`) with the current `write_etag`.
      5. Resumes sync and triggers `sync_now`, waiting strictly on observable
         IPC push events (zero `time.sleep`) until the conflict appears in
         `list_conflicts`.
    """
    local_file = mountpoint / conflict_rel_path
    with IpcSubscription(
        socket_path,
        events=["status_changed", "item_status_changed", "conflicts_changed"],
    ) as sub:
        # Ensure daemon has synced the baseline file into the FUSE tree.
        deadline = time.monotonic() + timeout
        if not local_file.is_file():
            ipc_call(socket_path, "sync_control", {"action": "sync_now"})
        while not local_file.is_file():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(f"timed out waiting for {local_file} to appear in mount")
            sub.next_event(timeout=remaining)

        # Look up the current server parent_id and write_etag before diverging.
        items = api.list_drive_items_recursive(show_hidden=True, bearer_token=remote_bearer_token)
        target_item = next((it for it in items if it.get("path") == conflict_rel_path), None)
        if target_item is None:
            raise RuntimeError(f"conflict target {conflict_rel_path!r} not found on server")
        parent_id = target_item.get("parent_id")
        current_etag = target_item.get("write_etag")

        # Pause sync -> write local edit -> upload competing 2nd-device edit -> resume & sync_now.
        pause_resp = ipc_call(socket_path, "sync_control", {"action": "pause"})
        if not pause_resp.get("ok"):
            raise RuntimeError(f"sync pause failed: {pause_resp!r}")

        paused = True
        try:
            local_body = (
                b"# Q4 Delivery Plan (Local Linux Desktop Edit)\n\n"
                b"Edited locally on this Linux workstation while sync was paused.\n"
                b"This version must remain live on disk until the user resolves the conflict.\n"
            )
            local_file.write_bytes(local_body)

            remote_body = (
                b"# Q4 Delivery Plan (QA Remote Laptop Edit)\n\n"
                b"Edited concurrently from QA Remote Laptop to trigger a real 412 version_conflict.\n"
            )
            api.upload_file(
                parent_id,
                Path(conflict_rel_path).name,
                remote_body,
                bearer_token=remote_bearer_token,
                replace=True,
                if_match=current_etag,
            )
        finally:
            if paused:
                resume_resp = ipc_call(socket_path, "sync_control", {"action": "resume"})
                if not resume_resp.get("ok"):
                    raise RuntimeError(f"sync resume failed: {resume_resp!r}")

        sync_resp = ipc_call(socket_path, "sync_control", {"action": "sync_now"})
        if not sync_resp.get("ok"):
            raise RuntimeError(f"sync_now failed: {sync_resp!r}")

        conflict_deadline = time.monotonic() + timeout
        while True:
            listed = ipc_call(socket_path, "list_conflicts")
            if listed.get("ok"):
                for c in listed["result"].get("conflicts", []):
                    if c.get("local_path") == conflict_rel_path:
                        return dict(c)
            remaining = conflict_deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(
                    f"timed out waiting for live 2-device conflict on {conflict_rel_path!r}"
                )
            sub.next_event(timeout=remaining)


def default_ipc_socket_path() -> Path:
    env_sock = os.environ.get("OUTPOST_DRIVE_SOCKET")
    if env_sock:
        return Path(env_sock)
    runtime_dir = os.environ.get("XDG_RUNTIME_DIR")
    if runtime_dir:
        return Path(runtime_dir) / "outpost-drive" / "ipc.sock"
    return Path(f"/run/user/{os.getuid()}/outpost-drive/ipc.sock")


def _resolve_outpost_bin(explicit: str | None) -> Path:
    if explicit:
        p = Path(explicit).expanduser().resolve()
        if not (p.is_file() and os.access(p, os.X_OK)):
            raise FileNotFoundError(f"--outpost-bin is not executable: {p}")
        return p
    repo_root = Path(__file__).resolve().parents[3]
    for candidate in [
        repo_root / "outpost",
        repo_root / "bin" / "outpost",
    ]:
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return candidate
    raise FileNotFoundError(
        "could not find compiled `outpost` binary; pass --outpost-bin <path> or build with "
        "`npm --prefix web run build && CGO_ENABLED=0 go build -tags webui -o ./outpost ./cmd/outpost`"
    )


def _wait_for_signal_or_proc_exit(
    wakeup_r: int,
    proc: subprocess.Popen[Any] | None,
) -> int:
    """Blocks without polling/sleep until a SIGINT/SIGTERM arrives on `wakeup_r` or
    `proc` exits unexpectedly (returning 1 if the local server crashed, 0 on clean signal).
    """
    pidfd: int | None = None
    if proc is not None and hasattr(os, "pidfd_open"):
        try:
            pidfd = os.pidfd_open(proc.pid)
        except OSError:
            pidfd = None
    try:
        while True:
            if proc is not None and proc.poll() is not None:
                print(
                    f"local-dev outpost server exited unexpectedly (rc={proc.returncode})",
                    file=sys.stderr,
                )
                return 1
            watch_fds = [wakeup_r] + ([pidfd] if pidfd is not None else [])
            timeout = None if pidfd is not None else 1.0
            readable, _, _ = select.select(watch_fds, [], [], timeout)
            if wakeup_r in readable:
                try:
                    os.read(wakeup_r, 64)
                except BlockingIOError:
                    pass
                return 0
            if pidfd is not None and pidfd in readable:
                rc = proc.poll() if proc is not None else None
                print(
                    f"local-dev outpost server exited unexpectedly (rc={rc})",
                    file=sys.stderr,
                )
                return 1
    finally:
        if pidfd is not None:
            try:
                os.close(pidfd)
            except OSError:
                pass


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=(
            "Populate an Outpost test Workspace with Outpost Drive real-desktop QA fixtures "
            "(>10 MiB PNG/JPEG/PDF/MP4, Notes/.obsidian/, local ignored .git/ + locks, and a "
            "live 2-device conflict)."
        )
    )
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument(
        "--server",
        help="Base URL of an existing Outpost test Instance (e.g. https://qa.example.com)",
    )
    mode.add_argument(
        "--local-dev",
        action="store_true",
        help="Boot an ephemeral local compiled `outpost` HTTPS server, seed it, and keep it running until Ctrl-C",
    )
    parser.add_argument("--outpost-bin", help="Path to compiled `outpost` binary (for --local-dev)")
    parser.add_argument("--ca-cert", help="Optional custom PEM CA certificate path for --server")
    parser.add_argument(
        "--email",
        default=DEFAULT_LOCAL_EMAIL,
        help=f"Account email/identifier (default: {DEFAULT_LOCAL_EMAIL})",
    )
    parser.add_argument(
        "--username",
        default=DEFAULT_LOCAL_USERNAME,
        help=f"Username for --local-dev first-time setup (default: {DEFAULT_LOCAL_USERNAME})",
    )
    parser.add_argument(
        "--password",
        default=os.environ.get("OUTPOST_QA_PASSWORD", DEFAULT_LOCAL_PASSWORD),
        help="Account password (or set OUTPOST_QA_PASSWORD env var)",
    )
    parser.add_argument(
        "--server-data-dir",
        help=(
            "Optional path to the server's OUTPOST_DATA_DIR so Notes/.obsidian/ can be seeded "
            "directly on Local Disk storage and indexed via POST /api/v1/drive/rescan"
        ),
    )
    parser.add_argument(
        "--mountpoint",
        help="Path to a mounted Outpost Drive folder (e.g. ~/Outpost Drive) to seed local ignored .git/ + lock files",
    )
    parser.add_argument(
        "--socket",
        help="Path to the running outpost-drive daemon IPC socket (default: $XDG_RUNTIME_DIR/outpost-drive/ipc.sock)",
    )
    parser.add_argument(
        "--create-conflict",
        action="store_true",
        help="Create a live 2-device conflict on DesktopQA/Conflicts/quarterly-plan.md via the mounted daemon",
    )
    parser.add_argument(
        "--remote-device-name",
        default=DEFAULT_REMOTE_DEVICE_NAME,
        help=f"Device name attributed to remote conflict edits (default: {DEFAULT_REMOTE_DEVICE_NAME!r})",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Emit machine-readable JSON manifest to stdout",
    )
    args = parser.parse_args(argv)

    # Install race-free self-pipe signal handlers before starting/seeding so early
    # SIGINT/SIGTERM always runs `finally:` cleanup and is never lost before waiting.
    wakeup_r, wakeup_w = os.pipe()
    os.set_blocking(wakeup_r, False)
    os.set_blocking(wakeup_w, False)
    prev_wakeup_fd = signal.set_wakeup_fd(wakeup_w, warn_on_full_buffer=False)
    stop_requested = False

    def _handle_sig(_signum: int, _frame: Any) -> None:
        nonlocal stop_requested
        stop_requested = True

    prev_sigint = signal.signal(signal.SIGINT, _handle_sig)
    prev_sigterm = signal.signal(signal.SIGTERM, _handle_sig)

    local_srv: LocalOutpostServer | None = None
    api: OutpostApiClient | None = None
    remote_token: str | None = None
    try:
        if args.local_dev:
            outpost_bin = _resolve_outpost_bin(args.outpost_bin)
            local_srv = LocalOutpostServer(outpost_bin)
            api = local_srv.start(
                email=args.email,
                username=args.username,
                password=args.password,
            )
            server_data_dir: Path | None = local_srv.data_dir
        else:
            ca_cert = Path(args.ca_cert).expanduser() if args.ca_cert else None
            api = OutpostApiClient(args.server, ca_cert_path=ca_cert)
            api.login_session(args.email, args.password)
            server_data_dir = (
                Path(args.server_data_dir).expanduser() if args.server_data_dir else None
            )

        mountpoint = Path(args.mountpoint).expanduser() if args.mountpoint else None
        if mountpoint is not None:
            if not mountpoint.is_dir():
                raise RuntimeError(f"--mountpoint does not exist or is not a directory: {mountpoint}")
            if not is_outpost_fuse_mounted(mountpoint):
                raise RuntimeError(
                    f"--mountpoint {mountpoint} is not an active Outpost Drive FUSE mount "
                    "(fuse.outpost not found in /proc/self/mountinfo); start `outpost-drive daemon` "
                    "first so ignored files are not written into an unmounted directory"
                )

        seed_res, remote_token = seed_server_fixtures(
            api,
            remote_device_name=args.remote_device_name,
            server_data_dir=server_data_dir,
        )

        if mountpoint is not None:
            seed_res.local_ignored_paths = seed_local_ignored_files(mountpoint)

        if args.create_conflict:
            if mountpoint is None:
                raise RuntimeError("--create-conflict requires --mountpoint <mounted Outpost Drive>")
            sock_path = Path(args.socket).expanduser() if args.socket else default_ipc_socket_path()
            conflict = trigger_live_two_device_conflict(
                api,
                remote_bearer_token=remote_token,
                mountpoint=mountpoint,
                socket_path=sock_path,
            )
            seed_res.live_conflict_id = str(conflict["id"])

        summary = seed_res.to_dict()
        if local_srv is not None:
            summary["local_dev"] = {
                "base_url": local_srv.base_url,
                "ca_cert_path": str(local_srv.ca_cert_path),
                "data_dir": str(local_srv.data_dir),
                "email": args.email,
                "password": args.password,
            }

        if args.json:
            print(json.dumps(summary, indent=2), flush=True)
        else:
            print(f"Seeded Outpost Drive QA Workspace on {seed_res.server_url} (user {seed_res.user_id})")
            print("  Large (>10 MiB) media:")
            for rel, meta in seed_res.large_media.items():
                print(f"    - {rel} ({meta['size_bytes']:,} bytes)")
            print(f"  Multi-select files: {len(seed_res.multi_select)} under {fixtures.MULTI_SELECT_DIR}/")
            print(f"  Obsidian notes: {len(seed_res.notes_seeded)} under Notes/")
            print(
                f"  Notes/.obsidian/ status: mode={seed_res.obsidian_seeding_mode} "
                f"(REST probe HTTP {seed_res.obsidian_api_probe_status})"
            )
            if seed_res.obsidian_seeding_mode == "blocked_by_server_external_tool_api_policy":
                print(
                    "    Note: Outpost's REST folder API classifies `.obsidian` as `external_tool` "
                    "(internal/drive/local.go). Pass --server-data-dir <OUTPOST_DATA_DIR> on a "
                    "Local Disk server to mirror an existing Obsidian vault and run /api/v1/drive/rescan."
                )
            if seed_res.local_ignored_paths:
                print(
                    f"  Local ignored files written in mount ({len(seed_res.local_ignored_paths)}): "
                    f"{fixtures.IGNORED_REPO_DIR}/ (.git/, .~lock.report.docx#, .DS_Store, draft.swp, ...)"
                )
            if seed_res.live_conflict_id:
                print(
                    f"  Live 2-device conflict ready: {seed_res.conflict_path} "
                    f"(id={seed_res.live_conflict_id}, remote device={seed_res.remote_device_name!r})"
                )
            else:
                print(
                    f"  Conflict base file ready: {seed_res.conflict_path} "
                    "(re-run with --mountpoint and --create-conflict once Outpost Drive is mounted)"
                )

        if local_srv is not None:
            banner_stream = sys.stderr if args.json else sys.stdout
            print(
                "\nLocal dev Outpost HTTPS server is running.\n"
                f"  URL:      {local_srv.base_url}\n"
                f"  CA cert:  {local_srv.ca_cert_path}\n"
                f"  Email:    {args.email}\n"
                f"  Password: {args.password}\n"
                f"  Login:    outpost-drive login --server {local_srv.base_url} --ca-cert {local_srv.ca_cert_path}\n"
                "Press Ctrl-C to stop and clean up.",
                file=banner_stream,
                flush=True,
            )
            if stop_requested:
                return 0
            return _wait_for_signal_or_proc_exit(wakeup_r, local_srv.proc)
        return 0
    finally:
        if api is not None and remote_token is not None:
            api.revoke_oauth_token(remote_token)
        if local_srv is not None:
            local_srv.stop(remove_workdir=True)
        signal.signal(signal.SIGINT, prev_sigint)
        signal.signal(signal.SIGTERM, prev_sigterm)
        signal.set_wakeup_fd(prev_wakeup_fd)
        os.close(wakeup_r)
        os.close(wakeup_w)


if __name__ == "__main__":
    raise SystemExit(main())
