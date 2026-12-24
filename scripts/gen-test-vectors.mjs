#!/usr/bin/env node
// Public, deterministic cross-language fixtures for the data-contracts specs.
// These are TEST keys/nonces only. No production identity, RNG or network I/O.
// node scripts/gen-test-vectors.mjs [--check]

import assert from 'node:assert/strict';
import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey,
  sign, verify,
} from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { authVectors } from './auth-vectors.mjs';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'data-contracts', 'test-vectors');
const DOMAIN = 'tc-signed-envelope/v2\n';
const MAX_INT = 9007199254740991n;
const PEER_MAX = 7800;
const RECORD_MAX = 56 * 1024;
const SKEW = 300_000;
const WINDOW = 120_000;
const DAY = 86_400_000;
const utf8 = (s) => Buffer.from(s, 'utf8');
const byteLen = (s) => Buffer.byteLength(s, 'utf8');
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = (v, k) => Object.hasOwn(v, k);
const uint = (v) => Number.isSafeInteger(v) && v >= 0 && !Object.is(v, -0);
class Rejection extends Error {}
const reject = (reason) => { throw new Rejection(reason); };
const requireThat = (condition, reason) => { if (!condition) reject(reason); };

// Strict JSON parser: check the *original* token stream, rather than trusting
// JSON.parse on the whole object (which would erase duplicates and number syntax).
function scalarString(s) {
  requireThat(typeof s === 'string', 'string');
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(++i);
      requireThat(next >= 0xdc00 && next <= 0xdfff, 'surrogate');
    } else requireThat(c < 0xdc00 || c > 0xdfff, 'surrogate');
  }
  return s;
}

// Objects/arrays nest at most this deep; the top-level value is depth 1.
const MAX_DEPTH = 128;
const typePattern = /^[a-z0-9][a-z0-9.-]*(:[a-z0-9][a-z0-9.-]*)+$/;

function strictParse(bytes) {
  let source;
  try { source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { reject('utf8'); }
  requireThat(source.charCodeAt(0) !== 0xfeff, 'bom');
  let p = 0, depth = 0;
  const ws = () => { while (/[ \t\n\r]/.test(source[p] ?? '')) p++; };
  const take = (char) => { ws(); if (source[p] === char) { p++; return true; } return false; };
  const expect = (char) => requireThat(take(char), 'syntax');
  function string() {
    ws();
    requireThat(source[p] === '"', 'syntax');
    const start = p++;
    while (p < source.length) {
      const c = source[p++];
      if (c === '\\') { p++; continue; }
      if (c === '"') {
        let decoded;
        try { decoded = JSON.parse(source.slice(start, p)); } catch { reject('syntax'); }
        return scalarString(decoded);
      }
    }
    reject('syntax');
  }
  function value() {
    ws();
    if (source[p] === '"') return string();
    if (take('{')) {
      requireThat(++depth <= MAX_DEPTH, 'depth');
      const out = Object.create(null);
      if (take('}')) { depth--; return out; }
      do {
        const key = string();
        requireThat(!own(out, key), 'duplicate-key');
        expect(':');
        out[key] = value();
      } while (take(','));
      expect('}');
      depth--;
      return out;
    }
    if (take('[')) {
      requireThat(++depth <= MAX_DEPTH, 'depth');
      const out = [];
      if (take(']')) { depth--; return out; }
      do { out.push(value()); } while (take(','));
      expect(']');
      depth--;
      return out;
    }
    for (const [literal, decoded] of [['true', true], ['false', false], ['null', null]]) {
      if (source.startsWith(literal, p)) { p += literal.length; return decoded; }
    }
    const token = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(source.slice(p))?.[0];
    requireThat(token !== undefined, 'syntax');
    requireThat(/^(?:0|-?[1-9][0-9]*)$/.test(token), 'number');
    const n = BigInt(token);
    requireThat(n >= -MAX_INT && n <= MAX_INT, 'number');
    p += token.length;
    return Number(n);
  }
  const result = value();
  ws();
  requireThat(p === source.length, 'syntax');
  return result;
}

const escapes = { '"': '\\"', '\\': '\\\\', '\b': '\\b', '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t' };
const quote = (s) => '"' + scalarString(s).replace(/["\\\u0000-\u001f]/g,
  (c) => escapes[c] ?? `\\u00${c.charCodeAt(0).toString(16).padStart(2, '0')}`) + '"';

function canonical(value) {
  if (value === null || typeof value === 'boolean') return String(value);
  if (typeof value === 'string') return quote(value);
  if (typeof value === 'number') {
    requireThat(Number.isSafeInteger(value) && !Object.is(value, -0), 'number');
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  requireThat(object(value), 'json-value');
  // Array#sort without a locale comparator uses unsigned UTF-16 code units.
  return `{${Object.keys(value).sort().map((k) => `${quote(k)}:${canonical(value[k])}`).join(',')}}`;
}

function signingString(envelope) {
  const { signature, ...unsigned } = envelope;
  return DOMAIN + canonical(unsigned);
}

const digest = (envelope) => sha256(utf8(canonical(envelope)));
const b58alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(bytes) {
  let n = BigInt(`0x${bytes.toString('hex') || '0'}`);
  let out = '';
  while (n > 0n) { out = b58alphabet[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; out = '1' + out; }
  return out;
}

function fromBase58(text) {
  let n = 0n;
  for (const c of text) {
    const digit = b58alphabet.indexOf(c);
    requireThat(digit >= 0, 'did');
    n = n * 58n + BigInt(digit);
  }
  let hex = n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  return Buffer.concat([Buffer.alloc(/^1*/.exec(text)[0].length), n ? Buffer.from(hex, 'hex') : Buffer.alloc(0)]);
}

// RFC 8410 DER encodings. Private keys are created from public TEST seeds only.
const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI = Buffer.from('302a300506032b6570032100', 'hex');
function fixtureKey(seedByte) {
  const seed = Buffer.alloc(32, seedByte);
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8, seed]), type: 'pkcs8', format: 'der' });
  const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  assert.deepEqual(publicKey.subarray(0, SPKI.length), SPKI);
  const raw = publicKey.subarray(SPKI.length);
  const did = 'did:key:z' + base58(Buffer.concat([Buffer.from([0xed, 0x01]), raw]));
  assert.equal(did.length, 56);
  // Dummy test keys: the seed is one byte repeated 32 times (e.g. 0x01 → 0101…01).
  return { dummySeedByte: seedByte, did, privateKey };
}

function keyFromDid(did) {
  requireThat(typeof did === 'string' && did.length === 56 && did.startsWith('did:key:z'), 'did');
  const raw = fromBase58(did.slice('did:key:z'.length));
  requireThat(raw.length === 34 && raw[0] === 0xed && raw[1] === 1 && base58(raw) === did.slice(9), 'did');
  return createPublicKey({ key: Buffer.concat([SPKI, raw.subarray(2)]), type: 'spki', format: 'der' });
}

