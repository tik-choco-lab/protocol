// Draft interoperability prototype. Do not use in production.
import {
  base64url, check, decodeUtf8, didKey, fields, isDid, isHex, isObject, isTimestamp, ordered,
  parseStrict, signingString, utf8, verifyText, type Json, type JsonObject,
} from './common.ts';
import { type StateStore } from './state.ts';

export const grantDomain = 'mist-grant/v1';
const day = 86_400_000;
const purposes = {
  chat: { actions: ['post'], guest: false, lifetime: 14 * day },
  profile: { actions: ['publish'], guest: false, lifetime: 14 * day },
  ai: { actions: ['infer'], guest: true, lifetime: 14 * day },
  escrow: { actions: ['read', 'write'], guest: true, lifetime: 14 * day },
  sync: { actions: ['exchange'], guest: false, lifetime: 14 * day },
  tunnel: { actions: ['connect', 'stdio'], guest: true, lifetime: day },
  'file-sign': { actions: ['sign'], guest: false, lifetime: 14 * day },
  agreement: { actions: ['accept'], guest: false, lifetime: day },
};
type Purpose = keyof typeof purposes;

const limits = ['max_requests', 'max_output_chars', 'max_stored_bytes'] as const;
type Limit = { period: 'day' | 'month' | 'total' } & Partial<Record<typeof limits[number], number>>;
type Grant = {
  t: 'mist-grant'; v: 1; id: string; iss: string; aud: string; rel: 'device' | 'guest';
  use: Purpose; act: string[]; res: string; nbf: number; exp: number; par: JsonObject | null;
  to?: string[]; lim?: Limit; sig: string;
};

export type GrantContext = {
  at: number; timeProven: boolean; holder: string; verifier: string;
  use: string; act: string; res: string; trustedRoots: string[];
};

function isPurpose(value: string): value is Purpose {
  return Object.hasOwn(purposes, value);
}

const resourceChar = /^[A-Za-z0-9._~:-]$/;

function resourceShape(value: string): boolean {
  if (value === '*') return true;
  if (value.length > 512) return false;
  const segments = value.split('/');
  return segments.length <= 8 && segments.every((segment, index) => {
    if (segment === '*') return index === segments.length - 1;
    if (!/^(?:[A-Za-z0-9._~:-]|%[0-9A-F]{2})+$/.test(segment)) return false;
    const bytes: number[] = [];
    for (const token of segment.matchAll(/%[0-9A-F]{2}|./g)) {
      if (token[0][0] === '%') {
        const byte = Number.parseInt(token[0].slice(1), 16);
        if (resourceChar.test(String.fromCharCode(byte))) return false;
        bytes.push(byte);
      } else {
        bytes.push(token[0].charCodeAt(0));
      }
    }
    return decodeUtf8(Buffer.from(bytes)) !== undefined;
  });
}

function contains(parent: string, child: string): boolean {
  return parent === '*' || parent === child ||
    (parent.endsWith('/*') && child.startsWith(parent.slice(0, -1)));
}

function stringSet(value: Json, valid: (item: unknown) => item is string): value is string[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= 8 &&
    value.every(valid) && ordered(value, item => item);
}

function limitShape(value: Json): value is Limit {
  return isObject(value) && fields(value, 'period', limits.join(' ')) &&
    (value.period === 'day' || value.period === 'month' || value.period === 'total') &&
    Object.keys(value).length > 1 &&
    limits.every(key => !Object.hasOwn(value, key) || isTimestamp(value[key]));
}

