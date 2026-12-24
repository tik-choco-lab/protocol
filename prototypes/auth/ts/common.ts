// Draft interoperability prototype. Do not use in production.
import {
  createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject,
} from 'node:crypto';

export type Json = null | boolean | number | string | Json[] | JsonObject;
export type JsonObject = { [key: string]: Json };

export class Rejection extends Error {
  readonly reason: string;
  readonly index?: number;

  constructor(reason: string, index?: number) {
    super(reason);
    this.reason = reason;
    this.index = index;
  }
}

export function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Rejection(reason);
}

export function rethrowAt(error: unknown, index: number): never {
  if (error instanceof Rejection) throw new Rejection(error.reason, index);
  throw error;
}

export function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function fields(value: JsonObject, required: string, optional = ''): boolean {
  const keys = required.split(' ');
  const allowed = [...keys, ...optional.split(' ').filter(Boolean)];
  return keys.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => allowed.includes(key));
}

export function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function ordered<T>(items: T[], key: (item: T) => string): boolean {
  return items.every((item, i) => i === 0 || key(items[i - 1]) < key(item));
}

export const wellFormed = (value: string): boolean => !/[\uD800-\uDFFF]/u.test(value);
export const utf8 = (value: string): Buffer => Buffer.from(value, 'utf8');

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function decodeUtf8(bytes: Buffer): string | undefined {
  try {
    return decoder.decode(bytes);
  } catch (error) {
    if (error instanceof TypeError && 'code' in error &&
        error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') return undefined;
    throw error;
  }
}

export function parseStrict(bytes: Buffer): Json {
  const decoded = decodeUtf8(bytes);
  check(decoded !== undefined, 'utf8');
  const source = decoded;
  check(!source.startsWith('\uFEFF'), 'bom');
  const whitespace = /[ \t\n\r]*/y;
  const quoted = /"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
  const numeric = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
  let offset = 0;

  function token(pattern: RegExp): string | undefined {
    pattern.lastIndex = offset;
    const match = pattern.exec(source);
    if (match) offset = pattern.lastIndex;
    return match?.[0];
  }

  function take(char: string): boolean {
    token(whitespace);
    if (source[offset] !== char) return false;
    offset++;
    return true;
  }

  function string(): string {
    const raw = token(quoted);
    check(raw !== undefined, 'syntax');
    const value: string = JSON.parse(raw);
    check(wellFormed(value), 'surrogate');
    return value;
  }

  function value(depth: number): Json {
    token(whitespace);
    const char = source[offset];
    if (char === '{' || char === '[') {
      check(depth <= 128, 'depth');
      offset++;
      if (char === '[') {
        const array: Json[] = [];
        if (!take(']')) {
          do array.push(value(depth + 1)); while (take(','));
          check(take(']'), 'syntax');
        }
        return array;
      }

      const object: JsonObject = Object.create(null);
      if (!take('}')) {
        do {
          token(whitespace);
          const key = string();
          check(!Object.hasOwn(object, key), 'duplicate-key');
          check(take(':'), 'syntax');
          object[key] = value(depth + 1);
        } while (take(','));
        check(take('}'), 'syntax');
      }
      return object;
    }

    if (char === '"') return string();
    for (const [literal, result] of [['true', true], ['false', false], ['null', null]] as const) {
      if (source.startsWith(literal, offset)) {
        offset += literal.length;
        return result;
      }
    }
    const raw = token(numeric);
    check(raw !== undefined && !/[.eE0-9]/.test(source[offset] ?? ''), 'syntax');
    const number = Number(raw);
    check(!/[.eE]/.test(raw) && raw !== '-0' && Number.isSafeInteger(number), 'number');
    return number;
  }

  const result = value(1);
  token(whitespace);
  check(offset === source.length, 'syntax');
  return result;
}

export function canonical(value: Json): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (isObject(value)) {
    return '{' + Object.keys(value).sort().map(key =>
      canonical(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  if (typeof value === 'string') check(wellFormed(value), 'surrogate');
  if (typeof value === 'number') check(Number.isSafeInteger(value) && !Object.is(value, -0), 'number');
  return JSON.stringify(value);
}

export function base64url(value: unknown, length?: number): Buffer | undefined {
  if (typeof value !== 'string') return undefined;
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') === value && (length === undefined || bytes.length === length)) {
    return bytes;
  }
}

export function isHex(value: unknown, length: number): value is string {
  return typeof value === 'string' && value.length === length && !/[^a-f0-9]/.test(value);
}

export function fromHex(value: string): Buffer {
  if (value.length % 2 !== 0 || !isHex(value, value.length)) throw new Error('Invalid fixture hex');
  return Buffer.from(value, 'hex');
}

export function sha256(...parts: (string | Buffer)[]): Buffer {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest();
}

const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const didPrefix = 'did:key:z';

function base58(bytes: Buffer): string {
  let n = BigInt('0x' + bytes.toString('hex'));
  let result = '';
  while (n > 0n) {
    result = alphabet[Number(n % 58n)] + result;
    n /= 58n;
  }
  return result;
}

const prime = 2n ** 255n - 19n;
const mod = (n: bigint): bigint => (n % prime + prime) % prime;

function pow(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  for (let n = exponent; n > 0n; n >>= 1n) {
    if (n & 1n) result = mod(result * base);
    base = mod(base * base);
  }
  return result;
}

const edwardsD = mod(-121665n * pow(121666n, prime - 2n));
const sqrtMinusOne = pow(2n, (prime - 1n) / 4n);

function validEd25519Point(bytes: Buffer): boolean {
  // RFC 8032 point decoding, then three doublings to check [8]P != identity.
  const encoded = BigInt('0x' + Buffer.from(bytes).reverse().toString('hex'));
  const signBit = encoded >> 255n;
  const y = encoded & (2n ** 255n - 1n);
  if (y >= prime) return false;
  const u = mod(y * y - 1n);
  const v = mod(edwardsD * y * y + 1n);
  let x = mod(u * pow(v, 3n) * pow(mod(u * pow(v, 7n)), (prime - 5n) / 8n));
  if (mod(v * x * x) !== u) x = mod(x * sqrtMinusOne);
  if (mod(v * x * x) !== u || (x === 0n && signBit === 1n)) return false;

  let X = (x & 1n) === signBit ? x : mod(-x);
  let Y = y;
  let Z = 1n;
  for (let i = 0; i < 3; i++) {
    const a = mod(X * X);
    const b = mod(Y * Y);
    const c = mod(2n * Z * Z);
    const e = mod((X + Y) ** 2n - a - b);
    const g = mod(b - a);
    const f = mod(g - c);
    X = mod(e * f);
    Y = mod(g * (-a - b));
    Z = mod(f * g);
  }
  return X !== 0n || Y !== Z;
}

export function didKey(did: unknown): KeyObject | undefined {
  if (typeof did !== 'string' || did.length !== 56 || !did.startsWith(didPrefix)) return undefined;
  let n = 0n;
  for (const char of did.slice(didPrefix.length)) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) return undefined;
    n = n * 58n + BigInt(digit);
  }
  const hex = n.toString(16);
  if (hex.length !== 68 || !hex.startsWith('ed01')) return undefined;
  const raw = Buffer.from(hex.slice(4), 'hex');
  if (validEd25519Point(raw)) return rawPublicKey('ed25519', raw);
}