function decodeB64url(value, length) {
  requireThat(typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value), 'base64url');
  const bytes = Buffer.from(value, 'base64url');
  requireThat(bytes.length === length && bytes.toString('base64url') === value, 'base64url');
  return bytes;
}

function signText(key, text) { return sign(null, utf8(text), key.privateKey).toString('base64url'); }
function checkSignature(did, text, signature) {
  try { return verify(null, utf8(text), keyFromDid(did), decodeB64url(signature, 64)); }
  catch { return false; }
}

const root = fixtureKey(1);
const leaf = fixtureKey(2);
const publicFixture = ({ privateKey, ...fields }) => fields;
function signEnvelope(fields, key) {
  assert.equal(fields.fromId, key.did);
  return { ...fields, signature: signText(key, signingString(fields)) };
}

// Delegation v1 uses its existing signing domain and fixed five fields, not
// the envelope-v2 prefix. The field names have identical v1 sort order.
function delegationPayload(d) {
  return JSON.stringify({ exp: d.exp, iat: d.iat, leaf: d.leaf, root: d.root, v: d.v });
}

const issued = Date.parse('2026-07-28T04:00:00.000Z');
const expires = issued + DAY;
const now = issued + 600_000;
const delegationFields = { v: 1, root: root.did, leaf: leaf.did, iat: new Date(issued).toISOString(), exp: new Date(expires).toISOString() };
const delegation = { ...delegationFields, sig: signText(root, delegationPayload(delegationFields)) };

function validDelegation(d, from, person, at) {
  if (!object(d) || d.v !== 1 || d.root !== person || d.leaf !== from || d.leaf === d.root ||
      typeof d.iat !== 'string' || typeof d.exp !== 'string') return false;
  const start = Date.parse(d.iat);
  const end = Date.parse(d.exp);
  return start < end && end - start <= 400 * DAY && at >= start - SKEW && at <= end + SKEW &&
    checkSignature(d.root, delegationPayload(d), d.sig);
}

const auth = authVectors({ canonical, strictParse, fixtureKey, publicFixture, keyFromDid, fromBase58, decodeB64url, signText,
  checkSignature, requireThat, reject, actualResult, object, own, uint, utf8, sha256, base58,
  signBytes: (key, bytes) => sign(null, bytes, key.privateKey),
  verifyBytes: (did, bytes, signature) => {
    try { return verify(null, bytes, keyFromDid(did), decodeB64url(signature, 64)); } catch { return false; }
  } });

// The operation that an envelope stands for. tc:test is the fixtures' own type.
const segment = (text) => [...utf8(text)].map((b) => (/[A-Za-z0-9._~:-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) :
  `%${b.toString(16).toUpperCase().padStart(2, '0')}`)).join('');
function grantRequest(e) {
  if (e.type === 'tc:profile') return { use: 'profile', act: 'publish', res: '*' };
  if (e.type === 'tc:avatar') return e.kind === 'peer' ? { use: 'profile', act: 'publish', res: segment(e.roomId) } : null;
  return e.type === 'tc:test' ? { use: 'chat', act: 'post', res: segment(e.kind === 'peer' ? e.roomId : e.collection) } : null;
}
function validGrant(e, context) {
  const g = e.grant, request = grantRequest(e);
  if (!request || g.rel !== 'device' || g.par !== null || g.iss !== e.personId || g.aud !== e.fromId || own(g, 'lim')) return false;
  return actualResult(() => auth.grants.verifyGrant(utf8(canonical(g)), { ...request, at: e.kind === 'record' ? e.ts : context.now, now: context.now,
    timeProven: false, holder: e.fromId, verifier: context.verifier, trustedRoots: [], states: context.states })).accepted;
}

const cidPattern = /^[A-Za-z0-9:_-]{1,128}$/;
const sealedRefPattern = /^([A-Za-z0-9:_-]{1,84})\.([A-Za-z0-9_-]{43})$/;
function parseRef(value) {
  requireThat(typeof value === 'string', 'ref');
  const ref = value.trim();
  requireThat(ref.length > 0 && ref.length <= 128, 'ref');
  const sealed = sealedRefPattern.exec(ref);
  if (sealed) {
    try { decodeB64url(sealed[2], 32); } catch { reject('ref'); }
    return { cid: sealed[1], key: sealed[2] };
  }
  requireThat(cidPattern.test(ref), 'ref');
  return { cid: ref };
}

const whitespace = /[\p{White_Space}\uFEFF]/u;
const edgeWhitespace = /^[\p{White_Space}\uFEFF]|[\p{White_Space}\uFEFF]$/u;
const control = /\p{Cc}/u;
const scalarCount = (s) => [...scalarString(s)].length;
const boundedText = (s, scalars, bytes = Infinity) => typeof s === 'string' && scalarCount(s) <= scalars && byteLen(s) <= bytes;
const segmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });
// Unknown fields are accepted and ignored (forward compatibility); these names are reserved because they
// carry VRM keys or inline images that must never ride in a relayable profile.
const reservedProfileFields = ['vrmRef', 'avatarCid', 'portrait', 'avatarBase64', 'avatarDataUrl'];

function validUrl(value) {
  if (typeof value !== 'string' || byteLen(value) > 512 || whitespace.test(value) || control.test(value) || value.includes('\\')) return false;
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || authority.includes('@')) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && !!url.hostname && !url.username && !url.password;
  } catch { return false; }
}