function readChain(input: string): Grant[] {
  const bytes = utf8(input);
  check(bytes.length <= 8192, 'size');
  let node: Json = parseStrict(bytes);
  const links: Grant[] = [];
  do {
    check(links.length < 3, 'depth');
    check(isObject(node) && fields(node, 't v id iss aud rel use act res nbf exp par sig', 'to lim'), 'schema');
    const { id, iss, aud, rel, use, act, res, nbf, exp, par, sig, to, lim } = node;
    check(node.t === 'mist-grant' && node.v === 1 && isHex(id, 32) &&
      isDid(iss) && isDid(aud) && iss !== aud && (rel === 'device' || rel === 'guest') &&
      typeof use === 'string' && stringSet(act, (item): item is string => typeof item === 'string') &&
      typeof res === 'string' && resourceShape(res) &&
      isTimestamp(nbf) && isTimestamp(exp) && nbf < exp &&
      (par === null || isObject(par)) && base64url(sig, 64) &&
      (to === undefined || stringSet(to, isDid)) && (lim === undefined || limitShape(lim)), 'schema');
    check(isPurpose(use), 'unknown-purpose');
    const policy = purposes[use];
    check(act.every(item => policy.actions.includes(item)), 'unknown-action');
    check(rel === 'guest' ? policy.guest : par?.rel !== 'device', 'rel');
    check(exp - nbf <= policy.lifetime, 'lifetime');
    links.push(node as Grant);
    node = par;
  } while (node !== null);
  return links;
}

function attenuates(child: Grant, parent: Grant): boolean {
  const { lim, to } = child;
  if (child.iss !== parent.aud || child.use !== parent.use ||
      !child.act.every(action => parent.act.includes(action)) || !contains(parent.res, child.res) ||
      child.nbf < parent.nbf || child.exp > parent.exp) return false;
  if (parent.to && !to?.every(did => parent.to!.includes(did))) return false;
  if (parent.lim) {
    if (!lim || lim.period !== parent.lim.period) return false;
    for (const key of limits) {
      const max = parent.lim[key];
      if (max !== undefined && (lim[key] ?? Infinity) > max) return false;
    }
  }
  return true;
}

function revoked(link: Grant, issuers: Grant[], context: GrantContext, store: StateStore): boolean {
  let first = Infinity;
  for (const { iss } of issuers) {
    const state = store.get(iss);
    if (!state) continue;
    if (state.revocationOverflow) return true;
    first = Math.min(first, state.revokedDevices.get(link.aud) ?? Infinity,
      state.revokedGrants.get(link.id) ?? Infinity, store.succession(iss).retiredAt ?? Infinity);
  }
  return Number.isFinite(first) &&
    !(context.timeProven && (link.use === 'file-sign' || link.use === 'agreement') && context.at < first);
}

export function verifyGrant(input: string, context: GrantContext, store: StateStore) {
  const chain = readChain(input);
  const { at, holder, use, act, res, verifier } = context;
  for (const [i, link] of chain.entries()) {
    const parent = chain[i + 1];
    check(link.nbf - 120_000 <= at && at < link.exp, 'time');
    check(link.aud === (i === 0 ? holder : chain[i - 1].iss), 'audience');
    check(link.use === use, 'purpose');
    check(link.act.includes(act), 'action');
    check(contains(link.res, res), 'resource');
    check(!link.to || link.to.includes(verifier), 'verifier');
    check(!revoked(link, chain.slice(i), context, store), 'revoked');
    check(!parent || attenuates(link, parent), 'attenuation');
    check(verifyText(didKey(link.iss)!, signingString(grantDomain, link), base64url(link.sig, 64)!),
      'signature');
  }

  const rootFirst = chain.reverse();
  const authority = rootFirst[0].iss;
  let person = authority;
  for (const link of rootFirst) {
    if (link.rel === 'guest') person = link.aud;
  }
  check(!rootFirst.some(link => link.rel === 'guest') || context.trustedRoots.includes(authority),
    'untrusted-root');

  const needsFresh = use === 'tunnel' || use === 'agreement';
  if (needsFresh || use === 'file-sign') {
    const required = new Set([authority, ...rootFirst.filter(link => link.rel === 'device').map(link => link.iss)]);
    for (const issuer of required) {
      const record = needsFresh ? store.recordAt(issuer, at) : undefined;
      if (needsFresh) check(record, 'state-unavailable');
      check(!store.get(issuer)?.evidence, 'state-conflict');
      if (record) {
        const { ts, devices } = record;
        check(ts >= at - day, 'state-stale');
        for (const link of rootFirst) {
          if (link.iss === issuer && link.rel === 'device') {
            check(devices.some(d => d.did === link.aud), 'device-unlisted');
          }
        }
      }
    }
  }
  return { identity: { holder, person, authority } };
}
