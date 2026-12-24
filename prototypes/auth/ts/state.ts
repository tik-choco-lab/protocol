// Draft interoperability prototype. Do not use in production.
import {
  base64url, canonical, check, didFromKey, didKey, dummyKey, fields, isDid, isHex, isObject,
  isTimestamp, ordered, parseStrict, rethrowAt, sha256, signingString, signText, utf8, verifyText,
  type Json, type JsonObject,
} from './common.ts';

export const stateDomain = 'mist-state/v1';
const skew = 300_000;

type Device = { did: string; kind: 'browser' | 'native'; added: number };
type DeviceRevocation = { did: string; at: number };
type GrantRevocation = { id: string; at: number };
type State = {
  t: 'mist-state'; v: 1; root: string; seq: number; ts: number;
  prev: string | null; next: string | null; pred: { root: string; at: number } | null;
  devices: Device[]; revoked: { devices: DeviceRevocation[]; grants: GrantRevocation[] };
  sig: string;
};
type Entry = { record: State; digest: string };
type Outcome = { outcome: 'duplicate' | 'conflict' | 'updated' | 'stale'; digest: string };

type RootState = {
  latest: Entry;
  history: Map<number, Entry>;
  evidence?: [Entry, Entry];
  seenNext: Set<string>;
  seenPred: Map<string, number>;
  revocationOverflow: boolean;
  revokedDevices: Map<string, number>;
  revokedGrants: Map<string, number>;
};

function list<T extends Json>(
  value: Json, cap: number, valid: (item: Json) => item is T, key: (item: T) => string,
): value is T[] {
  return Array.isArray(value) && value.length <= cap && value.every(valid) && ordered(value, key);
}

function readState(input: string): State {
  const bytes = utf8(input);
  check(bytes.length <= 49152, 'size');
  const record = parseStrict(bytes);
  check(isObject(record) && fields(record, 't v root seq ts prev next pred devices revoked sig'), 'schema');
  const { root, seq, ts, prev, next, pred, devices, revoked, sig } = record;
  check(record.t === 'mist-state' && record.v === 1 && isDid(root) &&
    isTimestamp(seq) && seq > 0 && isTimestamp(ts) &&
    (seq === 1 ? prev === null : isHex(prev, 64)) &&
    (next === null || isHex(next, 64)) &&
    (pred === null || (isObject(pred) && fields(pred, 'root at') &&
      isDid(pred.root) && pred.root !== root && isTimestamp(pred.at))) && base64url(sig, 64), 'schema');

  const allowedTime = (at: Json): at is number => isTimestamp(at) && at - ts <= skew;
  const otherDid = (did: Json): did is string => did !== root && isDid(did);
  check(list(devices, 64, (d): d is Device => isObject(d) && fields(d, 'did kind added') &&
    otherDid(d.did) && (d.kind === 'browser' || d.kind === 'native') && allowedTime(d.added), d => d.did),
  'schema');
  check(isObject(revoked) && fields(revoked, 'devices grants') &&
    list(revoked.devices, 256, (d): d is DeviceRevocation => isObject(d) && fields(d, 'did at') &&
      otherDid(d.did) && allowedTime(d.at), d => d.did) &&
    list(revoked.grants, 128, (g): g is GrantRevocation => isObject(g) && fields(g, 'id at') &&
      isHex(g.id, 32) && allowedTime(g.at), g => g.id) &&
    !revoked.devices.some(d => devices.some(active => active.did === d.did)), 'schema');
  return record as State;
}

function verifyState(record: State): void {
  const signature = base64url(record.sig, 64)!;
  const key = didKey(record.root)!;
  check(verifyText(key, signingString(stateDomain, record), signature), 'signature');
}

export function stateDigest(record: JsonObject): string {
  return sha256(canonical(record)).toString('hex');
}

function keepEarliest(map: Map<string, number>, id: string, at: number): void {
  map.set(id, Math.min(map.get(id) ?? Infinity, at));
}

function capRevocations(map: Map<string, number>): boolean {
  const cap = 1024;
  if (map.size <= cap) return false;
  // Keep the retained entries independent of arrival order, even after overflow.
  for (const id of [...map.keys()].sort().slice(cap)) map.delete(id);
  return true;
}

function conflicts(a: Entry, b: Entry): boolean {
  const [lo, hi] = a.record.seq <= b.record.seq ? [a, b] : [b, a];
  const old = lo.record;
  const next = hi.record;
  return old.seq === next.seq ||
    (next.seq === old.seq + 1 && next.prev !== lo.digest) ||
    (old.next !== null && old.next !== next.next) ||
    old.pred?.root !== next.pred?.root || old.pred?.at !== next.pred?.at;
}