function validateProfile(body) {
  requireThat(object(body) && reservedProfileFields.every((k) => !own(body, k)), 'fields');
  requireThat(boundedText(body.displayName, 64, 256) && body.displayName.length > 0 &&
    !edgeWhitespace.test(body.displayName) && !control.test(body.displayName), 'displayName');
  if (own(body, 'bio')) requireThat(boundedText(body.bio, 1000, 4000), 'bio');
  if (own(body, 'color')) requireThat(typeof body.color === 'string' && /^#[0-9a-f]{6}$/.test(body.color), 'color');
  if (own(body, 'links')) {
    requireThat(Array.isArray(body.links) && body.links.length >= 1 && body.links.length <= 8, 'links');
    for (const link of body.links) {
      requireThat(object(link) && validUrl(link.url), 'url');
      if (own(link, 'label')) requireThat(boundedText(link.label, 32), 'label');
    }
  }
  if (own(body, 'imageCid')) requireThat(typeof body.imageCid === 'string' && cidPattern.test(body.imageCid), 'imageCid');
  if (own(body, 'emoji')) requireThat(typeof body.emoji === 'string' && byteLen(scalarString(body.emoji)) <= 32 &&
    [...segmenter.segment(body.emoji)].length === 1, 'emoji');
  requireThat(uint(body.updatedAt), 'updatedAt');
}

function validateAvatar(body) {
  requireThat(object(body), 'avatar');
  parseRef(body.vrmRef);
  if (own(body, 'vrmChecksum')) requireThat(typeof body.vrmChecksum === 'string' && /^[0-9a-f]{64}$/.test(body.vrmChecksum), 'avatar');
  if (own(body, 'thumbCid')) requireThat(typeof body.thumbCid === 'string' && cidPattern.test(body.thumbCid), 'avatar');
}

const idField = (v) => typeof v === 'string' && byteLen(v) >= 1 && byteLen(v) <= 128;
const recordFields = ['collection', 'recordId', 'rev', 'op'];
const peerFields = ['roomId', 'peerId', 'toPeerId', 'nonce'];

// Verification does not use the private signing keys, or trust the case's
// expected outcome. It decodes public keys from the actual input DIDs, parses
// the raw wire, recomputes the payload, and applies checks in spec order.
function verifyEnvelope(input, context) {
  const max = context.channel === 'peer' ? PEER_MAX : RECORD_MAX;
  requireThat(input.length <= max, 'size');
  const e = strictParse(input);
  requireThat(object(e) && e.v === 2 && e.kind === context.channel && ['record', 'peer'].includes(e.kind) &&
    idField(e.type) && typePattern.test(e.type) && uint(e.ts) && object(e.body), 'schema');
  try { keyFromDid(e.fromId); keyFromDid(e.personId); decodeB64url(e.signature, 64); }
  catch { reject('schema'); }
  requireThat(!own(e, 'delegation') || !own(e, 'grant'), 'schema');
  for (const [key, max] of [['delegation', 1024], ['grant', 2048]]) {
    if (own(e, key)) requireThat(object(e[key]) && byteLen(canonical(e[key])) <= max, 'schema');
  }
  if (e.kind === 'record') {
    requireThat(peerFields.every((k) => !own(e, k)) && idField(e.collection) && idField(e.recordId) && uint(e.rev) && e.rev > 0 &&
      ['put', 'delete'].includes(e.op), 'schema');
    requireThat(e.ts - context.now <= SKEW, 'future-ts');
  } else {
    requireThat(recordFields.every((k) => !own(e, k)) && idField(e.roomId) && idField(e.peerId) &&
      (e.toPeerId === null || idField(e.toPeerId)), 'schema');
    try { decodeB64url(e.nonce, 16); } catch { reject('schema'); }
    requireThat(e.roomId === context.roomId, 'room');
    requireThat(e.peerId === context.senderPeerId, 'sender');
    requireThat(e.toPeerId === null || e.toPeerId === context.selfPeerId, 'recipient');
    requireThat(Math.abs(context.now - e.ts) <= WINDOW, 'freshness');
  }
  requireThat(checkSignature(e.fromId, signingString(e), e.signature), 'signature');
  const delegated = own(e, 'grant'), legacyDelegation = own(e, 'delegation');
  if (delegated) requireThat(validGrant(e, context), 'grant');
  else if (legacyDelegation) requireThat(validDelegation(e.delegation, e.fromId, e.personId, e.kind === 'record' ? e.ts : context.now), 'delegation');
  else requireThat(e.personId === e.fromId, 'person');
  // A DelegationV1 no longer says who acts: the device speaks for itself.
  const person = legacyDelegation ? e.fromId : e.personId;
  const hash = digest(e);
  if (e.kind === 'peer') {
    requireThat(!context.seenNonces.some((n) => n.roomId === e.roomId && n.peerId === e.peerId && n.fromId === e.fromId &&
      n.nonce === e.nonce && context.now <= Math.max(n.acceptedAt, n.ts) + WINDOW), 'nonce');
  } else requireThat(!context.seenDigests.includes(hash), 'duplicate-digest');

  // Application rules for the real tc:profile / tc:avatar types. tc:test is
  // a fixture-only type whose application explicitly allows the test writer.
  if (e.type === 'tc:profile') {
    requireThat(e.kind === 'record' && e.collection === 'tc:profile' && e.recordId === person && e.op === 'put', 'profile-authorisation');
    requireThat(input.length <= PEER_MAX, 'profile-size');
    validateProfile(e.body);
  } else if (e.type === 'tc:avatar') {
    requireThat(e.kind === 'peer', 'avatar-authorisation');
    validateAvatar(e.body);
  } else requireThat(e.type === 'tc:test', 'type');
  return { accepted: true, identity: { leaf: e.fromId, person, delegated, legacyDelegation }, signingString: signingString(e), signature: e.signature, digest: hash };
}

function actualResult(run) {
  try { return run(); } catch (error) {
    // Don't turn programming errors (e.g. TypeError) into expected negatives.
    if (!(error instanceof Rejection)) throw error;
    return { accepted: false, reason: error.message };
  }
}

function assertExpected(id, expected, run) {
  assert.deepEqual(actualResult(run), expected, id);
}

function canonicalVectors() {
  const good = (id, input, canonicalJson) => ({ id, input, expected: { accepted: true, canonical: canonicalJson } });
  const bad = (id, input, reason) => ({ id, input, expected: { accepted: false, reason } });
  const badHex = (id, inputHex, reason) => ({ id, inputHex, expected: { accepted: false, reason } });
  const cases = [
    good('utf16-order', '{"":5,"😀":4,"a":2,"é":3,"A":1,"10":10,"2":2,"Z":6,"z":7}',
      '{"10":10,"2":2,"A":1,"Z":6,"a":2,"z":7,"é":3,"😀":4,"":5}'),
    good('nested-and-array-order', ' { "z": [3, { "b": false, "A": null }, 2], "a": { "y": true, "Y": [] } }\n',
      '{"a":{"Y":[],"y":true},"z":[3,{"A":null,"b":false},2]}'),
    good('escaping', String.raw`{"s":"\u0000\u0001\u0008\u0009\u000A\u000C\u000D\u001F\"\\\/\u65e5\uD83D\uDE00\u2028\u2029"}`,
      String.raw`{"s":"\u0000\u0001\b\t\n\f\r\u001f\"\\/日😀` + '\u2028\u2029"}'),
    good('escaped-key-order', String.raw`{"\u0061":0,"\u0041":1,"\uD83D\uDE00":2,"\uE000":3,"a\u0000":4}`,
      String.raw`{"A":1,"a":0,"a\u0000":4,"😀":2,"":3}`),
    good('no-normalisation', '{"é":"é","e\u0301":"e\u0301"}', '{"e\u0301":"e\u0301","é":"é"}'),
    good('integer-limits', '[9007199254740991,-9007199254740991,0,-1,true,false,null]', '[9007199254740991,-9007199254740991,0,-1,true,false,null]'),
    good('prototype-key-is-data', '{"constructor":1,"__proto__":{"x":2}}', '{"__proto__":{"x":2},"constructor":1}'),
    good('depth-128', '['.repeat(128) + ']'.repeat(128), '['.repeat(128) + ']'.repeat(128)),
    bad('depth-129', '{"a":' + '['.repeat(128) + ']'.repeat(128) + '}', 'depth'),
    bad('fraction', '{"n":0.5}', 'number'),
    bad('whole-fraction', '{"n":1.0}', 'number'),
    bad('exponent', '{"n":1e0}', 'number'),
    bad('negative-zero', '{"n":-0}', 'number'),
    bad('unsafe-positive', '{"n":9007199254740992}', 'number'),
    bad('unsafe-negative', '{"n":-9007199254740992}', 'number'),
    bad('leading-zero', '{"n":01}', 'syntax'),
    bad('duplicate', '{"k":1,"k":2}', 'duplicate-key'),
    bad('escaped-duplicate', String.raw`{"k":1,"\u006b":2}`, 'duplicate-key'),
    bad('nested-duplicate', '{"outer":[{"k":1,"k":2}]}', 'duplicate-key'),
    bad('lone-high-surrogate', String.raw`{"s":"\ud800"}`, 'surrogate'),
    bad('lone-low-surrogate', String.raw`{"s":"\udc00"}`, 'surrogate'),
    bad('lone-surrogate-key', String.raw`{"\udfff":1}`, 'surrogate'),
    bad('raw-control', '{"s":"a\nb"}', 'syntax'),
    bad('trailing-comma', '{"n":1,}', 'syntax'),
    badHex('invalid-utf8-overlong', '22c0af22', 'utf8'),
    badHex('invalid-utf8-surrogate', '22eda08022', 'utf8'),
    badHex('utf8-bom', 'efbbbf7b7d', 'bom'),
  ];
  for (const c of cases) assertExpected(c.id, c.expected, () => ({ accepted: true,
    canonical: canonical(strictParse(c.inputHex ? Buffer.from(c.inputHex, 'hex') : utf8(c.input))) }));
  return { spec: 'TC Signed Envelope v2 / canonical JSON', cases };
}

// The exact TCAV test constants come from mistseed avatar-seal.test.ts.
const avatarCid = 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy';
const avatarPlain = Buffer.from([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
const avatarKey = Buffer.from(Array.from({ length: 32 }, (_, i) => 255 - 3 * i));
const avatarIv = Buffer.from(Array.from({ length: 12 }, (_, i) => 0x10 + i));
const avatarKeyText = avatarKey.toString('base64url');
const avatarRef = `${avatarCid}.${avatarKeyText}`;

function envelopeVectors() {
  const context = (channel, overrides = {}) => ({ channel, roomId: 'room-jp', senderPeerId: 'peer-a', selfPeerId: 'peer-b', now,
    seenNonces: [], seenDigests: [], verifier: root.did, states: [], ...overrides });
  const { grant, state } = auth.grants;
  const life = { nbf: issued, exp: expires };
  const profileGrant = grant(root, leaf, { ...life, use: 'profile', act: ['publish'] });
  const testGrant = grant(root, leaf, life);
  const directRecord = (overrides = {}) => signEnvelope({ v: 2, kind: 'record', type: 'tc:profile', collection: 'tc:profile',
    recordId: root.did, fromId: root.did, personId: root.did, rev: 1, op: 'put', ts: now,
    body: { displayName: '例 🌱', bio: 'Hello\n世界', updatedAt: now }, ...overrides }, root);
  const delegatedRecord = (overrides = {}) => signEnvelope({ v: 2, kind: 'record', type: 'tc:profile', collection: 'tc:profile',
    recordId: root.did, fromId: leaf.did, personId: root.did, rev: 2, op: 'put', ts: now,
    body: { displayName: '委譲先', color: '#00aaff', updatedAt: now }, grant: profileGrant, ...overrides }, leaf);
  // The old format, which is only read.
  const legacy = ({ grant: _grant, signature: _signature, ...e }, d = delegation) => signEnvelope({ ...e, delegation: d }, leaf);
  const legacyFree = ({ grant: _grant, signature: _signature, ...e }) => signEnvelope(e, leaf);
  const nonce = (n) => Buffer.alloc(16, n).toString('base64url');
  const peer = (overrides = {}) => signEnvelope({ v: 2, kind: 'peer', type: 'tc:avatar', roomId: 'room-jp', peerId: 'peer-a',
    toPeerId: 'peer-b', fromId: leaf.did, personId: root.did, ts: now, nonce: nonce(3),
    grant: overrides.type === 'tc:test' ? testGrant : profileGrant,
    body: { vrmRef: avatarRef, vrmChecksum: sha256(avatarPlain) }, ...overrides }, leaf);
  const direct = directRecord();
  const delegated = delegatedRecord();
  const message = peer();
  const broadcast = peer({ toPeerId: null, nonce: nonce(4) });
  const boundaryPeer = (size, n) => {
    const empty = peer({ type: 'tc:test', body: { payload: '' }, nonce: nonce(n) });
    const padding = size - byteLen(canonical(empty));
    assert(padding > 0);
    const filled = peer({ type: 'tc:test', body: { payload: 'あ'.repeat(Math.floor(padding / 3)) + 'x'.repeat(padding % 3) }, nonce: nonce(n) });
    assert.equal(byteLen(canonical(filled)), size);
    return filled;
  };
  const good = (id, e, ctx, identity, raw = canonical(e)) => ({ id, input: raw, context: ctx,
    byteLength: byteLen(raw), expected: { accepted: true, identity, signingString: signingString(e), signature: e.signature, digest: digest(e) } });
  const bad = (id, e, ctx, reason, raw = canonical(e)) => ({ id, input: raw, context: ctx, byteLength: byteLen(raw), expected: { accepted: false, reason } });
  const directId = { leaf: root.did, person: root.did, delegated: false, legacyDelegation: false };
  const delegatedId = { leaf: leaf.did, person: root.did, delegated: true, legacyDelegation: false };
  const legacyId = { leaf: leaf.did, person: leaf.did, delegated: false, legacyDelegation: true };
  const recordCtx = context('record', { senderPeerId: 'arbitrary-relay' });
  const peerCtx = context('peer');
  const boundary7800 = boundaryPeer(7800, 5);
  const boundary7801 = boundaryPeer(7801, 6);
  const nested = peer({ type: 'tc:test', nonce: nonce(7), body: { record: direct }, extension: 'signed too' });
  const testRecord = (overrides = {}) => delegatedRecord({ type: 'tc:test', collection: 'tc:test', recordId: 'item', body: { value: 1 }, grant: testGrant, ...overrides });
  const legacyRecord = legacy(testRecord());
  const alteredDelegation = { ...delegation, exp: new Date(expires + DAY).toISOString() };
  const atFutureLimit = directRecord({ ts: now + SKEW });
  const tombstone = directRecord({ type: 'tc:test', collection: 'tc:test', recordId: 'item', rev: 3, op: 'delete', body: {} });
  const oldPut = directRecord({ type: 'tc:test', collection: 'tc:test', recordId: 'item', rev: 2, ts: now + 1, body: { value: 1 } });
  const higherRev = delegatedRecord({ rev: 3, ts: now - 1 });
  const laterTs = delegatedRecord({ rev: 3, ts: now + 1 });
  const alternate = delegatedRecord({ rev: 3, ts: now + 1, body: { displayName: '別の更新', updatedAt: now + 1 } });
  const bigProfileBody = { displayName: '最大サイズ', updatedAt: now, bio: '😀'.repeat(1000),
    links: Array.from({ length: 8 }, () => ({ url: 'https://example.test/' + 'a'.repeat(512 - byteLen('https://example.test/')) })) };
  validateProfile(bigProfileBody); // Every body field is legal, but the sum is too large.
  const bigProfile = directRecord({ body: bigProfileBody });
  assert(byteLen(canonical(bigProfile)) > PEER_MAX && byteLen(canonical(bigProfile)) <= RECORD_MAX);
  const { alice, alicePhone, bob, aliceNext } = auth.grants.people;
  assert.deepEqual([alice.did, alicePhone.did], [root.did, leaf.did]);
  const pg = (f, key = root, aud = leaf) => grant(key, aud, { ...life, use: 'profile', act: ['publish'], ...f });
  const viaGuest = pg({ use: 'ai', act: ['infer'], par: grant(bob, root, { ...life, rel: 'guest', use: 'ai', act: ['infer'] }) });
  const sized = (size) => {
    const g = pg({ note: '' });
    return pg({ note: 'x'.repeat(size - byteLen(canonical(g))) });
  };
  const ts0 = { ts: issued };
  const revoked = canonical(state(root, { ts: now, revoked: { devices: [{ did: leaf.did, at: now }], grants: [] } }));
  const revokedGrant = canonical(state(root, { ts: now, revoked: { devices: [], grants: [{ id: profileGrant.id, at: now }] } }));
  const prepared = canonical(state(root, { ...ts0, next: sha256(utf8(aliceNext.did)) }));
  const successor = canonical(state(aliceNext, { ts: now, pred: { root: root.did, at: now } }));
  const record = (id, g, want, ctx = recordCtx, fields = {}) => {
    const e = delegatedRecord({ grant: g, ...fields });
    return want ? bad(id, e, ctx, want) : good(id, e, ctx, delegatedId);
  };
  const avatar = (id, g, want, ctx = peerCtx, fields = {}) => {
    const e = peer({ grant: g, nonce: nonce(9), ...fields });
    return want ? bad(id, e, ctx, want) : good(id, e, ctx, delegatedId);
  };
  const jp = '部屋/1';
  const grantCases = [
    record('grant-for-named-verifier', pg({ to: [root.did] })),
    record('grant-for-other-verifier', pg({ to: [bob.did] }), 'grant'),
    record('grant-for-other-device', pg({}, root, bob), 'grant'),
    record('grant-from-other-person', pg({}, bob), 'grant'),
    record('grant-without-its-personId', pg({}), 'grant', recordCtx, { personId: leaf.did, recordId: leaf.did }),
    record('grant-other-purpose', testGrant, 'grant'),
    record('grant-profile-limited-to-room', pg({ res: 'room-jp' }), 'grant'),
    avatar('grant-room', pg({ res: 'room-jp' })),
    avatar('grant-other-room', pg({ res: 'room-us' }), 'grant'),
    avatar('grant-encoded-room', pg({ res: '%E9%83%A8%E5%B1%8B%2F1' }), null, context('peer', { roomId: jp }), { roomId: jp }),
    good('grant-chat-record', testRecord(), recordCtx, delegatedId),
    bad('grant-chat-record-other-collection', testRecord({ grant: grant(root, leaf, { ...life, res: 'tc:other' }) }), recordCtx, 'grant'),
    record('grant-start-skew-limit', pg({}), null, recordCtx, { ts: issued - 120_000 }),
    record('grant-before-start', pg({}), 'grant', recordCtx, { ts: issued - 120_001 }),
    record('grant-expired-at-ts', pg({}), 'grant', context('record', { now: expires }), { ts: expires }),
    record('grant-valid-at-ts-expired-now', pg({}), null, context('record', { now: expires + DAY }), { ts: expires - 1 }),
    avatar('grant-peer-expired-now', pg({}), 'grant', context('peer', { now: expires }), { ts: expires - 1 }),
    record('grant-revoked-device', pg({}), 'grant', context('record', { states: [revoked] })),
    record('grant-revoked-device-with-earlier-ts', pg({}), 'grant', context('record', { states: [revoked] }), ts0),
    record('grant-revoked-by-id', pg({}), 'grant', context('record', { states: [revokedGrant] }), ts0),
    record('grant-revokes-only-that-id', pg({ id: '20'.repeat(16) }), null, context('record', { states: [revokedGrant] })),
    record('grant-of-replaced-root', pg({}), 'grant', context('record', { states: [prepared, successor] }), ts0),
    avatar('grant-peer-revoked-device', pg({}), 'grant', context('peer', { states: [revoked] })),
    record('grant-guest', pg({ rel: 'guest', use: 'ai', act: ['infer'] }), 'grant'),
    record('grant-with-parent', viaGuest, 'grant'),
    record('grant-with-limit', pg({ lim: { period: 'day', max_requests: 5 } }), 'grant'),
    record('grant-over-14-days', pg({ exp: issued + 14 * DAY + 1 }), 'grant'),
    record('grant-bad-signature', { ...pg({}), exp: expires - 1 }, 'grant'),
    bad('grant-modified-after-signing', { ...delegated, grant: pg({ id: '20'.repeat(16) }) }, recordCtx, 'signature'),
    record('grant-unknown-field-2048-bytes', sized(2048), 'grant'),
    record('grant-2049-bytes', sized(2049), 'schema'),
    record('grant-as-text', canonical(pg({})), 'schema'),
    record('grant-null', null, 'schema'),
    record('grant-and-delegation', pg({}), 'schema', recordCtx, { delegation }),
    record('delegation-v1-as-grant', delegation, 'grant'),
    bad('personId-of-other-without-grant', legacyFree(delegated), recordCtx, 'person'),
  ];
  const cases = [
    good('direct-record', direct, recordCtx, directId),
    good('delegated-record', delegated, recordCtx, delegatedId),
    good('delegated-record-after-expiry', delegated, context('record', { now: expires + DAY, senderPeerId: 'relay-after-exp' }), delegatedId),
    // DelegationV1: readable, but the device speaks for itself and never for the root.
    good('legacy-delegation-record', legacyRecord, recordCtx, legacyId),
    good('legacy-delegation-record-after-expiry', legacyRecord, context('record', { now: expires + DAY }), legacyId),
    good('legacy-delegation-peer', legacy(message), peerCtx, legacyId),
    bad('legacy-delegation-profile-of-root', legacy(delegated), recordCtx, 'profile-authorisation'),
    good('legacy-delegation-profile-of-device', legacy(delegatedRecord({ recordId: leaf.did })), recordCtx, legacyId),
    ...grantCases,
    good('valid-peer', message, peerCtx, delegatedId),
    good('broadcast-peer', broadcast, peerCtx, delegatedId),
    good('legacy-bare-cid-peer', peer({ nonce: nonce(8), body: { vrmRef: avatarCid } }), peerCtx, delegatedId),
    good('peer-freshness-boundary', message, context('peer', { now: now + WINDOW }), delegatedId),
    bad('type-trailing-colon', directRecord({ type: 'a:b:' }), recordCtx, 'schema'),
    bad('type-empty-segment', directRecord({ type: 'a::b' }), recordCtx, 'schema'),
    bad('type-uppercase', directRecord({ type: 'Tc:profile' }), recordCtx, 'schema'),
    bad('type-valid-but-unregistered', directRecord({ type: 'tc-linkai:profile' }), recordCtx, 'type'),
    bad('wrong-room', message, context('peer', { roomId: 'other-room' }), 'room'),
    bad('wrong-peer', message, context('peer', { senderPeerId: 'other-peer' }), 'sender'),
    bad('wrong-to-peer', message, context('peer', { selfPeerId: 'other-recipient' }), 'recipient'),
    bad('stale-ts', message, context('peer', { now: now + WINDOW + 1 }), 'freshness'),
    bad('future-peer-ts', message, context('peer', { now: now - WINDOW - 1 }), 'freshness'),
    bad('repeated-nonce', message, context('peer', { now: now + 1, seenNonces: [{ roomId: message.roomId,
      peerId: message.peerId, fromId: message.fromId, nonce: message.nonce, ts: message.ts, acceptedAt: now }] }), 'nonce'),
    good('nonce-in-different-room', message, context('peer', { seenNonces: [{ roomId: 'other-room',
      peerId: message.peerId, fromId: message.fromId, nonce: message.nonce, ts: message.ts, acceptedAt: now }] }), delegatedId),
    bad('modified-body', { ...direct, body: { ...direct.body, displayName: '改変' } }, recordCtx, 'signature'),
    bad('wrong-signing-domain', { ...direct, signature: signText(root, signingString(direct).slice(DOMAIN.length)) }, recordCtx, 'signature'),
    bad('modified-delegation', { ...legacyRecord, delegation: alteredDelegation }, recordCtx, 'signature'),
    bad('invalid-root-signature-with-valid-leaf-signature', legacy(testRecord(), alteredDelegation), recordCtx, 'delegation'),
    bad('personId-mismatch', directRecord({ personId: leaf.did }), recordCtx, 'person'),
    bad('delegated-personId-mismatch', legacy(testRecord({ personId: leaf.did })), recordCtx, 'delegation'),
    bad('delegated-record-outside-issuance-window', legacy(testRecord({ ts: issued - SKEW - 1 })), recordCtx, 'delegation'),
    // ts itself is within the delegation's allowance; now is not.
    bad('delegated-peer-expired-now', legacy(peer({ ts: expires + SKEW })), context('peer', { now: expires + SKEW + 1 }), 'delegation'),
    good('record-future-limit', atFutureLimit, recordCtx, directId),
    bad('record-future-limit-plus-one', directRecord({ ts: now + SKEW + 1 }), recordCtx, 'future-ts'),
    bad('profile-foreign-record-id', directRecord({ recordId: leaf.did }), recordCtx, 'profile-authorisation'),
    bad('profile-total-size', bigProfile, recordCtx, 'profile-size'),
    bad('avatar-in-relayable-record', directRecord({ type: 'tc:avatar', collection: 'tc:avatar', body: { vrmRef: avatarRef } }), recordCtx, 'avatar-authorisation'),
    bad('avatar-invalid-ref', peer({ body: { vrmRef: 'bad.key' } }), peerCtx, 'ref'),
    bad('oversize-room-utf8', peer({ roomId: 'あ'.repeat(43) }), context('peer', { roomId: 'あ'.repeat(43) }), 'schema'),
    good('room-128-utf8', peer({ roomId: 'あ'.repeat(42) + 'ab' }), context('peer', { roomId: 'あ'.repeat(42) + 'ab' }), delegatedId),
    good('signed-tombstone', tombstone, recordCtx, directId),
    good('put-before-tombstone', oldPut, recordCtx, directId),
    good('higher-rev-older-ts', higherRev, recordCtx, delegatedId),
    good('same-rev-later-ts', laterTs, recordCtx, delegatedId),
    good('same-rev-ts-different-body', alternate, recordCtx, delegatedId),
    bad('duplicate-record-digest', direct, context('record', { seenDigests: [digest(direct)] }), 'duplicate-digest'),
    good('peer-7800-bytes', boundary7800, peerCtx, delegatedId),
    bad('peer-7801-bytes', boundary7801, peerCtx, 'size'),
    bad('peer-7800-plus-space', boundary7800, peerCtx, 'size', canonical(boundary7800) + ' '),
    good('relayed-record-in-body', nested, peerCtx, delegatedId),
    good('noncanonical-input-same-signature', direct, recordCtx, directId, JSON.stringify(direct, null, 2)),
    bad('duplicate-envelope-key', direct, recordCtx, 'duplicate-key', canonical(direct).replace('{', '{"v":2,')),
    bad('numeric-token-exponent', direct, recordCtx, 'number', canonical(direct).replace('"v":2', '"v":2e0')),
  ];
  assert.equal(cases.find((c) => c.id === 'peer-7800-bytes').byteLength, 7800);
  assert.equal(cases.find((c) => c.id === 'peer-7801-bytes').byteLength, 7801);
  for (const c of cases) assertExpected(c.id, c.expected, () => verifyEnvelope(utf8(c.input), c.context));
  // Independently verify the embedded record as a record, not as the outer peer.
  const nestedInput = strictParse(utf8(cases.find((c) => c.id === 'relayed-record-in-body').input));
  assert.deepEqual(verifyEnvelope(utf8(canonical(nestedInput.body.record)), recordCtx).identity, directId);
  assert(checkSignature(delegation.root, delegationPayload(delegation), delegation.sig));
  assert(!checkSignature(delegation.root, delegationPayload(alteredDelegation), delegation.sig));
  // Size failure must not be caused by an accidentally bad signature.
  assert(checkSignature(boundary7801.fromId, signingString(boundary7801), boundary7801.signature));
  const tieWinner = digest(laterTs) > digest(alternate) ? 'same-rev-later-ts' : 'same-rev-ts-different-body';
  const mergeCases = [
    { id: 'rev-before-ts', inputCaseIds: ['delegated-record', 'higher-rev-older-ts'], expectedWinner: 'higher-rev-older-ts' },
    { id: 'ts-before-digest', inputCaseIds: ['same-rev-later-ts', 'higher-rev-older-ts'], expectedWinner: 'same-rev-later-ts' },
    { id: 'digest-tiebreak', inputCaseIds: ['same-rev-later-ts', 'same-rev-ts-different-body'], expectedWinner: tieWinner },
    { id: 'tombstone-beats-old-put', inputCaseIds: ['signed-tombstone', 'put-before-tombstone'], expectedWinner: 'signed-tombstone' },
  ];
  for (const merge of mergeCases) {
    const candidates = merge.inputCaseIds.map((id) => {
      const c = cases.find((c) => c.id === id);
      const bytes = utf8(c.input);
      const verified = verifyEnvelope(bytes, c.context);
      const e = strictParse(bytes);
      return { id, e, verified };
    });
    const [a, b] = candidates;
    assert.deepEqual([a.e.collection, a.e.type, a.e.recordId], [b.e.collection, b.e.type, b.e.recordId]);
    const compare = (a, b) => a.e.rev - b.e.rev || a.e.ts - b.e.ts ||
      Buffer.compare(Buffer.from(a.verified.digest, 'hex'), Buffer.from(b.verified.digest, 'hex'));
    for (const order of [candidates, [...candidates].reverse()]) {
      assert.equal(order.reduce((winner, item) => compare(item, winner) > 0 ? item : winner).id, merge.expectedWinner, merge.id);
    }
  }
  return { spec: 'TC Signed Envelope v2', keys: { root: publicFixture(root), leaf: publicFixture(leaf), other: publicFixture(bob), nextRoot: publicFixture(aliceNext) },
    delegationV1: { input: delegation, signingString: delegationPayload(delegation), signature: delegation.sig }, cases, mergeCases };
}

function profileVectors() {
  const body = { displayName: '例', updatedAt: now };
  const good = (id, input) => ({ id, input, expected: { accepted: true } });
  const bad = (id, fields, reason) => ({ id, input: { ...body, ...fields }, expected: { accepted: false, reason } });
  const link = (url, label) => ({ url, ...(label === undefined ? {} : { label }) });
  const minUrl = 'https://example.test/';
  const cases = [
    good('minimal', body),
    good('complete', { displayName: '茶子 🧑‍🚀', bio: '一行目\n**二行目** <b>text</b>', color: '#00aaff', links: [link('https://example.test/資料', '資料'), link('http://example.test/')], imageCid: avatarCid, emoji: '👩‍💻', updatedAt: now }),
    good('64-scalars-256-bytes', { ...body, displayName: '😀'.repeat(64) }),
    good('1000-scalars-4000-bytes', { ...body, bio: '😀'.repeat(1000) }),
    good('eight-links', { ...body, links: Array.from({ length: 8 }, (_, i) => link(`${minUrl}${i}`)) }),
    good('url-512-bytes-label-32-scalars', { ...body, links: [link(minUrl + 'a'.repeat(512 - byteLen(minUrl)), '😀'.repeat(32))] }),
    good('cid-128-characters', { ...body, imageCid: 'a'.repeat(128) }),
    good('emoji-32-bytes', { ...body, emoji: '😀' + '\u0301'.repeat(14) }),
    good('flag-grapheme', { ...body, emoji: '🇯🇵' }),
    good('empty-optional-text', { ...body, bio: '', links: [link(minUrl, '')] }),
    { id: 'missing-displayName', input: { updatedAt: now }, expected: { accepted: false, reason: 'displayName' } },
    bad('blank-name', { displayName: '' }, 'displayName'),
    bad('untrimmed-name', { displayName: '　例' }, 'displayName'),
    bad('name-with-control', { displayName: 'a\u0085b' }, 'displayName'),
    bad('name-newline', { displayName: 'a\nb' }, 'displayName'),
    bad('65-scalars', { displayName: '😀'.repeat(65) }, 'displayName'),
    bad('long-bio', { bio: 'a'.repeat(1001) }, 'bio'),
    bad('uppercase-color', { color: '#FF0000' }, 'color'),
    bad('short-color', { color: '#abc' }, 'color'),
    bad('empty-links', { links: [] }, 'links'),
    bad('nine-links', { links: Array.from({ length: 9 }, () => link(minUrl)) }, 'links'),
    bad('url-513-bytes', { links: [link(minUrl + 'a'.repeat(513 - byteLen(minUrl)))] }, 'url'),
    bad('url-relative', { links: [link('/path')] }, 'url'),
    bad('url-other-scheme', { links: [link('ftp://example.test/')] }, 'url'),
    bad('url-credentials', { links: [link('https://user:pass@example.test/')] }, 'url'),
    bad('url-empty-credentials', { links: [link('https://@example.test/')] }, 'url'),
    bad('url-whitespace', { links: [link('https://example.test/a　b')] }, 'url'),
    bad('url-missing-host', { links: [link('https:///path')] }, 'url'),
    bad('label-33-scalars', { links: [link(minUrl, '😀'.repeat(33))] }, 'label'),
    bad('cid-129-characters', { imageCid: 'a'.repeat(129) }, 'imageCid'),
    bad('cid-non-ascii', { imageCid: '日本語' }, 'imageCid'),
    bad('cid-data-url', { imageCid: 'data:image/png;base64,AA==' }, 'imageCid'),
    bad('cid-key-bearing-ref', { imageCid: avatarRef }, 'imageCid'),
    bad('emoji-two-graphemes', { emoji: '😀😀' }, 'emoji'),
    bad('emoji-empty', { emoji: '' }, 'emoji'),
    bad('emoji-over-32-bytes', { emoji: '😀' + '\u0301'.repeat(15) }, 'emoji'),
    bad('optional-null', { bio: null }, 'bio'),
    bad('vrm-field', { vrmRef: avatarRef }, 'fields'),
    bad('reserved-avatarCid', { avatarCid }, 'fields'),
    bad('reserved-portrait', { portrait: 'data:image/png;base64,AA==' }, 'fields'),
    bad('reserved-avatarBase64', { avatarBase64: 'AA==' }, 'fields'),
    bad('reserved-avatarDataUrl', { avatarDataUrl: 'data:image/png;base64,AA==' }, 'fields'),
    good('unknown-field-ignored', { ...body, pronouns: 'they/them' }),
    good('unknown-link-field-ignored', { ...body, links: [{ url: minUrl, rel: 'me' }] }),
    { id: 'missing-updatedAt', input: { displayName: '例' }, expected: { accepted: false, reason: 'updatedAt' } },
    bad('fractional-updatedAt', { updatedAt: 1.5 }, 'updatedAt'),
    bad('negative-updatedAt', { updatedAt: -1 }, 'updatedAt'),
    bad('unsafe-updatedAt', { updatedAt: 9007199254740992 }, 'updatedAt'),
  ];
  for (const c of cases) assertExpected(c.id, c.expected, () => {
    validateProfile(JSON.parse(JSON.stringify(c.input)));
    return { accepted: true };
  });
  return { spec: 'tc:profile body', cases };
}

function unseal(bytes, key) {
  const magic = bytes.subarray(0, 4).equals(Buffer.from('TCAV'));
  if (!magic) { requireThat(key === undefined, 'format'); return bytes; }
  requireThat(bytes.length >= 33, 'format');
  requireThat(bytes[4] === 1, 'version');
  requireThat(key !== undefined, 'missing-key');
  const raw = decodeB64url(key, 32);
  const decipher = createDecipheriv('aes-256-gcm', raw, bytes.subarray(5, 17), { authTagLength: 16 });
  decipher.setAAD(bytes.subarray(0, 5));
  decipher.setAuthTag(bytes.subarray(-16));
  try { return Buffer.concat([decipher.update(bytes.subarray(17, -16)), decipher.final()]); }
  catch { reject('authentication'); }
}

function tcavVectors() {
  const header = Buffer.from('5443415601', 'hex');
  const cipher = createCipheriv('aes-256-gcm', avatarKey, avatarIv, { authTagLength: 16 });
  cipher.setAAD(header);
  const ciphertext = Buffer.concat([cipher.update(avatarPlain), cipher.final()]);
  const tag = cipher.getAuthTag();
  const envelope = Buffer.concat([header, avatarIv, ciphertext, tag]);
  const exactHex = '5443415601101112131415161718191a1b470f502873a4c153344b08de1b51d7afc01e0e3b2625ddde68ae35cb12d7d26f9eed1be95dad';
  assert.equal(envelope.toString('hex'), exactHex, 'mistseed avatar-seal.test.ts envelope');
  assert.equal(avatarKeyText, '__z59vPw7ern5OHe29jV0s_MycbDwL26t7SxrquopaI');
  assert.equal(avatarRef, 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy.__z59vPw7ern5OHe29jV0s_MycbDwL26t7SxrquopaI');
  assert.deepEqual(parseRef(avatarRef), { cid: avatarCid, key: avatarKeyText });
  const input = (bytes, key) => ({ envelopeHex: bytes.toString('hex'), ...(key === undefined ? {} : { key }) });
  const tampered = Buffer.from(envelope); tampered[tampered.length - 1] ^= 1;
  const unsupported = Buffer.from(envelope); unsupported[4] = 2;
  const accepted = { accepted: true, plaintextHex: avatarPlain.toString('hex') };
  const bad = (id, input, reason) => ({ id, input, expected: { accepted: false, reason } });
  const cases = [
    { id: 'fixed-tcav', input: input(envelope, avatarKeyText), expected: accepted },
    { id: 'legacy-plaintext', input: input(avatarPlain), expected: accepted },
    bad('no-key', input(envelope), 'missing-key'),
    bad('wrong-key', input(envelope, Buffer.alloc(32).toString('base64url')), 'authentication'),
    bad('tampered-tag', input(tampered, avatarKeyText), 'authentication'),
    bad('unknown-version', input(unsupported, avatarKeyText), 'version'),
    bad('unknown-version-no-key', input(unsupported), 'version'),
    bad('truncated', input(envelope.subarray(0, 17), avatarKeyText), 'format'),
    bad('truncated-no-key', input(envelope.subarray(0, 4)), 'format'),
    bad('plaintext-with-key', input(avatarPlain, avatarKeyText), 'format'),
    bad('noncanonical-key', input(envelope, 'A'.repeat(42) + 'B'), 'base64url'),
  ];
  for (const c of cases) assertExpected(c.id, c.expected, () => ({ accepted: true,
    plaintextHex: unseal(Buffer.from(c.input.envelopeHex, 'hex'), c.input.key).toString('hex') }));
  return { spec: 'TCAV v1', source: 'mistseed/src/__tests__/avatar-seal.test.ts',
    vector: { keyHex: avatarKey.toString('hex'), key: avatarKeyText, ivHex: avatarIv.toString('hex'), aadHex: header.toString('hex'),
      plaintextHex: avatarPlain.toString('hex'), vrmChecksum: sha256(avatarPlain), ciphertextHex: ciphertext.toString('hex'),
      tagHex: tag.toString('hex'), envelopeHex: exactHex, cid: avatarCid, vrmRef: avatarRef }, cases };
}

function refVectors() {
  const good = (id, input, ref) => ({ id, input, expected: { accepted: true, ref } });
  const bad = (id, input) => ({ id, input, expected: { accepted: false, reason: 'ref' } });
  const cases = [
    good('bare-cid', avatarCid, { cid: avatarCid }),
    good('sealed-ref', avatarRef, { cid: avatarCid, key: avatarKeyText }),
    good('trimmed-legacy', ` ${avatarCid} `, { cid: avatarCid }),
    good('trimmed-sealed', `\t${avatarRef}\r\n`, { cid: avatarCid, key: avatarKeyText }),
    good('bare-128', 'a'.repeat(128), { cid: 'a'.repeat(128) }),
    good('sealed-128', `${'a'.repeat(84)}.${avatarKeyText}`, { cid: 'a'.repeat(84), key: avatarKeyText }),
    good('allowed-alphabet', 'cid:Ab_12-9', { cid: 'cid:Ab_12-9' }),
    bad('null', null),
    bad('non-string', 3),
    bad('empty', ''),
    bad('whitespace-only', '  '),
    bad('internal-space', 'a b'),
    bad('short-key', `${avatarCid}.short`),
    bad('noncanonical-key', `${avatarCid}.${'A'.repeat(42)}B`),
    bad('padded-key', `${avatarCid}.${avatarKeyText}=`),
    bad('bare-129', 'x'.repeat(129)),
    bad('sealed-129', `${'a'.repeat(85)}.${avatarKeyText}`),
    bad('two-dots', `${avatarCid}.${avatarKeyText}.${avatarKeyText}`),
    bad('no-cid', `.${avatarKeyText}`),
    bad('slash-cid', 'a/b'),
    bad('non-ascii', '日本'),
  ];
  for (const c of cases) assertExpected(c.id, c.expected, () => ({ accepted: true, ref: parseRef(c.input) }));
  return { spec: 'TCAV v1 vrmRef', cases };
}

const args = process.argv.slice(2);
requireThat(args.length === 0 || (args.length === 1 && args[0] === '--check'), 'usage');
const checkOnly = args[0] === '--check';
const outputs = {
  'canonical-json.json': canonicalVectors(),
  'signed-envelope-v2.json': envelopeVectors(),
  'tc-profile.json': profileVectors(),
  'tcav-v1.json': tcavVectors(),
  'vrm-ref.json': refVectors(),
  ...auth.files,
};
if (!checkOnly) mkdirSync(OUT, { recursive: true });
let stale = false;
for (const [name, data] of Object.entries(outputs)) {
  const bytes = utf8(`${JSON.stringify(data, null, 2)}\n`);
  const path = join(OUT, name);
  let previous;
  try { previous = readFileSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const count = data.cases.length + (data.mergeCases?.length ?? 0);
  if (previous?.equals(bytes)) console.log(`${name}: up to date (${count} cases verified)`);
  else if (checkOnly) { console.error(`${name}: stale or missing`); stale = true; }
  else { writeFileSync(path, bytes); console.log(`${name}: wrote ${bytes.length} bytes (${count} cases verified)`); }
}
if (stale) process.exitCode = 1;
else console.log(`All ${Object.values(outputs).reduce((n, data) => n + data.cases.length + (data.mergeCases?.length ?? 0), 0)} cases verified (${checkOnly ? 'check' : 'generate'}).`);
