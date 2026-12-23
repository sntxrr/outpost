#!/usr/bin/env python3
"""Boots a compiled `outpost` binary over direct loopback HTTPS with an ephemeral
self-signed TLS certificate, synchronizes strictly on the observable
`"listening with TLS"` JSON stdout event (zero sleep waits), fetches
`GET /api/v1/meta`, and prints the JSON response to stdout.
"""

from __future__ import annotations

import argparse
import json
import os
import select
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

MAX_START_ATTEMPTS = 3
START_TIMEOUT_SECS = 30.0
HTTP_TIMEOUT_SECS = 10.0


def fail(msg: str) -> None:
    print(f"probe-meta: {msg}", file=sys.stderr)
    sys.exit(1)


def allocate_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def generate_self_signed_tls(work_dir: str) -> tuple[str, str]:
    cnf_path = os.path.join(work_dir, "openssl.cnf")
    cert_path = os.path.join(work_dir, "server.crt")
    key_path = os.path.join(work_dir, "server.key")

    with open(cnf_path, "w", encoding="utf-8") as fh:
        fh.write(
            "[req]\n"
            "distinguished_name = req_dn\n"
            "x509_extensions = v3_ext\n"
            "prompt = no\n"
            "\n"
            "[req_dn]\n"
            "CN = 127.0.0.1\n"
            "\n"
            "[v3_ext]\n"
            "basicConstraints = critical,CA:TRUE\n"
            "keyUsage = critical,digitalSignature,keyEncipherment,keyCertSign\n"
            "extendedKeyUsage = serverAuth\n"
            "subjectAltName = IP:127.0.0.1\n"
        )

    proc = subprocess.run(
        [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            key_path,
            "-out",
            cert_path,
            "-days",
            "1",
            "-config",
            cnf_path,
            "-extensions",
            "v3_ext",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        fail(f"openssl failed to generate ephemeral TLS cert: {proc.stderr.strip()}")
    return cert_path, key_path


def stop_process(proc: subprocess.Popen[bytes]) -> None:
    if proc.poll() is not None:
        return
    try:
        proc.terminate()
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=5)
    except OSError:
        pass


def try_probe_once(outpost_bin: str, work_dir: str, cert_path: str, key_path: str) -> str:
    data_dir = tempfile.mkdtemp(prefix="data-", dir=work_dir)
    stderr_path = os.path.join(data_dir, "stderr.log")
    port = allocate_loopback_port()
    listen_addr = f"127.0.0.1:{port}"
    public_url = f"https://{listen_addr}"

    env = {k: v for k, v in os.environ.items() if not k.startswith("OUTPOST_")}
    env.update(
        {
            "OUTPOST_DATA_DIR": data_dir,
            "OUTPOST_LISTEN_ADDR": listen_addr,
            "OUTPOST_PUBLIC_URL": public_url,
            "OUTPOST_LOG_FORMAT": "json",
            "OUTPOST_TLS_CERT_FILE": cert_path,
            "OUTPOST_TLS_KEY_FILE": key_path,
            "OUTPOST_HTTPS_ENFORCEMENT": "enforce",
        }
    )

    with open(stderr_path, "wb") as err_fh:
        proc = subprocess.Popen(
            [outpost_bin, "serve"],
            cwd=data_dir,
            env=env,
            stdout=subprocess.PIPE,
            stderr=err_fh,
        )

    assert proc.stdout is not None
    collected_stdout: list[str] = []
    ready_addr = ""
    deadline = time.monotonic() + START_TIMEOUT_SECS

    try:
        fd = proc.stdout.fileno()
        buf = b""
        while not ready_addr:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise RuntimeError("timed out waiting for outpost 'listening with TLS' log line")

            readable, _, _ = select.select([fd], [], [], remaining)
            if not readable:
                continue

            chunk = os.read(fd, 4096)
            if not chunk:
                code = proc.wait(timeout=5)
                raise RuntimeError(f"outpost exited before listening with TLS (code {code})")

            buf += chunk
            while b"\n" in buf:
                raw_line, buf = buf.split(b"\n", 1)
                line = raw_line.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                collected_stdout.append(line)
                try:
                    parsed = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(parsed, dict) and parsed.get("msg") == "listening with TLS":
                    addr = parsed.get("addr")
                    if isinstance(addr, str) and addr:
                        ready_addr = addr
                        break

        ctx = ssl.create_default_context(cafile=cert_path)
        opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}),
            urllib.request.HTTPSHandler(context=ctx),
        )
        url = f"https://{ready_addr}/api/v1/meta"
        req = urllib.request.Request(url, headers={"Accept": "application/json"})
        try:
            with opener.open(req, timeout=HTTP_TIMEOUT_SECS) as resp:
                if resp.status != 200:
                    raise RuntimeError(f"GET {url} returned HTTP {resp.status}")
                body = resp.read().decode("utf-8")
        except urllib.error.URLError as exc:
            raise RuntimeError(f"GET {url} failed: {exc}") from exc

        # Ensure response is valid JSON before returning.
        parsed_meta = json.loads(body)
        if not isinstance(parsed_meta, dict):
            raise RuntimeError(f"GET {url} did not return a JSON object")
        return json.dumps(parsed_meta, indent=2) + "\n"
    except Exception as exc:
        stop_process(proc)
        stderr_text = ""
        try:
            with open(stderr_path, "r", encoding="utf-8", errors="replace") as fh:
                stderr_text = fh.read().strip()
        except OSError:
            pass
        stdout_text = "\n".join(collected_stdout)
        raise RuntimeError(
            f"{exc}\nstdout:\n{stdout_text}\nstderr:\n{stderr_text}"
        ) from exc
    finally:
        stop_process(proc)
        try:
            proc.stdout.close()
        except OSError:
            pass


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Probe GET /api/v1/meta over direct HTTPS from a compiled outpost binary."
    )
    parser.add_argument("--outpost-bin", required=True, help="Path to executable outpost binary")
    args = parser.parse_args()

    outpost_bin = os.path.abspath(args.outpost_bin)
    if not os.path.isfile(outpost_bin) or not os.access(outpost_bin, os.X_OK):
        fail(f"outpost binary is not executable: {outpost_bin}")

    with tempfile.TemporaryDirectory(prefix="outpost-drive-probe-meta-") as work_dir:
        cert_path, key_path = generate_self_signed_tls(work_dir)
        last_err = ""
        for attempt in range(1, MAX_START_ATTEMPTS + 1):
            try:
                meta_json = try_probe_once(outpost_bin, work_dir, cert_path, key_path)
                sys.stdout.write(meta_json)
                return
            except RuntimeError as exc:
                last_err = f"attempt {attempt}/{MAX_START_ATTEMPTS}: {exc}"
        fail(f"failed to probe /api/v1/meta from {outpost_bin}:\n{last_err}")


if __name__ == "__main__":
    main()
