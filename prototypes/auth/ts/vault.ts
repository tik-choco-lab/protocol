// Draft interoperability prototype. Do not use in production.
import { check, fields, isHex, isObject, isTimestamp, parseStrict, utf8, type Json, type JsonObject } from './common.ts';

type Previous = { code: string; sealed: boolean };
type CodeSet = { at: number; code: string; previous: Previous[] };
type Hello = { type: 'hello'; at: number | null; code: string | null };
type Codes = { type: 'codes' } & CodeSet;

export type VaultInput = {
  parse: { message: string; padTo?: number };
  hello: { set: CodeSet | null; clean: boolean; now: number; newCode: string; message: string };
  remove: { set: CodeSet | null; now: number; newCode: string };
  codes: { root: string | null; peer: string; held: { root: string; at: number } | null; now: number; message: string };
};

const FIVE_MINUTES = 300_000;
const isCode = (value: Json): boolean => typeof value === 'string' && /^tcv1-[a-z2-7]{25}[aeimquy4]$/.test(value);
const isRoom = (value: Json): boolean => typeof value === 'string' && value.startsWith('tce-') && isHex(value.slice(4), 24);
const isSlot = (value: Json): boolean => isHex(value, 32);

/** A list whose items are valid and differ in `key`. */
function listOf(value: Json, min: number, max: number, valid: (item: Json) => boolean, key = (item: Json) => item): value is Json[] {
  return Array.isArray(value) && value.length >= min && value.length <= max && value.every(valid) &&
    new Set(value.map(key)).size === value.length;
}
/** A list of objects with exactly the fields `names`. */
function rows(value: Json, min: number, max: number, names: string, valid: (row: JsonObject) => boolean): value is JsonObject[] {
  return listOf(value, min, max, item => isObject(item) && fields(item, names) && valid(item),
    item => (item as JsonObject)[names.split(' ')[0]]);
}
const slotList = (m: JsonObject): boolean => isRoom(m.room) && listOf(m.slots, 1, 64, isSlot);

const forms = new Map<Json, { names: string; valid: (m: JsonObject) => boolean }>([
  ['hello', { names: 'at code', valid: m =>
    m.code === null ? m.at === null : isCode(m.code) && (m.at === null || isTimestamp(m.at)) }],
  ['check', { names: 'room slots', valid: slotList }],
  ['moved', { names: 'room slots', valid: slotList }],
  ['host', { names: 'rooms', valid: m => listOf(m.rooms, 1, 64, isRoom) }],
  ['codes', { names: 'at code previous', valid: m => isTimestamp(m.at) && isCode(m.code) &&
    rows(m.previous, 0, 32, 'code sealed', p => isCode(p.code) && p.code !== m.code && typeof p.sealed === 'boolean') }],
  ['heads', { names: 'room heads', valid: m => isRoom(m.room) &&
    rows(m.heads, 1, 64, 'slot head', h => isSlot(h.slot) && (h.head === null || isHex(h.head, 64))) }],
  ['hosted', { names: 'rooms', valid: m =>
    rows(m.rooms, 1, 64, 'room state', r => isRoom(r.room) && ['ready', 'rooms-full', 'storage-full'].includes(r.state as string)) }],
]);

function read(input: string): JsonObject {
  const bytes = utf8(input);
  check(bytes.length <= 16_384, 'size');
  const message = parseStrict(bytes);
  check(isObject(message) && message.t === 'mist-vault' && message.v === 1, 'schema');
  const form = forms.get(message.type);
  check(form && fields(message, 't v type ' + form.names) && form.valid(message), 'schema');
  return message;
}

export function parseVaultMessage({ message, padTo = 0 }: VaultInput['parse']) {
  return { type: read(message.padEnd(padTo)).type };
}

function replaceCode(set: CodeSet, at: number, code: string, offered: Previous[] = []): CodeSet {
  const old = [set.code, ...set.previous.map(p => p.code)].map(code => ({ code, sealed: true }));
  return { at, code, previous: [...offered, ...old].slice(0, 32) };
}

export function answerHello({ set, clean, now, newCode, message }: VaultInput['hello']): { set: CodeSet | null; reply: boolean } {
  const hello = read(message) as Hello;
  check(hello.type === 'hello', 'schema');
  const { at, code } = hello;
  check(at === null || at <= now + FIVE_MINUTES, 'future');
  if (!set) {
    if (code === null) return { set: { at: now, code: newCode, previous: [] }, reply: true };
    if (at === null && clean) return { set: { at: now, code, previous: [] }, reply: true };
    return { set: { at: Math.max(now, (at ?? -1) + 1), code: newCode, previous: [{ code, sealed: false }] }, reply: true };
  }
  const listed = code === null || code === set.code || set.previous.some(p => p.code === code);
  const offered = listed ? [] : [{ code, sealed: false }];
  if (at !== null && at > set.at) return { set: replaceCode(set, Math.max(now, at + 1), newCode, offered), reply: true };
  if (code === set.code) return { set, reply: at !== set.at };
  if (listed || set.previous.length >= 16) return { set, reply: true };
  return { set: { at: Math.max(now, set.at + 1), code: set.code, previous: [...offered, ...set.previous] }, reply: true };
}

export function removeDevice({ set, now, newCode }: VaultInput['remove']): { set: CodeSet | null } {
  return { set: set && replaceCode(set, Math.max(now, set.at + 1), newCode) };
}

export function takeCodes({ root, peer, held, now, message }: VaultInput['codes']): CodeSet {
  const codes = read(message) as Codes;
  check(codes.type === 'codes', 'schema');
  check(peer === root, 'not-root');
  check(codes.at <= now + FIVE_MINUTES, 'future');
  check(!held || held.root !== root || codes.at > held.at, 'stale');
  return { at: codes.at, code: codes.code, previous: codes.previous.map(({ code, sealed }) => ({ code, sealed })) };
}
