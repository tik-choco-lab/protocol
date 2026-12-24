// Draft interoperability prototype. Do not use in production.
import {
  base64url, canonical, check, didKey, isDid, isObject, isTimestamp, parseStrict, Rejection, sha256,
  utf8, verifyText, type Json, type JsonObject,
} from './common.ts';
import { verifyGrant } from './grant.ts';
import { StateStore } from './state.ts';

const minute = 60_000;
const day = 1440 * minute;
type Nonce = { roomId: string; peerId: string; fromId: string; nonce: string; ts: number; acceptedAt: number };
export type EnvelopeContext = {
  channel: 'record' | 'peer'; roomId: string; senderPeerId: string; selfPeerId: string; now: number;
  seenNonces: Nonce[]; seenDigests: string[]; verifier: string; states: string[];
};
type Delegation = { v: 1; root: string; leaf: string; iat: string; exp: string; sig: string };
type Envelope = JsonObject & {
  kind: 'record' | 'peer'; type: string; fromId: string; personId: string; ts: number; body: JsonObject; signature: string;
  collection: string; recordId: string; rev: number; op: string;
  roomId: string; peerId: string; toPeerId: string | null; nonce: string;
};

const omit = (value: JsonObject, name: string): JsonObject =>
  Object.fromEntries(Object.entries(value).filter(([key]) => key !== name));
const isId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && utf8(value).length <= 128;
export const envelopeSigningString = (envelope: JsonObject): string =>
  'tc-signed-envelope/v2\n' + canonical(omit(envelope, 'signature'));
export const delegationSigningString = (delegation: JsonObject): string => {
  const { exp, iat, leaf, root, v } = delegation;
  return canonical({ exp, iat, leaf, root, v });
};

function readEnvelope(bytes: Buffer, channel: EnvelopeContext['channel']): Envelope {
  check(bytes.length <= (channel === 'peer' ? 7_800 : 57_344), 'size');
  const e = parseStrict(bytes);
  check(isObject(e) && e.v === 2 && e.kind === channel && isId(e.type) &&
    /^[a-z0-9][a-z0-9.-]*(:[a-z0-9][a-z0-9.-]*)+$/.test(e.type) &&
    isDid(e.fromId) && isDid(e.personId) && isTimestamp(e.ts) && isObject(e.body) && base64url(e.signature, 64), 'schema');
  const has = (key: string) => Object.hasOwn(e, key);
  check(!(has('grant') && has('delegation')), 'schema');
  for (const [key, max] of [['grant', 2_048], ['delegation', 1_024]] as const) {
    check(!has(key) || (isObject(e[key]) && utf8(canonical(e[key])).length <= max), 'schema');
  }
  const recordOnly = ['collection', 'recordId', 'rev', 'op'];
  const peerOnly = ['roomId', 'peerId', 'toPeerId', 'nonce'];
  if (channel === 'record') {
    check(!peerOnly.some(has) && isId(e.collection) && isId(e.recordId) && isTimestamp(e.rev) && e.rev > 0 &&
      (e.op === 'put' || e.op === 'delete'), 'schema');
  } else {
    check(!recordOnly.some(has) && isId(e.roomId) && isId(e.peerId) &&
      (e.toPeerId === null || isId(e.toPeerId)) && base64url(e.nonce, 16), 'schema');
  }
  return e as Envelope;
}

function validDelegation(d: Delegation, e: Envelope, at: number): boolean {
  if (d.v !== 1 || d.root !== e.personId || d.leaf !== e.fromId || d.root === d.leaf ||
      typeof d.iat !== 'string' || typeof d.exp !== 'string') return false;
  const [iat, exp] = [Date.parse(d.iat), Date.parse(d.exp)];
  const signature = base64url(d.sig, 64);
  return iat < exp && exp - iat <= 400 * day && iat - 5 * minute <= at && at <= exp + 5 * minute &&
    signature !== undefined && verifyText(didKey(d.root)!, delegationSigningString(d), signature);
}

function resourceSegment(text: string): string {
  return [...utf8(text)].map(byte => {
    const char = String.fromCharCode(byte);
    return /[A-Za-z0-9._~:-]/.test(char) ? char : '%' + byte.toString(16).toUpperCase().padStart(2, '0');
  }).join('');
}

