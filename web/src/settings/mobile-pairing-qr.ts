import { encode } from 'uqr';
import { encodeMobilePairingPayload, type MobilePairingPayload } from './devices';

export interface MobilePairingQR {
  readonly size: number;
  readonly path: string;
  readonly payload: string;
}

/**
 * Encodes a Mobile Pairing payload into a crisp single-path SVG QR geometry
 * with an ISO-standard 4-module quiet zone and medium error correction.
 * Kept separate from devices.ts so the workspace shell never bundles uqr.
 */
export function buildMobilePairingQR(pairing: MobilePairingPayload): MobilePairingQR {
  const payload = encodeMobilePairingPayload(pairing);
  const { size, data } = encode(payload, { ecc: 'M', border: 4 });
  const segments: string[] = [];

  for (let y = 0; y < size; y++) {
    const row = data[y]!;
    let x = 0;
    while (x < size) {
      if (!row[x]) {
        x += 1;
        continue;
      }
      const start = x;
      while (x < size && row[x]) {
        x += 1;
      }
      const run = x - start;
      segments.push(`M${start} ${y}h${run}v1h-${run}z`);
    }
  }

  return {
    size,
    path: segments.join(''),
    payload,
  };
}
