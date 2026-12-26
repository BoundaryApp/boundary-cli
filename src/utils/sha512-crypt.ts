import crypto from 'crypto';

/**
 * SHA-512 crypt (`$6$`), as glibc crypt(3) and `chpasswd -e` read it. Written out here because
 * Node has no crypt(3) and macOS LibreSSL's `openssl passwd` may lack `-6`.
 * Spec: https://www.akkadia.org/drepper/SHA-crypt.txt
 */

const ITOA64 = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const ROUNDS = 5000;
const MAX_SALT = 16;

const ORDER: Array<[number, number, number]> = [
  [0, 21, 42], [22, 43, 1], [44, 2, 23], [3, 24, 45], [25, 46, 4], [47, 5, 26], [6, 27, 48],
  [28, 49, 7], [50, 8, 29], [9, 30, 51], [31, 52, 10], [53, 11, 32], [12, 33, 54], [34, 55, 13],
  [56, 14, 35], [15, 36, 57], [37, 58, 16], [59, 17, 38], [18, 39, 60], [40, 61, 19], [62, 20, 41],
];

function sha512(...parts: Buffer[]): Buffer {
  const h = crypto.createHash('sha512');
  for (const p of parts) h.update(p);
  return h.digest();
}

/** `digest` repeated to `length` bytes. */
function stretch(digest: Buffer, length: number): Buffer {
  const out = Buffer.alloc(length);
  for (let i = 0; i < length; i += digest.length) {
    digest.copy(out, i, 0, Math.min(digest.length, length - i));
  }
  return out;
}

function b64From24(b2: number, b1: number, b0: number, n: number): string {
  let w = (b2 << 16) | (b1 << 8) | b0;
  let out = '';
  for (let i = 0; i < n; i++) {
    out += ITOA64[w & 0x3f];
    w >>= 6;
  }
  return out;
}

/** True when `salt` only uses characters crypt(3) allows. */
export function isCryptSalt(salt: string): boolean {
  return salt.length > 0 && salt.length <= MAX_SALT && [...salt].every((c) => ITOA64.includes(c));
}

export function sha512Crypt(password: string, salt: string): string {
  if (!isCryptSalt(salt)) {
    throw new Error('SHA-512 crypt salt must be 1 to 16 characters from [./0-9A-Za-z]');
  }
  const P = Buffer.from(password, 'utf8');
  const S = Buffer.from(salt, 'utf8');

  const B = sha512(P, S, P);
  const a = crypto.createHash('sha512');
  a.update(P);
  a.update(S);
  a.update(stretch(B, P.length));
  for (let n = P.length; n > 0; n >>= 1) {
    a.update(n & 1 ? B : P);
  }
  let C = a.digest();

  const DP = sha512(...Array<Buffer>(P.length).fill(P));
  const Pp = stretch(DP, P.length);
  const DS = sha512(...Array<Buffer>(16 + C[0]!).fill(S));
  const Sp = stretch(DS, S.length);

  for (let i = 0; i < ROUNDS; i++) {
    const h = crypto.createHash('sha512');
    h.update(i & 1 ? Pp : C);
    if (i % 3 !== 0) h.update(Sp);
    if (i % 7 !== 0) h.update(Pp);
    h.update(i & 1 ? C : Pp);
    C = h.digest();
  }

  let encoded = '';
  for (const [x, y, z] of ORDER) {
    encoded += b64From24(C[x]!, C[y]!, C[z]!, 4);
  }
  encoded += b64From24(0, 0, C[63]!, 2);
  return `$6$${salt}$${encoded}`;
}

/**
 * Salt for a server's sudo password: fixed for a project, environment and user, so rendering
 * user_data twice gives the same script and Terraform doesn't see a change. Not derived from the
 * password, which would let a guess be checked without the 5000 rounds.
 */
export function deriveSudoSalt(project: string, environment: string, username: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(`boundary sudo_password salt\0${project}\0${environment}\0${username}`)
    .digest();
  let salt = '';
  for (let i = 0; i < MAX_SALT; i++) salt += ITOA64[digest[i]! & 0x3f];
  return salt;
}
