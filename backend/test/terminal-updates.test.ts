import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { generateIdentity, signDocument } from '../src/modules/control/keys.js';

// FastFood Terminal (admin-desktop/terminal-updates.cjs): only a release signed by the
// central server, for the TERMINAL platform, with the same URL and SHA-256, is trusted.
const require = createRequire(import.meta.url);
const { verifyRelease, compareVersions } =
  require('../../admin-desktop/terminal-updates.cjs') as {
    verifyRelease: (update: object, publicKey: string) => boolean;
    compareVersions: (a: string, b: string) => number;
  };

const centre = generateIdentity();
const stranger = generateIdentity();
const release = {
  version: '1.19.0',
  url: 'https://example.com/FastFood-Terminal-Setup-1.19.0.exe',
  sha256: 'b'.repeat(64),
  size: 10,
};
const signed = (key: string, platform = 'TERMINAL', extra: object = {}) => ({
  ...release,
  ...extra,
  signature: signDocument(key, {
    t: 'release',
    platform,
    version: release.version,
    url: release.url,
    sha256: release.sha256,
    size: release.size,
  }),
});

describe('Terminal update signature', () => {
  it('accepts the centre-signed TERMINAL release', () => {
    expect(verifyRelease(signed(centre.privateKeyPem), centre.publicKey)).toBe(
      true,
    );
  });
  it('refuses another key, another platform, or a changed address / checksum', () => {
    expect(
      verifyRelease(signed(stranger.privateKeyPem), centre.publicKey),
    ).toBe(false);
    expect(
      verifyRelease(signed(centre.privateKeyPem, 'EXE'), centre.publicKey),
    ).toBe(false);
    expect(
      verifyRelease(
        signed(centre.privateKeyPem, 'TERMINAL', {
          url: 'https://evil.example/x.exe',
        }),
        centre.publicKey,
      ),
    ).toBe(false);
    expect(
      verifyRelease(
        signed(centre.privateKeyPem, 'TERMINAL', { sha256: 'c'.repeat(64) }),
        centre.publicKey,
      ),
    ).toBe(false);
    expect(
      verifyRelease({ ...release, signature: 'garbage' }, centre.publicKey),
    ).toBe(false);
  });
  it('compares versions numerically', () => {
    expect(compareVersions('1.19.0', '1.18.10')).toBe(1);
    expect(compareVersions('1.9.0', '1.10.0')).toBe(-1);
    expect(compareVersions('1.19.0', '1.19.0')).toBe(0);
  });
});
