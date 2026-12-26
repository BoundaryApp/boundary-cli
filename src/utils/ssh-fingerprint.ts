import sshpk from 'sshpk';

/** MD5 fingerprint (colon-separated) for an SSH public key — matches terraform-generator Hetzner template. */
export function computeMd5SshFingerprint(publicKey: string): string {
  const key = sshpk.parseKey(publicKey.trim(), 'auto');
  return key.fingerprint('md5').toString();
}