/** The operation that the type stands for; undefined when its specification names none. */
function request(e: Envelope): { use: string; act: string; res: string } | undefined {
  switch (e.type) {
    case 'tc:profile': return { use: 'profile', act: 'publish', res: '*' };
    case 'tc:avatar': return e.kind === 'peer' ? { use: 'profile', act: 'publish', res: resourceSegment(e.roomId) } : undefined;
    case 'tc:test': return { use: 'chat', act: 'post', res: resourceSegment(e.kind === 'peer' ? e.roomId : e.collection) };
  }
}

function checkGrant(grant: JsonObject, e: Envelope, at: number, verifier: string, store: StateStore): void {
  const operation = request(e);
  check(operation && grant.rel === 'device' && grant.par === null && grant.iss === e.personId &&
    grant.aud === e.fromId && !Object.hasOwn(grant, 'lim'), 'grant');
  try {
    verifyGrant(canonical(grant), { ...operation, at, timeProven: false, holder: e.fromId, verifier, trustedRoots: [] }, store);
  } catch (error) {
    if (error instanceof Rejection) throw new Rejection('grant');
    throw error;
  }
}

// The body rules of tc:profile have their own fixtures (tc-profile.json) and are left out here.
function authorise(e: Envelope, person: string, size: number): void {
  if (e.type === 'tc:profile') {
    check(e.kind === 'record' && e.collection === 'tc:profile' && e.recordId === person && e.op === 'put', 'profile-authorisation');
    check(size <= 7_800, 'profile-size');
  } else if (e.type === 'tc:avatar') {
    check(e.kind === 'peer', 'avatar-authorisation');
    const ref = typeof e.body.vrmRef === 'string' ? e.body.vrmRef.trim() : '';
    const [cid, key] = ref.split('.');
    check(ref.length <= 128 && /^[A-Za-z0-9:_-]+$/.test(cid) && ref.split('.').length <= 2 &&
      (key === undefined || base64url(key, 32)), 'ref');
  } else {
    check(e.type === 'tc:test', 'type');
  }
}

export function verifyEnvelope(input: string, context: EnvelopeContext, knownRoots: Iterable<string>) {
  const { now } = context;
  const bytes = utf8(input);
  const e = readEnvelope(bytes, context.channel);
  if (e.kind === 'record') {
    check(e.ts - now <= 5 * minute, 'future-ts');
  } else {
    check(e.roomId === context.roomId, 'room');
    check(e.peerId === context.senderPeerId, 'sender');
    check(e.toPeerId === null || e.toPeerId === context.selfPeerId, 'recipient');
    check(Math.abs(now - e.ts) <= 2 * minute, 'freshness');
  }
  const signed = envelopeSigningString(e);
  check(verifyText(didKey(e.fromId)!, signed, base64url(e.signature, 64)!), 'signature');

  const at = e.kind === 'record' ? e.ts : now;
  const delegated = isObject(e.grant);
  const legacyDelegation = isObject(e.delegation);
  if (isObject(e.grant)) {
    const store = new StateStore(knownRoots);
    for (const state of context.states) store.add(state, now);
    checkGrant(e.grant, e, at, context.verifier, store);
  } else if (isObject(e.delegation)) {
    check(validDelegation(e.delegation as Delegation, e, at), 'delegation');
  } else {
    check(e.personId === e.fromId, 'person');
  }
  const person = delegated ? e.personId : e.fromId;

  const digest = sha256(canonical(e)).toString('hex');
  if (e.kind === 'peer') {
    check(!context.seenNonces.some(seen => seen.roomId === e.roomId && seen.peerId === e.peerId && seen.fromId === e.fromId &&
      seen.nonce === e.nonce && now <= Math.max(seen.acceptedAt, seen.ts) + 2 * minute), 'nonce');
  } else {
    check(!context.seenDigests.includes(digest), 'duplicate-digest');
  }
  authorise(e, person, bytes.length);
  return { identity: { leaf: e.fromId, person, delegated, legacyDelegation }, signingString: signed, signature: e.signature, digest };
}

/** Positive when `a` wins. Both must have been verified. */
export function compareRecords(a: string, b: string): number {
  const [x, y] = [a, b].map(input => parseStrict(utf8(input)) as Envelope);
  const digest = (e: Json) => sha256(canonical(e)).toString('hex');
  return x.rev - y.rev || x.ts - y.ts || (digest(x) > digest(y) ? 1 : -1);
}