export function isDid(value: unknown): value is string {
  return didKey(value) !== undefined;
}

type Curve = 'ed25519' | 'x25519';
const oidSuffix = { ed25519: '70', x25519: '6e' };

export function rawPrivateKey(curve: Curve, raw: Buffer): KeyObject {
  if (raw.length !== 32) throw new Error('Expected 32-byte private key');
  const der = Buffer.concat([Buffer.from('302e020100300506032b65' + oidSuffix[curve] + '04220420', 'hex'), raw]);
  return createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
}

export function rawPublicKey(curve: Curve, raw: Buffer): KeyObject {
  if (raw.length !== 32) throw new Error('Expected 32-byte public key');
  const der = Buffer.concat([Buffer.from('302a300506032b65' + oidSuffix[curve] + '032100', 'hex'), raw]);
  return createPublicKey({ key: der, format: 'der', type: 'spki' });
}

export function publicBytes(privateKey: KeyObject): Buffer {
  return createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
}

export function dummyKey(byte: number): KeyObject {
  if (!Number.isInteger(byte) || byte < 0 || byte > 255) throw new Error('Invalid dummy seed byte');
  return rawPrivateKey('ed25519', Buffer.alloc(32, byte));
}

export function didFromKey(key: KeyObject): string {
  return didPrefix + base58(Buffer.concat([Buffer.from('ed01', 'hex'), publicBytes(key)]));
}

export function signingString(domain: string, { sig: _sig, ...body }: JsonObject): string {
  return domain + '\n' + canonical(body);
}

export function signText(key: KeyObject, message: string | Buffer): string {
  return sign(null, typeof message === 'string' ? utf8(message) : message, key).toString('base64url');
}

export function verifyText(key: KeyObject, message: string | Buffer, signature: Buffer): boolean {
  return verify(null, typeof message === 'string' ? utf8(message) : message, key, signature);
}
