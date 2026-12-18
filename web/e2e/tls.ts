import { execFile } from 'node:child_process';
import { createHash, createPublicKey } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type LoopbackTLSCert = {
  keyPath: string;
  certPath: string;
  key: string;
  cert: string;
  /** Base64 SHA-256 hash of the cert's SubjectPublicKeyInfo, for Chromium's --ignore-certificate-errors-spki-list. */
  spkiHash: string;
};

/** Computes the base64 SHA-256 SPKI fingerprint expected by Chromium's `--ignore-certificate-errors-spki-list`. */
export function computeCertSPKIHash(certPEM: string): string {
  const spki = createPublicKey(certPEM).export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(spki).digest('base64');
}

export type LocalHTTPSProxy = {
  origin: string;
  certPath: string;
  setUpstream: (url: string) => void;
  close: () => Promise<void>;
};

const trustedCerts = new Set<string>();
let sharedCertPromise: Promise<LoopbackTLSCert> | null = null;

/**
 * Generates a self-signed loopback TLS certificate/key pair with proper
 * loopback SANs (`localhost`, `127.0.0.1`, `::1`) and CA/serverAuth usages so
 * Node.js TLS verification trusts it when configured as a scoped CA.
 */
export async function generateLoopbackTLSCert(dir: string): Promise<LoopbackTLSCert> {
  const keyPath = join(dir, 'tls.key');
  const certPath = join(dir, 'tls.crt');
  await execFileAsync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,digitalSignature,keyCertSign',
    '-addext', 'extendedKeyUsage=serverAuth',
    '-days', '1',
    '-keyout', keyPath,
    '-out', certPath,
  ]);
  const [key, cert] = await Promise.all([readFile(keyPath, 'utf8'), readFile(certPath, 'utf8')]);
  return { keyPath, certPath, key, cert, spkiHash: computeCertSPKIHash(cert) };
}

/**
 * Adds a generated loopback TLS certificate to Node's default CA store for this
 * process without disabling TLS verification globally. Must be called before
 * the first `https://` `fetch()` in a process that did not inherit the cert via
 * `NODE_EXTRA_CA_CERTS`.
 */
export function trustTLSCert(certPEM: string): void {
  const normalized = certPEM.trim();
  if (!normalized || trustedCerts.has(normalized)) return;
  const current = getCACertificates('default');
  if (!current.some((existing) => existing.trim() === normalized)) {
    setDefaultCACertificates([...current, certPEM]);
  }
  trustedCerts.add(normalized);
}

/**
 * Returns a PEM file path suitable for `NODE_EXTRA_CA_CERTS` that includes
 * `certPEM` alongside any pre-existing `NODE_EXTRA_CA_CERTS` bundle.
 */
export async function prepareExtraCACertsFile(dir: string, certPath: string, certPEM: string): Promise<string> {
  const existingPath = process.env.NODE_EXTRA_CA_CERTS?.trim();
  if (!existingPath || existingPath === certPath) return certPath;
  try {
    const existing = await readFile(existingPath, 'utf8');
    if (existing.includes(certPEM.trim())) return existingPath;
    const bundlePath = join(dir, 'tls-ca-bundle.pem');
    await writeFile(bundlePath, existing.trimEnd() + '\n' + certPEM);
    return bundlePath;
  } catch {
    return certPath;
  }
}

/**
 * Loads the shared E2E loopback TLS certificate created by `global-setup.ts`,
 * or generates one process-scoped fallback certificate when running outside
 * `global-setup.ts` (such as the docs screenshot runner).
 */
export function loadOrCreateSharedTLSCert(): Promise<LoopbackTLSCert> {
  if (sharedCertPromise) return sharedCertPromise;
  sharedCertPromise = (async () => {
    const certPath = process.env.OUTPOST_E2E_TLS_CERT?.trim();
    const keyPath = process.env.OUTPOST_E2E_TLS_KEY?.trim();
    if (certPath && keyPath) {
      const [key, cert] = await Promise.all([readFile(keyPath, 'utf8'), readFile(certPath, 'utf8')]);
      trustTLSCert(cert);
      return { keyPath, certPath, key, cert, spkiHash: computeCertSPKIHash(cert) };
    }
    const dir = mkdtempSync(join(tmpdir(), 'outpost-e2e-tls-'));
    process.once('exit', () => {
      try {
        rmSync(dir, { force: true, recursive: true });
      } catch {
        // Best-effort cleanup on process exit.
      }
    });
    const generated = await generateLoopbackTLSCert(dir);
    trustTLSCert(generated.cert);
    return generated;
  })().catch((error) => {
    sharedCertPromise = null;
    throw error;
  });
  return sharedCertPromise;
}

/**
 * Starts a local HTTPS reverse proxy on `127.0.0.1:0` using the shared
 * loopback TLS certificate (or an explicitly supplied one).
 */
export async function startHTTPSProxy(tlsCert?: LoopbackTLSCert): Promise<LocalHTTPSProxy> {
  const cert = tlsCert ?? await loadOrCreateSharedTLSCert();
  trustTLSCert(cert.cert);
  let upstream = '';
  const proxy = createServer({ key: cert.key, cert: cert.cert }, (incoming, outgoing) => {
    if (!upstream) {
      outgoing.writeHead(503).end();
      return;
    }
    const upstreamRequest = request(upstream + (incoming.url ?? '/'), {
      method: incoming.method,
      headers: {
        ...incoming.headers,
        'x-forwarded-proto': 'https',
        'x-forwarded-host': incoming.headers.host,
      },
    }, (response) => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      outgoing.flushHeaders();
      response.on('error', () => {
        outgoing.destroy();
      });
      response.pipe(outgoing);
    });
    upstreamRequest.on('error', () => {
      if (!outgoing.headersSent) {
        outgoing.writeHead(502).end();
      } else {
        outgoing.destroy();
      }
    });
    incoming.on('error', () => {
      upstreamRequest.destroy();
    });
    outgoing.on('close', () => {
      if (!outgoing.writableEnded) {
        upstreamRequest.destroy();
      }
    });
    incoming.pipe(upstreamRequest);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const address = proxy.address();
  if (!address || typeof address === 'string') {
    proxy.close();
    throw new Error('HTTPS proxy did not bind a TCP port');
  }
  return {
    origin: 'https://127.0.0.1:' + address.port,
    certPath: cert.certPath,
    setUpstream(url: string) { upstream = url; },
    async close() {
      const closed = once(proxy, 'close');
      proxy.close();
      proxy.closeAllConnections();
      await closed;
    },
  };
}