function sorted<T>(map: Map<string, T>): [string, T][] {
  return [...map.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

export class StateStore {
  private roots = new Map<string, RootState>();
  private knownRoots: ReadonlySet<string>;

  constructor(knownRoots: Iterable<string>) {
    this.knownRoots = new Set(knownRoots);
  }

  get(root: string): RootState | undefined {
    return this.roots.get(root);
  }

  succession(root: string): { successors: string[]; retiredAt: number | null } {
    const successors: string[] = [];
    let retiredAt: number | null = null;
    const commitments = this.roots.get(root)?.seenNext;
    if (commitments?.size) {
      for (const [candidate, store] of this.roots) {
        const at = store.seenPred.get(root);
        if (at === undefined || !commitments.has(sha256(candidate).toString('hex'))) continue;
        successors.push(candidate);
        retiredAt = Math.min(retiredAt ?? Infinity, at);
      }
    }
    return { successors: successors.sort(), retiredAt };
  }

  recordAt(root: string, at: number): State | undefined {
    let selected: State | undefined;
    const history = this.roots.get(root)?.history;
    if (history) {
      for (const { record } of history.values()) {
        if (record.ts - at <= skew && (!selected || record.seq > selected.seq)) selected = record;
      }
    }
    return selected;
  }

  add(input: string, now: number): Outcome {
    const record = readState(input);
    const { root, seq, next, pred } = record;
    if (!this.knownRoots.has(root)) {
      const predecessor = pred && this.roots.get(pred.root);
      check(predecessor, 'unknown-root');
      check(predecessor.seenNext.has(sha256(root).toString('hex')), 'succession');
    }
    verifyState(record);
    check(record.ts - now <= skew, 'future-ts');

    const digest = stateDigest(record);
    const entry = { record, digest };
    let store = this.roots.get(root);
    if (!store) {
      check(this.roots.size < 1024, 'size');
      store = {
        latest: entry, history: new Map(), seenNext: new Set(), seenPred: new Map(),
        revocationOverflow: false,
        revokedDevices: new Map(), revokedGrants: new Map(),
      };
      this.roots.set(root, store);
    }
    if (store.history.get(seq)?.digest === digest || store.evidence?.some(proof => proof.digest === digest)) {
      return { outcome: 'duplicate', digest };
    }

    for (const d of record.revoked.devices) keepEarliest(store.revokedDevices, d.did, d.at);
    for (const g of record.revoked.grants) keepEarliest(store.revokedGrants, g.id, g.at);
    const deviceOverflow = capRevocations(store.revokedDevices);
    const grantOverflow = capRevocations(store.revokedGrants);
    store.revocationOverflow ||= deviceOverflow || grantOverflow;
    if (next !== null) store.seenNext.add(next);
    if (pred) keepEarliest(store.seenPred, pred.root, pred.at);

    const conflict = [...store.history.values()].find(previous => conflicts(previous, entry));
    if (conflict) {
      store.evidence ??= [conflict, entry];
      return { outcome: 'conflict', digest };
    }

    const updated = store.history.size === 0 || seq > store.latest.record.seq;
    store.history.set(seq, entry);
    if (updated) store.latest = entry;
    const previousRecordLimit = 16;
    if (store.history.size > previousRecordLimit + 1) {
      store.history.delete(Math.min(...store.history.keys()));
    }
    return { outcome: updated ? 'updated' : 'stale', digest };
  }

  snapshot() {
    return Object.fromEntries(sorted(this.roots).map(([root, store]) => [root, {
      latestSeq: store.latest.record.seq,
      latestDigest: store.latest.digest,
      conflict: store.evidence !== undefined,
      ...this.succession(root),
      revokedDevices: sorted(store.revokedDevices).map(([did, at]) => ({ did, at })),
      revokedGrants: sorted(store.revokedGrants).map(([id, at]) => ({ id, at })),
    }]));
  }
}

export type MergeInput = { knownRoots: string[]; now: number; records: string[] };

export function mergeStates(input: MergeInput) {
  const store = new StateStore(input.knownRoots);
  const outcomes = input.records.map((record, index) => {
    try {
      return store.add(record, input.now);
    } catch (error) {
      rethrowAt(error, index);
    }
  });
  return { outcomes, stores: store.snapshot() };
}

export function mistsignRevocation(input: { record: string; dummySeedByte: number }) {
  const record = readState(input.record);
  verifyState(record);
  check(record.revoked.devices.length > 0, 'empty');
  const key = dummyKey(input.dummySeedByte);
  if (didFromKey(key) !== record.root) throw new Error('Fixture seed does not match state root');
  const rfc3339 = (at: number): string => {
    check(at < 253_402_300_800_000, 'schema'); // RFC 3339 has four-digit years.
    return new Date(at).toISOString();
  };
  const body = {
    type: 'tc-sign:revocation',
    v: 1,
    fromId: record.root,
    issuedAt: rfc3339(record.ts),
    revoked: record.revoked.devices.map(({ did, at }) => ({ leaf: did, revokedAt: rfc3339(at) })),
  };
  // The fixed v1 fields and their string values serialize identically under wireSign.
  const signingString = canonical(body);
  return { signingString, document: { ...body, signature: signText(key, signingString) } };
}
