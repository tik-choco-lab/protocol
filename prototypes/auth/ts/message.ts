// Draft interoperability prototype. Do not use in production.
import { check, fields, isDid, isHex, isObject, isTimestamp, parseStrict, utf8, type Json } from './common.ts';
import { StateStore } from './state.ts';

type Have = { root: string; seq: number; digest: string; conflict: string[] };
type AuthMessage =
  | { type: 'have'; states: Have[] } | { type: 'want'; roots: string[] }
  | { type: 'state'; records: string[] } | { type: 'grant'; grants: string[] };

const isText = (item: Json): boolean => typeof item === 'string';
const isHave = (item: Json): boolean => isObject(item) && fields(item, 'root seq digest conflict') && isDid(item.root) &&
  isTimestamp(item.seq) && isHex(item.digest, 64) && Array.isArray(item.conflict) && item.conflict.length <= 2 &&
  item.conflict.every(digest => isHex(digest, 64));
const forms = new Map<Json, { field: string; max: number; valid: (item: Json) => boolean }>([
  ['have', { field: 'states', max: 64, valid: isHave }],
  ['want', { field: 'roots', max: 64, valid: isDid }],
  ['state', { field: 'records', max: 8, valid: isText }],
  ['grant', { field: 'grants', max: 8, valid: isText }],
]);

function readMessage(input: string): { message: AuthMessage; count: number } {
  const bytes = utf8(input);
  check(bytes.length <= 524_288, 'size');
  const message = parseStrict(bytes);
  check(isObject(message) && message.t === 'mist-auth' && message.v === 1, 'schema');
  const form = forms.get(message.type);
  check(form && fields(message, 't v type ' + form.field), 'schema');
  const list = message[form.field];
  check(Array.isArray(list) && list.length <= form.max && list.every(form.valid), 'schema');
  return { message: message as AuthMessage, count: list.length };
}

export function parseMessage({ message, padTo = 0 }: { message: string; padTo?: number }) {
  const read = readMessage(message.padEnd(padTo));
  return { type: read.message.type, count: read.count };
}

/** Digests of the records to send about a root, ascending. */
function recordsToShare(store: StateStore, root: string): string[] {
  const { latest, evidence = [], history } = store.get(root)!;
  const selected = new Set([latest, ...evidence]);
  const covered = new Set<string>();
  const revocations = ({ record: { revoked } }: typeof latest) => [...revoked.devices.map(d => d.did), ...revoked.grants.map(g => g.id)];
  for (const entry of selected) for (const id of revocations(entry)) covered.add(id);
  for (const entry of [...history.values()].sort((a, b) => b.record.seq - a.record.seq)) {
    if (revocations(entry).every(id => covered.has(id))) continue;
    selected.add(entry);
    for (const id of revocations(entry)) covered.add(id);
  }
  return [...new Set([...selected].map(entry => entry.digest))].sort();
}

export type TakeoverInput = { knownRoots: string[]; now: number; records: string[]; peer: string };

/** What a peer gets about the root it took over: `pred` in its own record, and committed to by that root. */
export function takeover({ knownRoots, now, records, peer }: TakeoverInput) {
  const store = new StateStore(knownRoots);
  for (const record of records) store.add(record, now);
  const root = store.get(peer)?.latest.record.pred?.root;
  const known = root !== undefined && store.succession(root).successors.includes(peer);
  return { sends: known ? { [root]: recordsToShare(store, root) } : {} };
}

const reopenStates: readonly Json[] = ['pending', 'denied', 'unavailable'];

export function parseReopen({ message, padTo = 0 }: { message: string; padTo?: number }) {
  const bytes = utf8(message.padEnd(padTo));
  check(bytes.length <= 1024, 'size');
  const m = parseStrict(bytes);
  check(isObject(m) && m.t === 'mist-reopen' && m.v === 1 && m.use === 'tunnel', 'schema');
  if (m.type === 'request') {
    check(fields(m, 't v type use'), 'schema');
    return { type: m.type };
  }
  check(m.type === 'result' && fields(m, 't v type use state') && reopenStates.includes(m.state), 'schema');
  return { type: m.type, state: m.state };
}

export type ExchangeInput = { knownRoots: string[]; sharedRoots: string[]; now: number; records: string[]; message: string | null };

export function exchange({ knownRoots, sharedRoots, now, records, message: input }: ExchangeInput) {
  const store = new StateStore(knownRoots);
  for (const record of records) store.add(record, now);
  if (input === null) {
    const have = sharedRoots.flatMap((root): Have[] => {
      const held = store.get(root);
      return held ? [{ root, seq: held.latest.record.seq, digest: held.latest.digest, conflict: (held.evidence ?? []).map(e => e.digest).sort() }] : [];
    });
    return { have, want: sharedRoots.filter(root => !store.get(root)) };
  }

  const { message } = readMessage(input);
  const want: string[] = [];
  const sends: Record<string, string[]> = {};
  if (message.type === 'want') {
    for (const root of message.roots) if (sharedRoots.includes(root) && store.get(root)) sends[root] = recordsToShare(store, root);
  } else if (message.type === 'have') {
    for (const { root, seq, digest, conflict } of message.states) {
      if (!sharedRoots.includes(root)) continue;
      const held = store.get(root);
      if (!held) {
        want.push(root);
        continue;
      }
      const { latest, evidence, history } = held;
      const has = (wanted: string) => [...history.values(), ...evidence ?? []].some(entry => entry.digest === wanted);
      if ((seq >= latest.record.seq && !has(digest)) || (!evidence && !conflict.every(has))) want.push(root);
      if (latest.record.seq > seq || (evidence && conflict.length === 0) ||
          (latest.record.seq === seq && latest.digest !== digest && !conflict.includes(latest.digest))) {
        sends[root] = recordsToShare(store, root);
      }
    }
  }
  return { want: want.sort(), sends };
}
