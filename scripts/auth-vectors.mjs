// Fixtures for the auth specs (docs/plans/auth/*.md): session (final), grant, state
// records, pairing, capability messages and vault codes (drafts). Imported by gen-test-vectors.mjs, which passes the shared
// canonical-JSON / Ed25519 helpers. Test keys only; the Noise code below exists
// to pin bytes with fixed ephemeral keys and must never be used in a product.

import assert from 'node:assert/strict';
import {
  createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman,
} from 'node:crypto';

export function authVectors(h) {
  const { canonical, strictParse, fixtureKey, publicFixture, keyFromDid, fromBase58, decodeB64url, signText,
    checkSignature, requireThat, reject, actualResult, object, own, uint, utf8, sha256, base58 } = h;

  const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR, SKEW = 5 * MIN;
  const T0 = Date.parse('2027-01-10T00:00:00.000Z');
  const [alice, alicePhone, bob, bobLaptop, carol, aliceNext, stranger] = [1, 2, 3, 4, 5, 6, 7].map(fixtureKey);
  const people = { alice, alicePhone, bob, bobLaptop, carol, aliceNext, stranger };
  const keys = Object.fromEntries(Object.entries(people).map(([name, key]) => [name, publicFixture(key)]));

  const exactKeys = (v, required, optional = []) => object(v) && required.every((k) => own(v, k)) &&
    Object.keys(v).every((k) => required.includes(k) || optional.includes(k));
  const hex = (s, length) => typeof s === 'string' && s.length === length && /^[0-9a-f]+$/.test(s);
  const ascending = (list) => list.every((v, i) => i === 0 || list[i - 1] < v);
  const canonicalB64 = (s, length) => { try { decodeB64url(s, length); return true; } catch { return false; } };
  const without = (v, key) => Object.fromEntries(Object.entries(v).filter(([k]) => k !== key));
  const digestOf = (v) => sha256(utf8(canonical(v)));

  // Small-order points (sign bit cleared) and every y >= p are refused.
  const P = 2n ** 255n - 19n;
  const ORDER8 = 0x7a03ac9277fdc74ec6cc392cfa53202a0f67100d760b3cba4fd83d3d706a17c7n;
  const WEAK_Y = new Set([0n, 1n, P - 1n, ORDER8, P - ORDER8]);
  function validDid(did) {
    try { keyFromDid(did); } catch { return false; }
    const raw = Buffer.from(fromBase58(did.slice(9)).subarray(2)).reverse();
    const y = BigInt(`0x${raw.toString('hex')}`) & (2n ** 255n - 1n);
    return y < P && !WEAK_Y.has(y);
  }
  const didOf = (raw) => 'did:key:z' + base58(Buffer.concat([Buffer.from([0xed, 1]), raw]));
  const weakDid = didOf(Buffer.from([1, ...Array(31).fill(0)]));
  assert(!validDid(weakDid) && Object.values(people).every((p) => validDid(p.did)));

  const NOTE = 'TEST FIXTURE. Every key is a public dummy (one byte repeated 32 times) that belongs to nobody. ' +
    'Signatures, hashes and ciphertexts are derived from those dummies; none is a credential.';

  function check(cases, run) {
    assert.equal(new Set(cases.map((c) => c.id)).size, cases.length, 'unique ids');
    for (const c of cases) assert.deepEqual(JSON.parse(JSON.stringify(actualResult(() => run(c)))), c.expected, c.id);
    return cases;
  }

  // ------------------------------------------------------------------ state
  const STATE_DOMAIN = 'mist-state/v1\n';
  const stateSigning = (r) => STATE_DOMAIN + canonical(without(r, 'sig'));
  const nextHash = (did) => sha256(utf8(did));
  function state(key, fields = {}) {
    const r = { t: 'mist-state', v: 1, root: key.did, seq: 1, ts: T0, prev: null, next: null, pred: null, devices: [],
      revoked: { devices: [], grants: [] }, ...fields };
    return { ...r, sig: signText(key, stateSigning(r)) };
  }

  function parseState(raw) {
    requireThat(raw.length <= 48 * 1024, 'size');
    const r = strictParse(raw);
    const listed = (list, max, id, keys, test) => Array.isArray(list) && list.length <= max &&
      list.every((e) => exactKeys(e, keys) && test(e)) && ascending(list.map((e) => e[id]));
    const time = (at) => uint(at) && at <= r.ts + SKEW;
    requireThat(exactKeys(r, ['t', 'v', 'root', 'seq', 'ts', 'prev', 'next', 'pred', 'devices', 'revoked', 'sig']) &&
      r.t === 'mist-state' && r.v === 1 && validDid(r.root) && uint(r.seq) && r.seq > 0 && uint(r.ts) &&
      (r.seq === 1 ? r.prev === null : hex(r.prev, 64)) && (r.next === null || hex(r.next, 64)) &&
      (r.pred === null || (exactKeys(r.pred, ['root', 'at']) && validDid(r.pred.root) && r.pred.root !== r.root && time(r.pred.at))) &&
      listed(r.devices, 64, 'did', ['did', 'kind', 'added'], (e) => validDid(e.did) && e.did !== r.root &&
        ['browser', 'native'].includes(e.kind) && time(e.added)) &&
      exactKeys(r.revoked, ['devices', 'grants']) &&
      listed(r.revoked.devices, 256, 'did', ['did', 'at'], (e) => validDid(e.did) && e.did !== r.root && time(e.at)) &&
      listed(r.revoked.grants, 128, 'id', ['id', 'at'], (e) => hex(e.id, 32) && time(e.at)) &&
      !r.devices.some((d) => r.revoked.devices.some((x) => x.did === d.did)) && canonicalB64(r.sig, 64), 'schema');
    return r;
  }

  const newStore = (knownRoots) => ({ known: new Set(knownRoots), roots: new Map() });
  const emptyRoot = () => ({ records: new Map(), conflicts: new Set(), conflict: false, evidence: [], latest: null,
    devices: new Map(), grants: new Map(), commitments: new Set(), preds: new Map() });
  /** Derived from everything seen, so it cannot depend on arrival order. */
  function succession(store, root) {
    const found = [...store.roots].filter(([did, s]) => s.preds.has(root) && store.roots.get(root)?.commitments.has(nextHash(did)));
    return { successors: found.map(([did]) => did).sort(), retiredAt: found.length ? Math.min(...found.map(([, s]) => s.preds.get(root))) : null };
  }

  function merge(store, raw, now) {
    const r = parseState(raw);
    const before = r.pred && store.roots.get(r.pred.root);
    requireThat(store.known.has(r.root) || before?.commitments.has(nextHash(r.root)), before ? 'succession' : 'unknown-root');
    requireThat(checkSignature(r.root, stateSigning(r), r.sig), 'signature');
    requireThat(r.ts <= now + SKEW, 'future-ts');
    store.known.add(r.root);
    const s = store.roots.get(r.root) ?? emptyRoot();
    store.roots.set(r.root, s);
    const digest = digestOf(r);
    if (s.conflicts.has(digest) || s.records.get(r.seq)?.digest === digest) return { outcome: 'duplicate', digest };
    const union = (map, key, at) => map.set(key, Math.min(at, map.get(key) ?? Infinity));
    for (const e of r.revoked.devices) union(s.devices, e.did, e.at);
    for (const e of r.revoked.grants) union(s.grants, e.id, e.at);
    if (r.next !== null) s.commitments.add(r.next);
    if (r.pred) union(s.preds, r.pred.root, r.pred.at);
    const kept = [...s.records.values()];
    const clash = kept.find((o) => {
      const [low, high] = o.seq < r.seq ? [o, r] : [r, o];
      return o.seq === r.seq || (o.seq === r.seq - 1 && o.digest !== r.prev) || (o.seq === r.seq + 1 && o.prev !== digest) ||
        (low.next !== null && high.next !== low.next) || canonical(o.pred) !== canonical(r.pred);
    });
    if (clash) {
      if (!s.conflict) s.evidence = [clash, { ...r, digest }];
      s.conflict = true;
      s.conflicts.add(digest);
      return { outcome: 'conflict', digest };
    }
    s.records.set(r.seq, { ...r, digest });
    if (s.latest && s.latest.seq > r.seq) return { outcome: 'stale', digest };
    s.latest = { ...r, digest };
    return { outcome: 'updated', digest };
  }

  const dump = (store) => Object.fromEntries([...store.roots].sort(([a], [b]) => (a < b ? -1 : 1)).map(([root, s]) => [root, {
    latestSeq: s.latest.seq, latestDigest: s.latest.digest, conflict: s.conflict, ...succession(store, root),
    revokedDevices: [...s.devices].sort(([a], [b]) => (a < b ? -1 : 1)).map(([did, at]) => ({ did, at })),
    revokedGrants: [...s.grants].sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, at]) => ({ id, at })) }]));

  function runMerge({ knownRoots, now, records }) {
    const store = newStore(knownRoots);
    const outcomes = [];
    for (const [index, raw] of records.entries()) {
      const result = actualResult(() => merge(store, utf8(raw), now));
      if (result.accepted === false) return { ...result, index };
      outcomes.push(result);
    }
    return { accepted: true, outcomes, stores: dump(store) };
  }

  const iso = (ms) => new Date(ms).toISOString();
  // tc-sign:revocation v1 has its own signing rule: no domain prefix.
  function toRevocationDocument(r, key) {
    requireThat(r.revoked.devices.length > 0, 'empty');
    const doc = { type: 'tc-sign:revocation', v: 1, fromId: r.root, issuedAt: iso(r.ts),
      revoked: r.revoked.devices.map((e) => ({ leaf: e.did, revokedAt: iso(e.at) })) };
    const signingString = canonical(doc);
    return { signingString, document: { ...doc, signature: signText(key, signingString) } };
  }

  const byId = (id) => (a, b) => (a[id] < b[id] ? -1 : 1);
  const devices = (...list) => list.map(([p, kind]) => ({ did: p.did, kind, added: T0 - DAY })).sort(byId('did'));
  const gone = (...list) => list.map(([p, at]) => ({ did: p.did, at })).sort(byId('did'));
  const gid = (n) => Buffer.alloc(16, n).toString('hex');
  const both = devices([alicePhone, 'browser'], [bobLaptop, 'native']);

  const s1 = state(alice, { next: nextHash(aliceNext.did), devices: both });
  const chain = (prev, key, fields) => state(key, { ...without(prev, 'sig'), seq: prev.seq + 1, prev: digestOf(prev), ts: prev.ts + HOUR, ...fields });
  const s2 = chain(s1, alice, { devices: devices([alicePhone, 'browser']), revoked: { devices: gone([bobLaptop, T0]), grants: [{ id: gid(9), at: T0 }] } });
  const s2b = chain(s1, alice, { revoked: { devices: gone([carol, T0 + 1]), grants: [] } });
  // The issuer forgot the earlier revocations; receivers must not.
  const s3 = chain(s2, alice, { revoked: { devices: gone([bobLaptop, T0 + MIN]), grants: [] } });
  const swapped = chain(s2, alice, { next: nextHash(stranger.did) });
  const successor = state(aliceNext, { ts: T0 + 3 * HOUR, next: nextHash(carol.did), pred: { root: alice.did, at: T0 + 2 * HOUR }, devices: devices([alicePhone, 'browser']) });

  function stateVectors() {
    const now = T0 + 6 * HOUR;
    const rows = [];
    const add = (id, records, opts = {}) => {
      const input = { knownRoots: opts.known ?? [alice.did], now: opts.now ?? now,
        records: records.map((r) => (typeof r === 'string' ? r : canonical(r))) };
      rows.push({ id, kind: 'merge', input, ...(opts.anyOrder ? { anyOrder: true } : {}), expected: runMerge(input), want: opts.want });
    };
    const fails = (id, record, reason, opts = {}) => add(id, [...(opts.before ?? []), record], { ...opts, want: reason });
    const ok = (id, records, want, opts) => add(id, records, { ...opts, want });
    ok('first-record', [s1], ['updated']);
    ok('ordered-updates', [s1, s2, s3], ['updated', 'updated', 'updated'], { anyOrder: true });
    ok('old-record-does-not-unrevoke', [s2, s1], ['updated', 'stale']);
    ok('replayed-record', [s1, s2, s1, s2], ['updated', 'updated', 'duplicate', 'duplicate']);
    ok('gap-in-numbers', [s1, s3], ['updated', 'updated']);
    ok('same-number-conflict', [s1, s2, s2b], ['updated', 'updated', 'conflict']);
    ok('same-number-conflict-any-order', [s2, s2b], ['updated', 'conflict'], { anyOrder: true });
    ok('conflict-then-later-record', [s1, s2, s2b, s3], ['updated', 'updated', 'conflict', 'updated']);
    ok('previous-digest-mismatch', [s2b, s3], ['updated', 'conflict'], { anyOrder: true });
    ok('next-key-replaced', [s1, s2, swapped], ['updated', 'updated', 'conflict']);
    ok('next-key-added-later', [state(bob), chain(state(bob), bob, { next: nextHash(carol.did) })], ['updated', 'updated'], { known: [bob.did] });
    ok('succession', [s2, successor], ['updated', 'updated']);
    ok('noncanonical-input', [JSON.stringify(s1, null, 2)], ['updated']);
    ok('timestamp-limit', [state(alice, { ts: now + SKEW })], ['updated']);
    fails('succession-by-uncommitted-key', state(stranger, { pred: { root: alice.did, at: T0 } }), 'succession', { before: [s1] });
    fails('succession-without-commitment', state(aliceNext, { pred: { root: bob.did, at: T0 } }), 'succession', { before: [state(bob)], known: [bob.did] });
    ok('known-root-claims-succession', [state(bob), state(aliceNext, { pred: { root: bob.did, at: T0 } })], ['updated', 'updated'],
      { known: [bob.did, aliceNext.did], anyOrder: true });
    ok('succession-any-order', [s1, s2, successor], ['updated', 'updated', 'updated'], { known: [alice.did, aliceNext.did], anyOrder: true });
    ok('succession-earliest-time', [s1, successor, state(aliceNext, { pred: { root: alice.did, at: T0 } })], ['updated', 'updated', 'conflict'],
      { known: [alice.did, aliceNext.did], anyOrder: true });
    ok('succession-from-both-branches', [s1, state(alice, { next: nextHash(stranger.did) }), successor, state(stranger, { pred: { root: alice.did, at: T0 } })],
      ['updated', 'conflict', 'updated', 'updated'], { known: [alice.did, aliceNext.did, stranger.did], anyOrder: true });
    fails('unknown-root', state(bob), 'unknown-root');
    fails('unknown-predecessor', successor, 'unknown-root', { known: [bob.did] });
    fails('modified-record', { ...s2, ts: s2.ts + 1 }, 'signature');
    fails('wrong-signing-domain', { ...s1, sig: signText(alice, canonical(without(s1, 'sig'))) }, 'signature');
    fails('signed-by-other-key', { ...s1, sig: signText(bob, stateSigning(s1)) }, 'signature');
    fails('future-timestamp', state(alice, { ts: now + SKEW + 1 }), 'future-ts');
    fails('unknown-field', state(alice, { extra: 1 }), 'schema');
    fails('unknown-version', state(alice, { v: 2 }), 'schema');
    fails('zero-number', state(alice, { seq: 0 }), 'schema');
    fails('first-with-previous', state(alice, { prev: digestOf(s1) }), 'schema');
    fails('second-without-previous', state(alice, { seq: 2 }), 'schema');
    fails('unsorted-devices', state(alice, { devices: [...both].reverse() }), 'schema');
    fails('repeated-revocation', state(alice, { revoked: { devices: [], grants: [{ id: gid(9), at: T0 }, { id: gid(9), at: T0 }] } }), 'schema');
    fails('listed-and-revoked', state(alice, { devices: both, revoked: { devices: gone([bobLaptop, T0]), grants: [] } }), 'schema');
    fails('root-as-device', state(alice, { devices: devices([alice, 'native']) }), 'schema');
    fails('weak-device-key', state(alice, { devices: [{ did: weakDid, kind: 'browser', added: T0 }] }), 'schema');
    fails('revocation-in-future', state(alice, { revoked: { devices: gone([bobLaptop, T0 + SKEW + 1]), grants: [] } }), 'schema');
    fails('too-many-grant-revocations', state(alice, { revoked: { devices: [], grants: Array.from({ length: 129 }, (_, i) =>
      ({ id: i.toString(16).padStart(32, '0'), at: T0 })) } }), 'schema');
    fails('duplicate-key', canonical(s1).replace('{', '{"v":1,'), 'duplicate-key');
    fails('oversize', canonical(s1) + ' '.repeat(48 * 1024 + 1 - canonical(s1).length), 'size');
    for (const c of rows) {
      const got = c.expected.accepted ? c.expected.outcomes.map((o) => o.outcome) : c.expected.reason;
      assert.deepEqual(got, c.want, c.id);
      delete c.want;
      if (!c.anyOrder) continue;
      const facts = (e) => Object.entries(e.stores).map(([root, s]) => [root, s.conflict, s.successors, s.retiredAt, s.revokedDevices, s.revokedGrants]);
      for (const records of permutations(c.input.records)) assert.deepEqual(facts(runMerge({ ...c.input, records })), facts(c.expected), c.id);
    }
    const doc = (id, r, key, seed, reason) => {
      const expected = actualResult(() => ({ accepted: true, ...toRevocationDocument(parseState(utf8(canonical(r))), key) }));
      assert.equal(expected.reason, reason, id);
      rows.push({ id, kind: 'mistsign-revocation', input: { record: canonical(r), dummySeedByte: seed }, expected });
    };
    doc('revocation-document', s2, alice, 1);
    doc('revocation-document-two-devices', chain(s2, alice, { devices: [], revoked: { devices: gone([bobLaptop, T0], [alicePhone, T0 - DAY]), grants: [] } }), alice, 1);
    doc('revocation-document-nothing-revoked', s1, alice, 1, 'empty');
    check(rows, (c) => (c.kind === 'merge' ? runMerge(c.input) :
      { accepted: true, ...toRevocationDocument(parseState(utf8(c.input.record)), fixtureKey(c.input.dummySeedByte)) }));
    return { spec: 'mist-state v1 (draft)', status: 'draft', note: NOTE, keys,
      signing: { input: s2, signingString: stateSigning(s2), signature: s2.sig, digest: digestOf(s2) }, cases: rows };
  }

  // ------------------------------------------------------------------ grant
  const GRANT_DOMAIN = 'mist-grant/v1\n';
  const grantSigning = (g) => GRANT_DOMAIN + canonical(without(g, 'sig'));
  const any = ['device', 'guest'], own1 = ['device'];
  const PURPOSES = {
    chat: { act: ['post'], rel: own1, max: 14 * DAY }, profile: { act: ['publish'], rel: own1, max: 14 * DAY },
    ai: { act: ['infer'], rel: any, max: 14 * DAY }, escrow: { act: ['read', 'write'], rel: any, max: 14 * DAY },
    sync: { act: ['exchange'], rel: own1, max: 14 * DAY },
    tunnel: { act: ['connect', 'stdio'], rel: any, max: DAY }, 'file-sign': { act: ['sign'], rel: own1, max: 14 * DAY },
    agreement: { act: ['accept'], rel: own1, max: DAY },
  };
  // Issuer-side rules: verifiers must not refuse a grant for its default lifetime.
  const DEFAULT_MS = { chat: 14 * DAY, profile: 14 * DAY, ai: 7 * DAY, escrow: 7 * DAY, sync: 7 * DAY, tunnel: DAY, 'file-sign': 7 * DAY, agreement: DAY };
  const BROWSER_DEFAULT = ['chat', 'profile', 'ai', 'escrow', 'sync'];
  const purposeTable = () => Object.fromEntries(Object.entries(PURPOSES).map(([use, { act, rel, max }]) => {
    assert.ok(DEFAULT_MS[use] <= max, use);
    return [use, { act, rel, maxMs: max, defaultMs: DEFAULT_MS[use], browserDefault: BROWSER_DEFAULT.includes(use) }];
  }));
  const FRESH = ['tunnel', 'agreement'], HEAVY = [...FRESH, 'file-sign'], OFFLINE = ['file-sign', 'agreement'];
  const LIMITS = ['max_requests', 'max_output_chars', 'max_stored_bytes'];

  function validResource(res) {
    if (typeof res !== 'string' || res.length > 512) return false;
    if (res === '*') return true;
    const parts = res.split('/');
    return parts.length <= 8 && parts.every((p, i) => (p === '*' && i > 0 && i === parts.length - 1) ||
      (/^(?:[A-Za-z0-9._~:-]|%[0-9A-F]{2})+$/.test(p) && [...p.matchAll(/%(..)/g)].every(([, x]) =>
        !/[A-Za-z0-9._~:-]/.test(String.fromCharCode(parseInt(x, 16))))));
  }
  const covers = (parent, child) => parent === '*' || parent === child || (parent.endsWith('/*') && child.startsWith(parent.slice(0, -1)));

  function parseGrant(raw) {
    requireThat(raw.length <= 8192, 'size');
    const links = [];
    for (let g = strictParse(raw); g !== null; g = g.par) {
      requireThat(links.length < 3, 'depth');
      requireThat(exactKeys(g, ['t', 'v', 'id', 'iss', 'aud', 'rel', 'use', 'act', 'res', 'nbf', 'exp', 'par', 'sig'], ['to', 'lim']) &&
        g.t === 'mist-grant' && g.v === 1 && hex(g.id, 32) && validDid(g.iss) && validDid(g.aud) && g.iss !== g.aud &&
        any.includes(g.rel) && typeof g.use === 'string' && Array.isArray(g.act) && g.act.length >= 1 && g.act.length <= 8 &&
        g.act.every((a) => typeof a === 'string') && ascending(g.act) && validResource(g.res) && uint(g.nbf) && uint(g.exp) &&
        g.nbf < g.exp && (g.par === null || object(g.par)) && canonicalB64(g.sig, 64) &&
        (!own(g, 'to') || (Array.isArray(g.to) && g.to.length >= 1 && g.to.length <= 8 && g.to.every(validDid) && ascending(g.to))) &&
        (!own(g, 'lim') || (exactKeys(g.lim, ['period'], LIMITS) && ['day', 'month', 'total'].includes(g.lim.period) &&
          Object.keys(g.lim).length >= 2 && LIMITS.every((k) => !own(g.lim, k) || uint(g.lim[k])))), 'schema');
      requireThat(own(PURPOSES, g.use), 'unknown-purpose');
      const rule = PURPOSES[g.use];
      requireThat(g.act.every((a) => rule.act.includes(a)), 'unknown-action');
      requireThat(rule.rel.includes(g.rel) && !(g.rel === 'device' && g.par?.rel === 'device'), 'rel');
      requireThat(g.exp - g.nbf <= rule.max, 'lifetime');
      links.push(g);
    }
    return links;
  }

  const narrows = (c, p) => c.iss === p.aud && c.use === p.use && c.act.every((a) => p.act.includes(a)) && covers(p.res, c.res) &&
    c.nbf >= p.nbf && c.exp <= p.exp && (!own(p, 'to') || (own(c, 'to') && c.to.every((d) => p.to.includes(d)))) &&
    (!own(p, 'lim') || (own(c, 'lim') && c.lim.period === p.lim.period && LIMITS.every((k) => !own(p.lim, k) ||
      (own(c.lim, k) && c.lim[k] <= p.lim[k]))));

  function verifyGrant(raw, x) {
    const links = parseGrant(raw);
    const store = newStore([...Object.values(people).map((p) => p.did)]);
    for (const record of x.states) merge(store, utf8(record), x.now);
    let holder = x.holder;
    links.forEach((g, i) => {
      requireThat(x.at >= g.nbf - 2 * MIN && x.at < g.exp, 'time');
      requireThat(g.aud === holder, 'audience');
      requireThat(g.use === x.use, 'purpose');
      requireThat(g.act.includes(x.act), 'action');
      requireThat(covers(g.res, x.res), 'resource');
      requireThat(!own(g, 'to') || g.to.includes(x.verifier), 'verifier');
      const times = links.slice(i).flatMap(({ iss }) => {
        const s = store.roots.get(iss);
        return s ? [s.devices.get(g.aud), s.grants.get(g.id), succession(store, iss).retiredAt].filter((t) => t !== undefined && t !== null) : [];
      });
      requireThat(times.length === 0 || (OFFLINE.includes(x.use) && x.timeProven && x.at < Math.min(...times)), 'revoked');
      requireThat(!links[i + 1] || narrows(g, links[i + 1]), 'attenuation');
      requireThat(checkSignature(g.iss, grantSigning(g), g.sig), 'signature');
      holder = g.iss;
    });
    const fromRoot = [...links].reverse();
    const authority = fromRoot[0].iss;
    requireThat(links.every((g) => g.rel === 'device') || x.trustedRoots.includes(authority), 'untrusted-root');
    const issuers = [...new Set([authority, ...fromRoot.filter((g) => g.rel === 'device').map((g) => g.iss)])];
    for (const iss of issuers) {
      const s = store.roots.get(iss);
      const used = [...(s?.records.values() ?? [])].filter((r) => r.ts <= x.at + SKEW).sort((a, b) => b.seq - a.seq)[0];
      if (FRESH.includes(x.use)) requireThat(used, 'state-unavailable');
      if (HEAVY.includes(x.use)) requireThat(!s?.conflict, 'state-conflict');
      if (!FRESH.includes(x.use)) continue;
      requireThat(used.ts >= x.at - DAY, 'state-stale');
      requireThat(links.every((g) => g.iss !== iss || g.rel !== 'device' || used.devices.some((d) => d.did === g.aud)), 'device-unlisted');
    }
    const person = fromRoot.reduce((p, g) => (g.rel === 'guest' ? g.aud : p), authority);
    return { accepted: true, identity: { holder: x.holder, person, authority } };
  }

  function grant(key, aud, fields = {}) {
    const g = { t: 'mist-grant', v: 1, id: gid(0x10), iss: key.did, aud: aud.did, rel: 'device', use: 'chat', act: ['post'], res: '*',
      nbf: T0, exp: T0 + 7 * DAY, par: null, ...fields };
    return { ...g, sig: signText(key, grantSigning(g)) };
  }

  function grantVectors() {
    const at = T0 + HOUR;
    const st = (key, list, fields = {}) => canonical(state(key, { devices: devices(...list), ...fields }));
    const aliceState = st(alice, [[alicePhone, 'browser']]);
    const bobState = st(bob, [[bobLaptop, 'native']]);
    const base = { at, now: at, timeProven: false, holder: alicePhone.did, verifier: carol.did, use: 'chat', act: 'post', res: 'room-jp', trustedRoots: [], states: [] };
    const rows = [];
    const add = (id, g, ctx, want) => {
      const input = typeof g === 'string' ? g : canonical(g);
      const context = { ...base, ...ctx };
      const expected = actualResult(() => verifyGrant(utf8(input), context));
      assert.equal(expected.accepted ? 'ok' : expected.reason, want, id);
      rows.push({ id, input, context, expected });
    };
    const phone = (f) => grant(alice, alicePhone, f);
    const aiCtx = { holder: bob.did, verifier: alice.did, use: 'ai', act: 'infer', res: '*', trustedRoots: [alice.did] };
    const ai = (f) => grant(alice, bob, { rel: 'guest', use: 'ai', act: ['infer'], ...f });
    const tun = { rel: 'guest', use: 'tunnel', act: ['connect'], res: 'tcp/127.0.0.1/*', exp: T0 + DAY };
    const tunCtx = { holder: bob.did, verifier: alice.did, use: 'tunnel', act: 'connect', res: 'tcp/127.0.0.1/8080', trustedRoots: [alice.did], states: [aliceState] };
    const deviceTun = phone({ ...tun, rel: 'device' });
    const deviceTunCtx = { ...tunCtx, holder: alicePhone.did, verifier: carol.did, trustedRoots: [] };
    const esc = { rel: 'guest', use: 'escrow', act: ['read', 'write'], res: 'notes/*' };
    const escCtx = { ...aiCtx, use: 'escrow', act: 'read', res: `notes/${gid(1)}` };
    const sign = { use: 'file-sign', act: ['sign'] };
    const signCtx = { use: 'file-sign', act: 'sign', res: '*' };
    const agree = { use: 'agreement', act: ['accept'], res: 'contract-1', exp: T0 + DAY };
    const agreeCtx = { use: 'agreement', act: 'accept', res: 'contract-1', states: [aliceState] };
    const child = (key, aud, par, f = {}) => grant(key, aud, { ...without(par, 'sig'), id: gid(0x20), iss: key.did, aud: aud.did, par, ...f });
    const revoke = (what, fields = {}) => canonical(state(alice, { revoked: { devices: [], grants: [], ...what }, ...fields }));
    const conflict = [canonical(state(alice, { devices: devices([alicePhone, 'browser']) })), canonical(state(alice, { devices: devices([alicePhone, 'native']) }))];

    add('device-grant', phone(), {}, 'ok');
    add('guest-grant', ai(), aiCtx, 'ok');
    add('noncanonical-input', JSON.stringify(phone(), null, 2), {}, 'ok');
    const guestParent = ai({ exp: T0 + 2 * DAY, to: [alice.did], lim: { period: 'day', max_requests: 100 } });
    const laptop = child(bob, bobLaptop, guestParent, { rel: 'device', exp: T0 + DAY, lim: { period: 'day', max_requests: 50 } });
    add('guest-then-device', laptop, { ...aiCtx, holder: bobLaptop.did }, 'ok');
    const viaPhone = child(alicePhone, bob, phone({ ...esc, rel: 'device' }), { rel: 'guest', act: ['read'], res: `notes/${gid(1)}` });
    add('device-then-guest', viaPhone, escCtx, 'ok');
    const depth3 = child(carol, stranger, child(bob, carol, ai()), { id: gid(0x30) });
    add('three-links', depth3, { ...aiCtx, holder: stranger.did }, 'ok');
    add('encoded-room', grant(alice, bob, { ...esc, res: 'team%2Fnotes/*' }), { ...escCtx, res: `team%2Fnotes/${gid(1)}` }, 'ok');
    add('start-skew-limit', phone(), { at: T0 - 2 * MIN }, 'ok');
    add('before-start', phone(), { at: T0 - 2 * MIN - 1 }, 'time');
    add('last-millisecond', phone(), { at: T0 + 7 * DAY - 1 }, 'ok');
    add('expired', phone(), { at: T0 + 7 * DAY }, 'time');
    add('child-outlives-expired-parent', child(bob, bobLaptop, ai({ exp: T0 + 2 * HOUR }), { rel: 'device', exp: T0 + DAY }), { ...aiCtx, holder: bobLaptop.did, at: T0 + 3 * HOUR }, 'attenuation');
    add('wrong-holder', phone(), { holder: stranger.did }, 'audience');
    add('wrong-purpose', phone(), { use: 'profile', act: 'publish' }, 'purpose');
    add('chat-grant-for-file-sign', phone(), signCtx, 'purpose');
    add('chat-grant-for-agreement', phone(), agreeCtx, 'purpose');
    add('chat-grant-for-tunnel', phone(), deviceTunCtx, 'purpose');
    // DelegationV1 has no purpose and is refused for every one of them, also as a parent.
    const old = { v: 1, root: alice.did, leaf: alicePhone.did, iat: new Date(T0).toISOString(), exp: new Date(T0 + 60 * DAY).toISOString() };
    const delegation = { ...old, sig: signText(alice, canonical(old)) };
    add('delegation-v1-for-chat', delegation, {}, 'schema');
    add('delegation-v1-for-profile', delegation, { use: 'profile', act: 'publish' }, 'schema');
    add('delegation-v1-for-tunnel', delegation, deviceTunCtx, 'schema');
    add('delegation-v1-for-file-sign', delegation, signCtx, 'schema');
    add('delegation-v1-for-agreement', delegation, agreeCtx, 'schema');
    add('delegation-v1-as-parent', child(alicePhone, bob, phone(), { rel: 'guest', use: 'ai', act: ['infer'], par: delegation }), aiCtx, 'schema');
    add('wrong-action', grant(alice, bob, { ...esc, act: ['read'] }), { ...escCtx, act: 'write' }, 'action');
    add('wrong-resource', grant(alice, bob, esc), { ...escCtx, res: `other/${gid(1)}` }, 'resource');
    add('resource-prefix-is-not-a-segment', grant(alice, bob, esc), { ...escCtx, res: `notes2/${gid(1)}` }, 'resource');
    add('wrong-verifier', ai({ to: [carol.did] }), aiCtx, 'verifier');
    add('untrusted-root', ai(), { ...aiCtx, trustedRoots: [carol.did] }, 'untrusted-root');

    const wide = (id, parentFields, f, ctx = {}) => add(id, child(bob, carol, grant(alice, bob, { ...esc, ...parentFields }), f), { ...escCtx, holder: carol.did, ...ctx }, 'attenuation');
    wide('child-wider-action', { act: ['read'] }, { act: ['read', 'write'] });
    wide('child-wider-resource', { res: 'notes/*' }, { res: '*' });
    wide('child-later-expiry', {}, { exp: T0 + 8 * DAY });
    wide('child-earlier-start', {}, { nbf: T0 - 1 });
    wide('child-wider-verifiers', { to: [alice.did] }, { to: [alice.did, carol.did].sort() });
    const anywhere = without(child(bob, carol, grant(alice, bob, { ...esc, to: [alice.did] })), 'to');
    add('child-drops-verifiers', { ...anywhere, sig: signText(bob, grantSigning(anywhere)) }, { ...escCtx, holder: carol.did }, 'attenuation');
    wide('child-higher-limit', { lim: { period: 'day', max_requests: 10 } }, { lim: { period: 'day', max_requests: 11 } });
    wide('child-other-limit-period', { lim: { period: 'month', max_requests: 10 } }, { lim: { period: 'day', max_requests: 10 } });
    const unlimited = without(child(bob, carol, grant(alice, bob, { ...esc, lim: { period: 'day', max_requests: 10 } })), 'lim');
    add('child-drops-limit', { ...unlimited, sig: signText(bob, grantSigning(unlimited)) }, { ...escCtx, holder: carol.did }, 'attenuation');
    add('child-other-purpose', child(bob, carol, ai(), esc), { ...escCtx, holder: carol.did }, 'attenuation');
    add('child-issuer-is-not-parent-audience', child(stranger, carol, ai()), { ...aiCtx, holder: carol.did }, 'attenuation');
    add('device-adds-device', child(alicePhone, stranger, phone()), { holder: stranger.did }, 'rel');
    add('guest-for-file-sign', grant(alice, bob, { ...sign, rel: 'guest' }), { ...signCtx, holder: bob.did }, 'rel');

    add('modified-grant', { ...phone(), res: 'room-jp' }, {}, 'signature');
    add('modified-parent', child(bob, carol, { ...ai(), exp: T0 + 8 * DAY }, { exp: T0 + 7 * DAY }), { ...aiCtx, holder: carol.did }, 'signature');
    add('wrong-signing-domain', { ...phone(), sig: signText(alice, canonical(without(phone(), 'sig'))) }, {}, 'signature');
    add('unknown-purpose', phone({ use: 'admin' }), { use: 'admin' }, 'unknown-purpose');
    add('unknown-action', phone({ act: ['delete', 'post'] }), {}, 'unknown-action');
    add('lifetime-14-days', phone({ exp: T0 + 14 * DAY }), {}, 'ok');
    add('lifetime-over-14-days', phone({ exp: T0 + 14 * DAY + 1 }), {}, 'lifetime');
    add('tunnel-over-24-hours', grant(alice, bob, { ...tun, exp: T0 + DAY + 1 }), tunCtx, 'lifetime');
    add('agreement-over-24-hours', phone({ ...agree, exp: T0 + DAY + 1 }), agreeCtx, 'lifetime');
    add('four-links', child(stranger, bobLaptop, depth3, { id: gid(0x40) }), { ...aiCtx, holder: bobLaptop.did }, 'depth');
    add('unknown-field', phone({ note: 'x' }), {}, 'schema');
    add('missing-parent-field', without(phone(), 'par'), {}, 'schema');
    add('self-issued', grant(alice, alice), { holder: alice.did }, 'schema');
    add('weak-audience-key', phone({ aud: weakDid }), { holder: weakDid }, 'schema');
    add('unsorted-actions', grant(alice, bob, { ...esc, act: ['write', 'read'] }), escCtx, 'schema');
    add('empty-resource-segment', phone({ res: 'a//b' }), {}, 'schema');
    add('overencoded-resource', phone({ res: 'room%2Djp' }), {}, 'schema');
    add('inner-wildcard', phone({ res: 'a/*/b' }), {}, 'schema');
    add('empty-limit', ai({ lim: { period: 'day' } }), aiCtx, 'schema');
    add('duplicate-key', canonical(phone()).replace('{', '{"v":1,'), {}, 'duplicate-key');
    add('oversize', canonical(phone()) + ' '.repeat(8193 - canonical(phone()).length), {}, 'size');

    add('revoked-device', phone(), { states: [revoke({ devices: gone([alicePhone, T0]) })] }, 'revoked');
    add('revoked-grant', ai(), { ...aiCtx, states: [revoke({ grants: [{ id: gid(0x10), at: T0 }] })] }, 'revoked');
    add('revoked-in-superseded-record', phone(), { now: T0 + 3 * HOUR, at: T0 + 3 * HOUR, states: (() => {
      const first = state(alice, { revoked: { devices: gone([alicePhone, T0]), grants: [] } });
      return [first, chain(first, alice, { revoked: { devices: [], grants: [] } })].map(canonical);
    })() }, 'revoked');
    add('downstream-device-revoked-by-root', laptop, { ...aiCtx, holder: bobLaptop.did, states: [revoke({ devices: gone([bobLaptop, T0]) })] }, 'revoked');
    add('device-revoked-by-its-owner', laptop, { ...aiCtx, holder: bobLaptop.did, states: [canonical(state(bob, { revoked: { devices: gone([bobLaptop, T0]), grants: [] } }))] }, 'revoked');
    add('revoked-by-unrelated-root', phone(), { states: [canonical(state(bob, { revoked: { devices: gone([alicePhone, T0]), grants: [{ id: gid(0x10), at: T0 }] } }))] }, 'ok');
    add('issuer-succeeded', phone(), { now: T0 + 4 * HOUR, at: T0 + 4 * HOUR, states: [s2, successor].map(canonical) }, 'revoked');
    add('chat-without-state', phone(), {}, 'ok');
    add('chat-with-conflict', phone(), { states: conflict }, 'ok');

    add('tunnel', grant(alice, bob, tun), tunCtx, 'ok');
    add('tunnel-own-device', deviceTun, deviceTunCtx, 'ok');
    add('tunnel-other-port', grant(alice, bob, { ...tun, res: 'tcp/127.0.0.1/22' }), tunCtx, 'resource');
    add('tunnel-connect-is-not-stdio', grant(alice, bob, { ...tun, res: '*' }), { ...tunCtx, act: 'stdio', res: 'stdio/shell' }, 'action');
    add('tunnel-without-state', grant(alice, bob, tun), { ...tunCtx, states: [] }, 'state-unavailable');
    add('tunnel-state-24-hours-old', grant(alice, bob, tun), { ...tunCtx, states: [st(alice, [], { ts: at - DAY, devices: [] })] }, 'ok');
    add('tunnel-state-too-old', grant(alice, bob, tun), { ...tunCtx, states: [st(alice, [], { ts: at - DAY - 1, devices: [] })] }, 'state-stale');
    add('tunnel-number-conflict', grant(alice, bob, tun), { ...tunCtx, states: conflict }, 'state-conflict');
    add('tunnel-unlisted-device', deviceTun, { ...deviceTunCtx, states: [st(alice, [])] }, 'device-unlisted');
    const tunLaptop = child(bob, bobLaptop, grant(alice, bob, tun), { rel: 'device' });
    add('tunnel-guest-device', tunLaptop, { ...tunCtx, holder: bobLaptop.did, states: [aliceState, bobState] }, 'ok');
    add('tunnel-guest-device-without-owner-state', tunLaptop, { ...tunCtx, holder: bobLaptop.did }, 'state-unavailable');

    add('file-sign-without-state', phone(sign), signCtx, 'ok');
    add('file-sign-number-conflict', phone(sign), { ...signCtx, states: conflict }, 'state-conflict');
    const lateRevoke = [revoke({ devices: gone([alicePhone, T0 + 2 * HOUR]) }, { ts: T0 + 2 * HOUR })];
    add('file-sign-proven-before-revocation', phone(sign), { ...signCtx, now: T0 + 3 * HOUR, timeProven: true, states: lateRevoke }, 'ok');
    add('file-sign-claimed-before-revocation', phone(sign), { ...signCtx, now: T0 + 3 * HOUR, states: lateRevoke }, 'revoked');
    add('file-sign-proven-at-revocation', phone(sign), { ...signCtx, now: T0 + 3 * HOUR, at: T0 + 2 * HOUR, timeProven: true, states: lateRevoke }, 'revoked');
    add('chat-ignores-revocation-time', phone(), { now: T0 + 3 * HOUR, timeProven: true, states: lateRevoke }, 'revoked');
    add('agreement', phone(agree), agreeCtx, 'ok');
    add('agreement-without-state', phone(agree), { ...agreeCtx, states: [] }, 'state-unavailable');
    add('agreement-number-conflict', phone(agree), { ...agreeCtx, states: conflict }, 'state-conflict');
    const listed = state(alice, { devices: devices([alicePhone, 'browser']) });
    const removed = chain(listed, alice, { ts: T0 + 2 * HOUR, devices: [], revoked: { devices: gone([alicePhone, T0 + 2 * HOUR]), grants: [] } });
    const later = { ...agreeCtx, now: T0 + 3 * HOUR, timeProven: true };
    add('agreement-device-removed-later', phone(agree), { ...later, states: [listed, removed].map(canonical) }, 'ok');
    add('agreement-state-time-limit', phone(agree), { ...later, states: [st(alice, [[alicePhone, 'browser']], { ts: at + SKEW })] }, 'ok');
    add('agreement-state-issued-later', phone(agree), { ...later, states: [st(alice, [[alicePhone, 'browser']], { ts: at + SKEW + 1 })] }, 'state-unavailable');
    const relisted = chain(state(alice), alice, { ts: T0 + 2 * HOUR, devices: devices([alicePhone, 'browser']) });
    add('agreement-device-listed-later', phone(agree), { ...later, states: [canonical(state(alice)), canonical(relisted)] }, 'device-unlisted');
    add('file-sign-grant-for-agreement', phone(sign), agreeCtx, 'purpose');

    const sync = { use: 'sync', act: ['exchange'], res: 'tc-example' };
    const syncCtx = { use: 'sync', act: 'exchange', res: 'tc-example' };
    add('sync-own-device', phone(sync), syncCtx, 'ok');
    add('sync-every-app', phone({ ...sync, res: '*' }), syncCtx, 'ok');
    add('sync-other-app', phone(sync), { ...syncCtx, res: 'tc-other' }, 'resource');
    add('sync-for-guest', grant(alice, bob, { ...sync, rel: 'guest' }), { ...syncCtx, holder: bob.did }, 'rel');
    add('sync-over-14-days', phone({ ...sync, exp: T0 + 14 * DAY + 1 }), syncCtx, 'lifetime');
    add('sync-revoked-device', phone(sync), { ...syncCtx, states: [revoke({ devices: gone([alicePhone, T0]) })] }, 'revoked');
    add('escrow-grant-for-sync', phone({ ...esc, rel: 'device', res: '*' }), syncCtx, 'purpose');
    add('chat-grant-for-sync', phone(), syncCtx, 'purpose');
    add('delegation-v1-for-sync', delegation, syncCtx, 'schema');
    check(rows, (c) => verifyGrant(utf8(c.input), c.context));
    return { spec: 'mist-grant v1 (draft)', status: 'draft', note: NOTE, keys, purposes: purposeTable(),
      signing: { input: phone(), signingString: grantSigning(phone()), signature: phone().sig }, cases: rows };
  }

  // ---------------------------------------------------------------- session
  const X_PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
  const X_SPKI = Buffer.from('302a300506032b656e032100', 'hex');
  const xPrivate = (raw) => createPrivateKey({ key: Buffer.concat([X_PKCS8, raw]), type: 'pkcs8', format: 'der' });
  const xPublic = (raw) => createPublicKey(xPrivate(raw)).export({ type: 'spki', format: 'der' }).subarray(12);
  const dh = (priv, pub) => diffieHellman({ privateKey: xPrivate(priv), publicKey: createPublicKey({ key: Buffer.concat([X_SPKI, pub]), type: 'spki', format: 'der' }) });
  const EMPTY = Buffer.alloc(0);
  const nonceBytes = (n) => { const b = Buffer.alloc(12); b.writeBigUInt64LE(BigInt(n), 4); return b; };
  function seal(key, n, ad, plain) {
    const c = createCipheriv('chacha20-poly1305', key, nonceBytes(n), { authTagLength: 16 });
    c.setAAD(ad, { plaintextLength: plain.length });
    return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
  }
  function open(key, n, ad, sealed, reason) {
    try {
      const c = createDecipheriv('chacha20-poly1305', key, nonceBytes(n), { authTagLength: 16 });
      c.setAAD(ad, { plaintextLength: sealed.length - 16 });
      c.setAuthTag(sealed.subarray(-16));
      return Buffer.concat([c.update(sealed.subarray(0, -16)), c.final()]);
    } catch { return reject(reason); }
  }
  const hmac = (key, ...data) => { const m = createHmac('sha256', key); data.forEach((d) => m.update(d)); return m.digest(); };
  const hash = (...data) => { const m = createHash('sha256'); data.forEach((d) => m.update(d)); return m.digest(); };
  const hkdf2 = (ck, ikm) => { const t = hmac(ck, ikm); const a = hmac(t, Buffer.from([1])); return [a, hmac(t, a, Buffer.from([2]))]; };

  /** Noise_XX_25519_ChaChaPoly_SHA256 with empty payloads and FIXED ephemerals. */
  function noiseXX(role, prologue, s, e) {
    const name = utf8('Noise_XX_25519_ChaChaPoly_SHA256');
    let ck = Buffer.concat([name, Buffer.alloc(32 - name.length)]), hs = hash(ck, prologue), k, n = 0, re, rs;
    const mix = (d) => { hs = hash(hs, d); };
    const mixKey = (secret) => { [ck, k] = hkdf2(ck, secret); n = 0; };
    const enc = (plain) => { const c = k ? seal(k, n++, hs, plain) : plain; mix(c); return c; };
    const dec = (c) => { const p = k ? open(k, n++, hs, c, 'handshake') : c; mix(c); return p; };
    const E = xPublic(e), S = xPublic(s);
    return {
      write(step) {
        if (step === 0) { mix(E); enc(EMPTY); return E; }
        if (step === 1) {
          mix(E); mixKey(dh(e, re)); const key = enc(S); mixKey(dh(s, re));
          return Buffer.concat([E, key, enc(EMPTY)]);
        }
        const key = enc(S); mixKey(dh(s, re));
        return Buffer.concat([key, enc(EMPTY)]);
      },
      read(step, m) {
        requireThat(m.length === [32, 96, 64][step], 'handshake');
        if (step === 0) { re = m; mix(re); dec(EMPTY); return; }
        if (step === 1) {
          re = m.subarray(0, 32); mix(re); mixKey(dh(e, re)); rs = dec(m.subarray(32, 80)); mixKey(dh(e, rs)); dec(m.subarray(80)); return;
        }
        rs = dec(m.subarray(0, 48)); mixKey(dh(e, rs)); dec(m.subarray(48));
      },
      finish() {
        const [first, second] = hkdf2(ck, EMPTY);
        const [tx, rx] = role === 'initiator' ? [first, second] : [second, first];
        return { h: hs, seal: (n, p) => seal(tx, n, EMPTY, p), open: (n, c) => open(rx, n, EMPTY, c, 'decrypt') };
      },
    };
  }

  // The wire below was taken over from mistl's src/net/session; docs/plans/auth/session.md is normative.
  const SESSION_PURPOSES = ['tunnel', 'ai', 'escrow', 'capability', 'chat', 'profile', 'sync'];
  const MAGIC = Buffer.from('006d7301', 'hex');
  const [INIT, RESPONSE, FINISH, ACCEPT, DATA, RESET] = [1, 2, 3, 4, 5, 6];
  const CHUNK = 32 * 1024, WINDOW = 2048;
  const frame = (kind, sid, ...body) => Buffer.concat([MAGIC, Buffer.from([kind]), sid, ...body]);
  const nodeId = (did) => sha256(utf8(did)).slice(0, 16);
  // mistlib's key-bound node ID (mistlib-core/src/node_identity.rs): hashes the raw key, not the DID.
  const boundNodeId = (rawKey) => 'k1' + hash(utf8('mistlib/node-id/v1\0'), rawKey).toString('hex').slice(0, 32);
  const boundNodeIdOf = (did) => boundNodeId(Buffer.from(fromBase58(did.slice(9)).subarray(2)));
  assert.equal(boundNodeId(Buffer.from([...Array(32).keys()])), 'k190341b12c3cd96df257152606395ce69'); // mistlib's own vector
  const ownsNodeId = (did, id) => id === (/^k1[0-9a-f]{32}$/.test(id) ? boundNodeIdOf(did) : nodeId(did));

  function prologue({ room, initiator, responder, purpose, sidHex }) {
    requireThat(SESSION_PURPOSES.includes(purpose), 'purpose');
    const parts = [room, initiator, responder, purpose, sidHex].map((s) => {
      requireThat(typeof s === 'string' && s.isWellFormed() && utf8(s).length >= 1 && utf8(s).length <= 512, 'field');
      const b = utf8(s), len = Buffer.alloc(2);
      len.writeUInt16BE(b.length);
      return Buffer.concat([len, b]);
    });
    requireThat(initiator !== responder, 'field');
    return Buffer.concat([utf8('mistl/peer-session'), Buffer.from([0, 1]), ...parts]);
  }
  const bindingMessage = (role, hs, label = 'mistl/peer-session/v1/binding') => Buffer.concat([utf8(`${label}|${role}`), Buffer.from([0]), hs]);
  const proof = (key, message) => utf8(JSON.stringify({ v: 1, did: key.did, sig: h.signBytes(key, message).toString('base64url') }));

  function readBinding(transport, sealed, role, peer) {
    requireThat(sealed.length <= 1040, 'size');
    const plain = transport.open(0, sealed);
    let b;
    try { b = strictParse(plain); } catch { reject('binding-shape'); }
    requireThat(exactKeys(b, ['v', 'did', 'sig']) && b.v === 1 && typeof b.did === 'string' && canonicalB64(b.sig, 64), 'binding-shape');
    requireThat(validDid(b.did), 'did');
    requireThat(h.verifyBytes(b.did, bindingMessage(role, transport.h), b.sig), 'binding-signature');
    requireThat(ownsNodeId(b.did, peer), 'node-id');
    return b.did;
  }

  function assemble(parts, plain) {
    if (plain[0] === 0) return plain.subarray(1);
    requireThat(plain[0] === 1 && plain.length >= 9, 'part');
    const id = plain.readUInt32BE(1), index = plain.readUInt16BE(5), count = plain.readUInt16BE(7), chunk = plain.subarray(9);
    requireThat(index < count && count <= 256 && chunk.length <= CHUNK, 'part');
    if (!parts.has(id)) {
      if (parts.size >= 4) parts.delete(parts.keys().next().value);
      parts.set(id, Array(count).fill(null));
    }
    const chunks = parts.get(id);
    requireThat(chunks.length === count && chunks[index] === null, 'part');
    chunks[index] = chunk;
    if (chunks.includes(null)) return null;
    parts.delete(id);
    return Buffer.concat(chunks);
  }

  function runSession(input) {
    const { receiver, room, self, peer } = input;
    const key = fixtureKey(input.dummySeedByte), fromHex = (x) => Buffer.from(x, 'hex');
    const start = (sid, purpose) => noiseXX(receiver, prologue({ room, purpose, sidHex: sid.toString('hex'),
      ...(receiver === 'initiator' ? { initiator: self, responder: peer } : { initiator: peer, responder: self }) }),
    Buffer.alloc(32, input.dummyStaticByte), Buffer.alloc(32, input.dummyEphemeralByte));
    const bind = (t) => t.seal(0, proof(key, bindingMessage(receiver, t.h)));
    let pending = null; // { sid, awaits, noise | transport }
    const sessions = [];
    let init;
    if (receiver === 'initiator') {
      const sid = fromHex(input.sidHex), noise = start(sid, input.purpose);
      init = frame(INIT, sid, Buffer.from([input.purpose.length]), utf8(input.purpose), noise.write(0)).toString('hex');
      pending = { sid, awaits: RESPONSE, noise };
    }
    const establish = (sid, transport, peerDid) => {
      sessions.push({ sid, transport, seen: new Set(), highest: 0, parts: new Map() });
      return { outcome: 'established', peerDid, handshakeHash: transport.h.toString('hex') };
    };
    const take = (sid, kind) => {
      requireThat(pending?.sid.equals(sid) && pending.awaits === kind, 'no-handshake');
      const taken = pending;
      pending = null;
      return taken;
    };
    function receive(data) {
      requireThat(data.length >= 21 && data.subarray(0, 4).equals(MAGIC) && data[4] >= INIT && data[4] <= RESET, 'frame');
      const kind = data[4], sid = data.subarray(5, 21), body = data.subarray(21);
      if (kind === INIT) {
        requireThat(body.length <= 2048, 'size');
        requireThat(body.length >= 1 && body.length >= 1 + body[0], 'frame');
        const purpose = body.subarray(1, 1 + body[0]).toString('latin1');
        requireThat(SESSION_PURPOSES.includes(purpose), 'purpose');
        requireThat(!pending?.sid.equals(sid) && !sessions.some((s) => s.sid.equals(sid)), 'repeated-sid');
        const noise = start(sid, purpose);
        noise.read(0, body.subarray(1 + body[0]));
        const reply = noise.write(1);
        pending = { sid, awaits: FINISH, noise };
        return { outcome: 'reply', frameHex: frame(RESPONSE, sid, reply).toString('hex') };
      }
      if (kind === RESPONSE) {
        const { noise } = take(sid, RESPONSE);
        noise.read(1, body);
        const message = noise.write(2), transport = noise.finish();
        pending = { sid, awaits: ACCEPT, transport };
        return { outcome: 'reply', frameHex: frame(FINISH, sid, message, bind(transport)).toString('hex') };
      }
      if (kind === FINISH) {
        requireThat(body.length <= 2048, 'size');
        requireThat(body.length >= 64, 'frame');
        const { noise } = take(sid, FINISH);
        noise.read(2, body.subarray(0, 64));
        const transport = noise.finish(), did = readBinding(transport, body.subarray(64), 'initiator', peer);
        return { ...establish(sid, transport, did), frameHex: frame(ACCEPT, sid, bind(transport)).toString('hex') };
      }
      if (kind === ACCEPT) {
        const { transport } = take(sid, ACCEPT);
        return establish(sid, transport, readBinding(transport, body, 'responder', peer));
      }
      assert.equal(kind, DATA, 'RESET has no visible result here');
      requireThat(body.length >= 8, 'frame');
      const s = sessions.find((x) => x.sid.equals(sid));
      if (!s) return { outcome: 'reset', frameHex: frame(RESET, sid).toString('hex') };
      const n = Number(body.readBigUInt64BE(0));
      requireThat(n >= 1 && !s.seen.has(n) && s.highest - n < WINDOW, 'replay');
      const plain = s.transport.open(n, body.subarray(8));
      s.seen.add(n);
      s.highest = Math.max(s.highest, n);
      const message = assemble(s.parts, plain);
      return message ? { outcome: 'message', dataHex: message.toString('hex') } : { outcome: 'partial' };
    }
    const results = input.incoming.map((x) => {
      const r = actualResult(() => receive(fromHex(x)));
      return r.accepted === false ? { outcome: 'dropped', reason: r.reason } : r;
    });
    return { accepted: sessions.length > 0 && !results.some((r) => ['dropped', 'reset'].includes(r.outcome)), ...(init ? { init } : {}), results };
  }

  function preferred({ self, peer, sessions, nowMs }) {
    requireThat(self !== peer, 'field');
    const smaller = Buffer.compare(utf8(self), utf8(peer)) < 0;
    const usable = sessions.map((s, index) => ({ ...s, index })).filter((s) => s.sends && nowMs - s.establishedMs < HOUR).reverse();
    requireThat(usable.length > 0, 'no-session');
    const rival = usable.find((s) => s.initiated === smaller && usable[0].establishedMs - s.establishedMs < 10_000);
    return { accepted: true, index: (rival ?? usable[0]).index };
  }

  function sessionVectors() {
    const A = nodeId(alice.did), B = nodeId(bob.did), C = nodeId(carol.did);
    const sid = Buffer.alloc(16, 0xab), sid2 = Buffer.alloc(16, 0xcd);
    const keysOf = (s, e) => ({ dummyStaticByte: s, dummyEphemeralByte: e });
    const ka = keysOf(0x11, 0x12), kb = keysOf(0x21, 0x22), kb2 = keysOf(0x21, 0x31);
    const raw = (s) => [Buffer.alloc(32, s.dummyStaticByte), Buffer.alloc(32, s.dummyEphemeralByte)];
    const toHex = (b) => b.toString('hex');
    // An honest run between Alice (initiator) and Bob, as seen by an outsider who knows all keys.
    function pair({ room = 'room-jp', purpose = 'ai', id = sid, initiator = A, responder = B, bobKeys = kb } = {}) {
      const pro = prologue({ room, initiator, responder, purpose, sidHex: toHex(id) });
      const i = noiseXX('initiator', pro, ...raw(ka)), r = noiseXX('responder', pro, ...raw(bobKeys));
      const m1 = i.write(0); r.read(0, m1);
      const m2 = r.write(1); i.read(1, m2);
      const m3 = i.write(2); r.read(2, m3);
      const ini = i.finish(), res = r.finish();
      assert(ini.h.equals(res.h));
      const finish = (plain = proof(alice, bindingMessage('initiator', ini.h))) => frame(FINISH, id, m3, ini.seal(0, plain));
      const accept = (plain = proof(bob, bindingMessage('responder', ini.h))) => frame(ACCEPT, id, res.seal(0, plain));
      const data = (t) => (n, plain, at = id) => {
        const nonce = Buffer.alloc(8); nonce.writeBigUInt64BE(BigInt(n));
        return frame(DATA, at, nonce, t.seal(n, plain));
      };
      return { h: ini.h, init: frame(INIT, id, Buffer.from([purpose.length]), utf8(purpose), m1), response: frame(RESPONSE, id, m2),
        finish, accept, fromAlice: data(ini), fromBob: data(res), sealAlice: ini.seal, m3 };
    }
    const rows = [];
    const bobSide = (incoming, extra = {}) => ({ receiver: 'responder', room: 'room-jp', self: B, peer: A, dummySeedByte: 3, ...kb, incoming: incoming.map(toHex), ...extra });
    const aliceSide = (incoming, extra = {}) => ({ receiver: 'initiator', room: 'room-jp', self: A, peer: B, purpose: 'ai', sidHex: toHex(sid), dummySeedByte: 1, ...ka, incoming: incoming.map(toHex), ...extra });
    const add = (id, input, want) => {
      const expected = runSession(input);
      assert.deepEqual(expected.results.map((r) => r.reason ?? r.outcome), want, id);
      rows.push({ id, kind: 'session', input, expected });
    };
    const whole = (text) => Buffer.concat([Buffer.from([0]), utf8(text)]);
    const part = (id, index, count, chunk) => {
      const head = Buffer.alloc(9); head[0] = 1; head.writeUInt32BE(id, 1); head.writeUInt16BE(index, 5); head.writeUInt16BE(count, 7);
      return Buffer.concat([head, chunk]);
    };
    const flip = (b, i = b.length - 1) => { const c = Buffer.from(b); c[i] ^= 1; return c; };
    const p = pair(), up = [p.init, p.finish()], ok = ['reply', 'established'];
    const d1 = p.fromAlice(1, whole('こんにちは')), d2 = p.fromAlice(2, whole(''));

    add('responder', bobSide([...up, d1, d2]), [...ok, 'message', 'message']);
    add('initiator', aliceSide([p.response, p.accept(), p.fromBob(1, whole('pong'))]), [...ok, 'message']);
    const t = pair({ room: '部屋', purpose: 'tunnel' });
    add('other-purpose-and-room', bobSide([t.init, t.finish()], { room: '部屋' }), ok);
    add('missing-binding', bobSide([p.init]), ['reply']);
    add('data-before-binding', bobSide([p.init, d1, p.finish()]), ['reply', 'reset', 'established']);

    // A transcript carried to another room, peer, purpose or session id.
    add('other-room-initiator', aliceSide([p.response], { room: 'room-us' }), ['handshake']);
    add('other-room-responder', bobSide(up, { room: 'room-us' }), ['reply', 'handshake']);
    add('other-responder', bobSide(up, { self: C, dummySeedByte: 5 }), ['reply', 'handshake']);
    add('other-initiator', bobSide(up, { peer: C }), ['reply', 'handshake']);
    add('other-purpose-initiator', aliceSide([p.response], { purpose: 'tunnel' }), ['handshake']);
    const asTunnel = frame(INIT, sid, Buffer.from([6]), utf8('tunnel'), p.init.subarray(21 + 3));
    add('other-purpose-responder', bobSide([asTunnel, p.finish()]), ['reply', 'handshake']);
    // chat, profile and sync: each works on its own and never stands in for another purpose.
    const relabel = (f, from, to) => frame(INIT, sid, Buffer.from([to.length]), utf8(to), f.subarray(21 + 1 + from.length));
    for (const [purpose, wrong] of [['chat', ['profile', 'ai']], ['profile', ['chat', 'capability']], ['sync', ['chat', 'escrow']]]) {
      const q = pair({ purpose });
      add(`${purpose}-responder`, bobSide([q.init, q.finish(), q.fromAlice(1, whole('こんにちは'))]), [...ok, 'message']);
      add(`${purpose}-initiator`, aliceSide([q.response, q.accept(), q.fromBob(1, whole('pong'))], { purpose }), [...ok, 'message']);
      for (const to of wrong) {
        add(`${purpose}-as-${to}-responder`, bobSide([relabel(q.init, purpose, to), q.finish()]), ['reply', 'handshake']);
        add(`${purpose}-as-${to}-initiator`, aliceSide([q.response], { purpose: to }), ['handshake']);
      }
    }
    const moved = (f, id) => { const c = Buffer.from(f); id.copy(c, 5); return c; };
    add('other-session-id', bobSide([moved(p.init, sid2), moved(p.finish(), sid2)]), ['reply', 'handshake']);

    add('replayed-handshake-to-new-session', bobSide(up, { dummyEphemeralByte: kb2.dummyEphemeralByte }), ['reply', 'handshake']);
    add('replayed-init-while-pending', bobSide([p.init, p.init, p.finish()]), ['reply', 'repeated-sid', 'established']);
    add('replayed-frames-after-established', bobSide([...up, ...up, d1]), [...ok, 'repeated-sid', 'no-handshake', 'message']);
    add('replayed-response', aliceSide([p.response, p.response, p.accept()]), ['reply', 'no-handshake', 'established']);
    add('accept-before-response', aliceSide([p.accept(), p.response, p.accept()]), ['no-handshake', 'reply', 'established']);
    add('modified-response', aliceSide([flip(p.response), p.response]), ['handshake', 'no-handshake']);
    add('modified-finish', bobSide([p.init, flip(p.finish(), 21), p.finish()]), ['reply', 'handshake', 'no-handshake']);
    add('modified-binding', bobSide([p.init, flip(p.finish())]), ['reply', 'decrypt']);
    add('short-init', bobSide([p.init.subarray(0, -1)]), ['handshake']);
    add('truncated-finish', bobSide([p.init, p.finish().subarray(0, 21 + 63), p.finish()]), ['reply', 'frame', 'established']);
    add('oversize-init', bobSide([frame(INIT, sid, Buffer.alloc(2049, 2))]), ['size']);
    add('oversize-finish', bobSide([p.init, frame(FINISH, sid, Buffer.alloc(2049)), p.finish()]), ['reply', 'size', 'established']);
    const named = (purpose) => frame(INIT, sid, Buffer.from([purpose.length]), utf8(purpose), p.init.subarray(24));
    add('unknown-purpose', bobSide([named('admin'), named('file-sign'), named('')]), ['purpose', 'purpose', 'purpose']);
    add('malformed-frames', bobSide([EMPTY, utf8('{}'), MAGIC, flip(p.init, 3), frame(7, sid), frame(INIT, sid), frame(INIT, sid, Buffer.from([9, 0x61]))]), Array(7).fill('frame'));

    const badBinding = (id, plain, want) => add(id, bobSide([p.init, p.finish(plain)]), ['reply', want]);
    const b64 = (b) => b.toString('base64url');
    badBinding('binding-for-other-role', proof(alice, bindingMessage('responder', p.h)), 'binding-signature');
    badBinding('binding-from-other-session', proof(alice, bindingMessage('initiator', pair({ bobKeys: kb2 }).h)), 'binding-signature');
    badBinding('binding-with-mcp-label', proof(alice, bindingMessage('initiator', p.h, 'mist-mcp/secure-channel/v1/binding')), 'binding-signature');
    badBinding('binding-claims-other-did', utf8(JSON.stringify({ ...JSON.parse(proof(stranger, bindingMessage('initiator', p.h))), did: alice.did })), 'binding-signature');
    badBinding('binding-did-of-other-node', proof(stranger, bindingMessage('initiator', p.h)), 'node-id');
    badBinding('binding-weak-did', utf8(JSON.stringify({ v: 1, did: weakDid, sig: b64(Buffer.from([1, ...Array(63).fill(0)])) })), 'did');
    badBinding('binding-extra-field', utf8(JSON.stringify({ ...JSON.parse(proof(alice, bindingMessage('initiator', p.h))), x: 1 })), 'binding-shape');
    badBinding('binding-duplicate-key', utf8(proof(alice, bindingMessage('initiator', p.h)).toString().replace('{', '{"v":1,')), 'binding-shape');
    badBinding('binding-unknown-version', utf8(JSON.stringify({ ...JSON.parse(proof(alice, bindingMessage('initiator', p.h))), v: 2 })), 'binding-shape');
    badBinding('binding-short-signature', utf8(JSON.stringify({ v: 1, did: alice.did, sig: b64(Buffer.alloc(63)) })), 'binding-shape');
    badBinding('oversize-binding', Buffer.alloc(1025, 0x20), 'size');

    // Key-bound node IDs. The handshake itself is honest; only the claimed ID differs.
    const AK = boundNodeIdOf(alice.did), BK = boundNodeIdOf(bob.did);
    const claim = (id, initiator, want) => {
      const c = pair({ initiator });
      add(id, bobSide([c.init, c.finish()], { peer: initiator }), ['reply', want]);
    };
    claim('bound-node-initiator', AK, 'established');
    const mixed = pair({ responder: BK }), bound = pair({ initiator: AK, responder: BK });
    add('bound-node-responder', aliceSide([mixed.response, mixed.accept()], { peer: BK }), ok);
    add('bound-node-both', aliceSide([bound.response, bound.accept()], { self: AK, peer: BK }), ok);
    claim('bound-node-of-other-key', boundNodeIdOf(stranger.did), 'node-id');
    const other = pair({ responder: boundNodeIdOf(stranger.did) });
    add('bound-node-of-other-key-responder', aliceSide([other.response, other.accept()], { peer: boundNodeIdOf(stranger.did) }), ['reply', 'node-id']);
    claim('bound-node-hashed-from-did', 'k1' + sha256(utf8(alice.did)).slice(0, 32), 'node-id');
    claim('bound-node-uppercase', 'k1' + AK.slice(2).toUpperCase(), 'node-id');
    claim('bound-node-truncated', AK.slice(0, -1), 'node-id');
    claim('bound-node-without-prefix', AK.slice(2), 'node-id');
    claim('bound-node-prefix-on-short-id', 'k1' + A, 'node-id');

    add('reflected-binding', aliceSide([p.response, frame(ACCEPT, sid, p.finish().subarray(21 + 64))]), ['reply', 'decrypt']);

    const later = (id, frames, want) => add(id, bobSide([...up, ...frames]), [...ok, ...want]);
    later('replayed-record', [d1, d1, d2], ['message', 'replay', 'message']);
    later('reordered-records', [d2, d1], ['message', 'message']);
    later('modified-record-keeps-session', [flip(d1), d1], ['decrypt', 'message']);
    later('record-with-other-number', [Buffer.concat([d1.subarray(0, 28), Buffer.from([2]), d1.subarray(29)]), d1], ['decrypt', 'message']);
    later('binding-number-reused', [p.fromAlice(0, whole('x'))], ['replay']);
    later('replay-window', [p.fromAlice(3000, whole('new')), p.fromAlice(953, whole('inside')), p.fromAlice(952, whole('outside'))], ['message', 'message', 'replay']);
    later('truncated-record', [frame(DATA, sid, Buffer.alloc(7))], ['frame']);
    later('record-from-other-session', [moved(pair({ bobKeys: kb2 }).fromAlice(1, whole('old')), sid)], ['decrypt']);
    later('unknown-session', [moved(d1, sid2), d1], ['reset', 'message']);
    later('reflected-record', [p.fromBob(1, whole('mine'))], ['decrypt']);
    const chunk = Buffer.from('ab'), n = (i, ...x) => p.fromAlice(i, part(...x));
    later('parts-in-any-order', [n(1, 7, 1, 2, utf8('界')), n(2, 7, 0, 2, utf8('世'))], ['partial', 'message']);
    later('part-index-out-of-range', [n(1, 7, 2, 2, chunk)], ['part']);
    later('part-count-changes', [n(1, 7, 0, 2, chunk), n(2, 7, 1, 3, chunk)], ['partial', 'part']);
    later('part-repeated-index', [n(1, 7, 0, 2, chunk), n(2, 7, 0, 2, chunk), n(3, 7, 1, 2, chunk)], ['partial', 'part', 'message']);
    later('part-too-many', [n(1, 7, 0, 257, chunk)], ['part']);
    later('part-truncated', [p.fromAlice(1, Buffer.from([1, 0, 0]))], ['part']);
    later('fifth-message-drops-oldest', [...[1, 2, 3, 4, 5].map((i) => n(i, i, 0, 2, chunk)), n(6, 1, 1, 2, chunk), n(7, 5, 1, 2, chunk)], [...Array(6).fill('partial'), 'message']);
    later('unknown-form', [p.fromAlice(1, Buffer.from([2])), p.fromAlice(2, EMPTY)], ['part', 'part']);

    const pro = (id, change, want = 'ok') => {
      const input = { room: 'room-jp', initiator: A, responder: B, purpose: 'ai', sidHex: toHex(sid), ...change };
      const expected = actualResult(() => ({ accepted: true, prologueHex: toHex(prologue(input)) }));
      assert.equal(expected.accepted ? 'ok' : expected.reason, want, id);
      rows.push({ id, kind: 'prologue', input, expected });
    };
    pro('prologue', {});
    pro('prologue-utf8', { purpose: 'escrow', room: '部屋😀' });
    pro('prologue-sync', { purpose: 'sync' });
    pro('prologue-512-bytes', { room: 'a'.repeat(512) });
    pro('prologue-513-bytes', { room: 'a'.repeat(513) }, 'field');
    pro('prologue-empty-room', { room: '' }, 'field');
    pro('prologue-same-node', { responder: A }, 'field');
    pro('prologue-unknown-purpose', { purpose: 'admin' }, 'purpose');

    const pick = (id, self, peer, sessions, want, nowMs = 60_000) => {
      const input = { self, peer, nowMs, sessions: sessions.map(([initiated, establishedMs, sends = true]) => ({ initiated, establishedMs, sends })) };
      const expected = actualResult(() => preferred(input));
      assert.equal(expected.reason ?? expected.index, want, id);
      rows.push({ id, kind: 'preferred', input, expected });
    };
    const [low, high] = [A, B].sort();
    pick('simultaneous-smaller-node', low, high, [[true, 0], [false, 9_999]], 0);
    pick('simultaneous-larger-node', high, low, [[false, 0], [true, 9_999]], 0);
    pick('not-simultaneous', low, high, [[true, 0], [false, 10_000]], 1);
    pick('newest-by-smaller-node', low, high, [[false, 0], [true, 1]], 1);
    pick('renewed-session', low, high, [[true, 0], [true, 30_000]], 1);
    pick('stopped-session', low, high, [[true, 0], [true, 30_000, false]], 0);
    pick('expired-session', low, high, [[true, 0]], 'no-session', HOUR);
    pick('almost-expired-session', low, high, [[true, 0]], 0, HOUR - 1);

    check(rows, (c) => ({ session: runSession, preferred, prologue: (x) => ({ accepted: true, prologueHex: toHex(prologue(x)) }) })[c.kind](c.input));
    return { spec: 'mistl peer session v1', status: 'final', note: NOTE, keys, pattern: 'Noise_XX_25519_ChaChaPoly_SHA256', cases: rows };
  }

  // ---------------------------------------------------------------- pairing
  // Room, code and MAC: docs/data-contracts/docs/did-delegation.md. The labels keep their v1 name.
  const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  function derivePairing(code) {
    const normalized = [...code.toUpperCase().replace(/[IL]/g, '1').replace(/O/g, '0')].filter((c) => ALPHABET.includes(c)).join('');
    requireThat(normalized.length === 16, 'code');
    return { normalized, roomId: `tc-did-pair-${sha256(utf8(`tc-did-pair-v1|room|${normalized}`)).slice(0, 32)}` };
  }
  const pairingMac = (code, message) => createHmac('sha256', Buffer.from(sha256(utf8(`tc-did-pair-v1|mac|${derivePairing(code).normalized}`)), 'hex'))
    .update(canonical(without(message, 'mac'))).digest('base64url');
  const sealPair = (code, message) => canonical({ ...message, mac: pairingMac(code, message) });

  function openPairing(input, types) {
    let m;
    try { m = JSON.parse(input); } catch { reject('message'); }
    requireThat(object(m) && m.v === 2 && types.includes(m.type) && typeof m.mac === 'string', 'message');
    return m;
  }
  function readPairRequest({ code, message }) {
    const m = openPairing(message, ['tc-did-pair:request']);
    requireThat(m.mac === pairingMac(code, m), 'mac');
    requireThat(validDid(m.leaf) && hex(m.nonce, 32) && typeof m.app === 'string' && Array.isArray(m.use) && m.use.length >= 1 &&
      m.use.length <= 16 && m.use.every((u) => typeof u === 'string') && new Set(m.use).size === m.use.length, 'schema');
    return { accepted: true, leaf: m.leaf, app: m.app, use: m.use };
  }
  function readPairResponse({ code, message, leaf, nonce, use, now }) {
    const m = openPairing(message, ['tc-did-pair:response', 'tc-did-pair:error']);
    requireThat(m.nonce === nonce, 'nonce');
    requireThat(m.mac === pairingMac(code, m), 'mac');
    if (m.type === 'tc-did-pair:error') return { accepted: true, error: m.code };
    requireThat(Array.isArray(m.grants) && m.grants.length >= 1 && m.grants.length <= use.length, 'grants');
    const seen = new Set();
    for (const item of m.grants) {
      const links = object(item) ? actualResult(() => parseGrant(utf8(canonical(item)))) : [];
      const [g] = Array.isArray(links) ? links : [];
      requireThat(g && links.length === 1 && g.rel === 'device' && g.aud === leaf && g.iss === m.grants[0].iss && use.includes(g.use) &&
        !seen.has(g.use) && now >= g.nbf - 2 * MIN && now < g.exp && checkSignature(g.iss, grantSigning(g), g.sig), 'grants');
      seen.add(g.use);
    }
    return { accepted: true, root: m.grants[0].iss, use: [...seen] };
  }

  function pairingVectors() {
    const code = '0123456789ABCDEF', other = '0123456789ABCDEG', nonce = gid(0x5a), now = T0 + HOUR;
    const rows = [];
    const run = { derive: (x) => ({ accepted: true, ...derivePairing(x.code) }), request: readPairRequest, response: readPairResponse };
    const add = (kind, id, input, want = 'ok') => {
      const expected = actualResult(() => run[kind](input));
      assert.equal(expected.accepted ? 'ok' : expected.reason, want, id);
      rows.push({ id, kind, input, expected });
    };
    add('derive', 'code', { code });
    add('derive', 'code-as-typed', { code: ' o123-4567_89ab-cdef ' });
    add('derive', 'code-look-alikes', { code: 'OIL3-4567-89AB-CDEF' });
    add('derive', 'code-too-short', { code: code.slice(1) }, 'code');
    add('derive', 'code-too-long', { code: code + '0' }, 'code');

    const request = { v: 2, type: 'tc-did-pair:request', leaf: alicePhone.did, nonce, app: 'tc-example', use: ['chat', 'profile', 'ai', 'escrow'] };
    const ask = (id, fields, want, message = sealPair(code, { ...request, ...fields })) => add('request', id, { code, message }, want);
    ask('request', {});
    ask('request-other-key-order', {}, 'ok', JSON.stringify({ ...request, mac: pairingMac(code, request) }, null, 2));
    ask('request-heavy-purpose', { use: ['tunnel'] });
    ask('request-unknown-purpose', { use: ['chat', 'future'] });
    ask('request-unknown-field-is-in-mac', { extra: { Z: 1, a: 'é' } });
    ask('request-unknown-field-added-later', {}, 'mac', canonical({ ...request, mac: pairingMac(code, request), extra: 1 }));
    ask('request-other-code', {}, 'mac', sealPair(other, request));
    ask('request-modified-leaf', {}, 'mac', canonical({ ...request, leaf: stranger.did, mac: pairingMac(code, request) }));
    ask('request-without-mac', {}, 'message', canonical(request));
    ask('request-version-1', { v: 1 }, 'message');
    ask('request-is-response', { type: 'tc-did-pair:response' }, 'message');
    ask('request-not-json', {}, 'message', '{');
    ask('request-weak-leaf', { leaf: weakDid }, 'schema');
    ask('request-uppercase-nonce', { nonce: nonce.toUpperCase() }, 'schema');
    ask('request-no-purpose', { use: [] }, 'schema');
    ask('request-repeated-purpose', { use: ['chat', 'chat'] }, 'schema');
    const { use: _use, ...withoutUse } = request;
    ask('request-without-purposes', {}, 'schema', sealPair(code, withoutUse));

    const profile = { id: gid(0x11), use: 'profile', act: ['publish'] };
    const g = (f, key = alice, aud = alicePhone) => grant(key, aud, f);
    const wait = { code, leaf: alicePhone.did, nonce, use: request.use, now };
    const response = (grants) => ({ v: 2, type: 'tc-did-pair:response', nonce, grants });
    const take = (id, grants, want, ctx = {}, message = sealPair(code, response(grants))) => add('response', id, { ...wait, message, ...ctx }, want);
    take('response', [g(), g(profile)]);
    take('response-other-key-order', [g()], 'ok', {}, JSON.stringify({ ...response([g()]), mac: pairingMac(code, response([g()])) }, null, 2));
    take('response-start-skew-limit', [g()], 'ok', { now: T0 - 2 * MIN });
    take('response-before-start', [g()], 'grants', { now: T0 - 2 * MIN - 1 });
    take('response-last-millisecond', [g()], 'ok', { now: T0 + 7 * DAY - 1 });
    take('response-expired', [g()], 'grants', { now: T0 + 7 * DAY });
    take('response-no-grant', [], 'grants');
    take('response-purpose-not-requested', [g()], 'grants', { use: ['ai'] });
    take('response-more-than-requested', [g(), g(profile)], 'grants', { use: ['chat'] });
    take('response-purpose-twice', [g(), g({ id: gid(0x12), res: 'room-jp' })], 'grants');
    take('response-two-issuers', [g(), g(profile, bob)], 'grants');
    take('response-one-bad-grant-refuses-all', [g(), { ...g(profile), res: 'room-jp' }], 'grants');
    take('response-other-leaf', [g({}, alice, bobLaptop)], 'grants');
    take('response-guest', [g({ rel: 'guest', use: 'ai', act: ['infer'] })], 'grants');
    const viaGuest = grant(bob, bobLaptop, { rel: 'device', use: 'ai', act: ['infer'], par: grant(alice, bob, { rel: 'guest', use: 'ai', act: ['infer'] }) });
    take('response-with-parent', [viaGuest], 'grants', { leaf: bobLaptop.did });
    take('response-grant-as-text', [canonical(g())], 'grants');
    const v1 = { v: 1, root: alice.did, leaf: alicePhone.did, iat: iso(T0), exp: iso(T0 + 60 * DAY) };
    const delegation = { ...v1, sig: signText(alice, canonical(v1)) };
    take('response-delegation-v1-as-grant', [delegation], 'grants');
    take('response-delegation-v1', [], 'grants', {}, sealPair(code, { v: 2, type: 'tc-did-pair:response', nonce, delegation }));
    take('response-version-1', [], 'message', {}, sealPair(code, { v: 1, type: 'tc-did-pair:response', nonce, delegation }));
    take('response-other-nonce', [g()], 'nonce', { nonce: gid(0x5b) });
    take('response-other-code', [g()], 'mac', {}, sealPair(other, response([g()])));
    take('response-modified-grants', [], 'mac', {}, canonical({ ...response([g(profile)]), mac: pairingMac(code, response([g()])) }));
    const refused = (c) => ({ v: 2, type: 'tc-did-pair:error', nonce, code: c, message: 'No.' });
    take('error', [], 'ok', {}, sealPair(code, refused('rejected')));
    take('error-other-code', [], 'mac', {}, sealPair(other, refused('rejected')));
    take('error-version-1', [], 'message', {}, sealPair(code, { ...refused('rejected'), v: 1 }));
    check(rows, (c) => run[c.kind](c.input));
    return { spec: 'tc-did-pair v2 (draft)', status: 'draft', note: NOTE, keys, cases: rows };
  }

  // ----------------------------------------------------- capability messages
  const MESSAGE_FIELDS = { have: 'states', want: 'roots', state: 'records', grant: 'grants' };
  function parseMessage(raw) {
    requireThat(raw.length <= 512 * 1024, 'size');
    const m = strictParse(raw);
    requireThat(object(m) && m.t === 'mist-auth' && m.v === 1 && typeof m.type === 'string' && own(MESSAGE_FIELDS, m.type), 'schema');
    const field = MESSAGE_FIELDS[m.type], list = m[field];
    const max = ['have', 'want'].includes(m.type) ? 64 : 8;
    const valid = { want: validDid, state: (x) => typeof x === 'string', grant: (x) => typeof x === 'string',
      have: (x) => exactKeys(x, ['root', 'seq', 'digest', 'conflict']) && validDid(x.root) && uint(x.seq) && hex(x.digest, 64) &&
        Array.isArray(x.conflict) && x.conflict.length <= 2 && x.conflict.every((d) => hex(d, 64)) }[m.type];
    requireThat(exactKeys(m, ['t', 'v', 'type', field]) && Array.isArray(list) && list.length <= max && list.every(valid), 'schema');
    return { type: m.type, list };
  }

  /** What to send about a root: the latest, both sides of the first conflict, older ones with otherwise missing revocations. */
  function recordsToShare(s) {
    const ids = (r) => [...r.revoked.devices.map((d) => d.did), ...r.revoked.grants.map((x) => x.id)];
    const covered = new Set(ids(s.latest));
    const older = [...s.records.values()].sort((a, b) => b.seq - a.seq).filter((r) => {
      const missing = ids(r).filter((id) => !covered.has(id));
      missing.forEach((id) => covered.add(id));
      return missing.length > 0;
    });
    return [...new Set([s.latest, ...s.evidence, ...older].map((r) => r.digest))].sort();
  }

  /** `sends` lists record digests; `opens` is the have and want sent when a session starts. */
  function runExchange({ knownRoots, sharedRoots, now, records, message }) {
    const store = newStore(knownRoots);
    for (const record of records) merge(store, utf8(record), now);
    const held = (root) => store.roots.get(root);
    if (message === null) {
      return { accepted: true, have: sharedRoots.filter(held).map((root) => ({ root, seq: held(root).latest.seq, digest: held(root).latest.digest,
        conflict: held(root).evidence.map((r) => r.digest).sort() })), want: sharedRoots.filter((root) => !held(root)) };
    }
    const m = parseMessage(utf8(message));
    const want = [], sends = {};
    const send = (root) => { sends[root] = recordsToShare(held(root)); };
    if (m.type === 'want') for (const root of m.list) if (sharedRoots.includes(root) && held(root)) send(root);
    if (m.type === 'have') {
      for (const x of m.list) {
        if (!sharedRoots.includes(x.root)) continue;
        const s = held(x.root), has = (d) => [...s.records.values(), ...s.evidence].some((r) => r.digest === d) || s.conflicts.has(d);
        if (!s || (x.seq >= s.latest.seq && !has(x.digest)) || (!s.conflict && x.conflict.some((d) => !has(d)))) want.push(x.root);
        if (s && (s.latest.seq > x.seq || (s.conflict && x.conflict.length === 0) ||
          (s.latest.seq === x.seq && s.latest.digest !== x.digest && !x.conflict.includes(s.latest.digest)))) send(x.root);
      }
    }
    return { accepted: true, want: want.sort(), sends };
  }

  /** Records of the root that `peer` took over, sent without being asked. */
  function runTakeover({ knownRoots, now, records, peer }) {
    const store = newStore(knownRoots);
    for (const record of records) merge(store, utf8(record), now);
    const roots = [...store.roots.keys()].filter((root) => succession(store, root).successors.includes(peer));
    return { accepted: true, sends: Object.fromEntries(roots.map((root) => [root, recordsToShare(store.roots.get(root))])) };
  }
  function parseReopen(raw) {
    requireThat(raw.length <= 1024, 'size');
    const m = strictParse(raw);
    requireThat(object(m) && m.t === 'mist-reopen' && m.v === 1 && m.use === 'tunnel', 'schema');
    const base = ['t', 'v', 'type', 'use'];
    if (m.type === 'request' && exactKeys(m, base)) return { accepted: true, type: m.type };
    requireThat(m.type === 'result' && exactKeys(m, [...base, 'state']) && ['pending', 'denied', 'unavailable'].includes(m.state), 'schema');
    return { accepted: true, type: m.type, state: m.state };
  }

  function messageVectors() {
    const rows = [];
    const run = { takeover: runTakeover, reopen: (x) => parseReopen(utf8(x.message.padEnd(x.padTo ?? 0))),  parse: (x) => { const { type, list } = parseMessage(utf8(x.message.padEnd(x.padTo ?? 0))); return { accepted: true, type, count: list.length }; }, exchange: runExchange };
    const add = (kind, id, input, want) => {
      const expected = actualResult(() => run[kind](input));
      if (typeof want === 'string') assert.equal(expected.accepted ? 'ok' : expected.reason, want, id);
      else assert.deepEqual({ ...expected, accepted: undefined }, { ...want, accepted: undefined }, id);
      rows.push({ id, kind, input, expected });
    };
    const msg = (type, list, extra = {}) => canonical({ t: 'mist-auth', v: 1, type, [MESSAGE_FIELDS[type]]: list, ...extra });
    const parse = (id, message, want = 'ok', fields = {}) => add('parse', id, { message, ...fields }, want);
    const entry = (r, conflict = []) => ({ root: r.root, seq: r.seq, digest: digestOf(r), conflict });
    const did = (n) => fixtureKey(n).did;
    parse('have', msg('have', [entry(s2), entry(state(bob))]));
    parse('have-nothing', msg('have', []));
    parse('have-conflict', msg('have', [entry(s2, [digestOf(s2), digestOf(s2b)])]));
    parse('want', msg('want', [alice.did]));
    parse('state', msg('state', [canonical(s1)]));
    parse('grant', msg('grant', [canonical(grant(alice, alicePhone))]));
    parse('unreadable-item-does-not-refuse-the-message', msg('grant', ['{', canonical(grant(alice, alicePhone))]));
    parse('noncanonical-message', JSON.stringify(JSON.parse(msg('want', [alice.did])), null, 2));
    parse('want-64', msg('want', Array.from({ length: 64 }, (_, i) => did(i + 1))));
    parse('want-65', msg('want', Array.from({ length: 65 }, (_, i) => did(i + 1))), 'schema');
    parse('grants-9', msg('grant', Array(9).fill('{}')), 'schema');
    parse('records-9', msg('state', Array(9).fill('{}')), 'schema');
    parse('grant-as-object', msg('grant', [grant(alice, alicePhone)]), 'schema');
    parse('record-as-object', msg('state', [s1]), 'schema');
    parse('other-tag', msg('want', [], { t: 'mistl-cap-present-v1' }), 'schema');
    parse('unknown-version', msg('want', [], { v: 2 }), 'schema');
    parse('unknown-type', canonical({ t: 'mist-auth', v: 1, type: 'delete', roots: [] }), 'schema');
    parse('inherited-name-as-type', canonical({ t: 'mist-auth', v: 1, type: 'constructor', roots: [] }), 'schema');
    parse('unknown-field', msg('want', [], { note: 'x' }), 'schema');
    parse('field-of-other-type', canonical({ t: 'mist-auth', v: 1, type: 'want', states: [] }), 'schema');
    parse('weak-root', msg('want', [weakDid]), 'schema');
    parse('have-without-conflict-field', msg('have', [without(entry(s1), 'conflict')]), 'schema');
    parse('have-three-conflicts', msg('have', [entry(s1, [s1, s2, s2b].map(digestOf))]), 'schema');
    parse('have-uppercase-digest', msg('have', [{ ...entry(s1), digest: digestOf(s1).toUpperCase() }]), 'schema');
    parse('duplicate-key', msg('want', []).replace('{', '{"v":1,'), 'duplicate-key');
    parse('not-an-object', '[]', 'schema');
    parse('message-512-kib', msg('want', []), 'ok', { padTo: 512 * 1024 });
    parse('message-over-512-kib', msg('want', []), 'size', { padTo: 512 * 1024 + 1 });

    const now = T0 + 6 * HOUR, b1 = state(bob), all = [alice.did, bob.did];
    const ex = (id, records, message, want, shared = [alice.did]) => add('exchange', id,
      { knownRoots: all, sharedRoots: shared, now, records: records.map(canonical), message }, want);
    const have = (...list) => msg('have', list);
    const sent = (...list) => ({ [list[0].root]: list.map(digestOf).sort() });
    const pairOf = (a, b) => [digestOf(a), digestOf(b)].sort();
    ex('open', [s1, s2], null, { have: [entry(s2)], want: [bob.did] }, all);
    ex('open-with-conflict', [s2, s2b], null, { have: [entry(s2, pairOf(s2, s2b))], want: [] });
    ex('open-does-not-name-other-roots', [s1, b1], null, { have: [entry(s1)], want: [] });
    ex('peer-has-the-same', [s2], have(entry(s2)), { want: [], sends: {} });
    ex('peer-is-ahead', [s1], have(entry(s2)), { want: [alice.did], sends: {} });
    ex('peer-is-behind', [s1, s2], have(entry(s1)), { want: [], sends: sent(s2) });
    ex('unknown-to-me', [], have(entry(s1)), { want: [alice.did], sends: {} });
    ex('same-number-other-digest', [s2], have(entry(s2b)), { want: [alice.did], sends: sent(s2) });
    ex('peer-saw-a-conflict', [s2], have(entry(s2, pairOf(s2, s2b))), { want: [alice.did], sends: {} });
    ex('peer-missed-a-conflict', [s2, s2b], have(entry(s2)), { want: [], sends: sent(s2, s2b) });
    ex('both-saw-the-conflict', [s2, s2b], have(entry(s2b, pairOf(s2, s2b))), { want: [], sends: {} });
    ex('root-not-shared-in-have', [s2, b1], have(entry(s1), entry(b1)), { want: [], sends: sent(s2) });
    ex('unknown-root-not-shared-in-have', [], have(entry(b1)), { want: [], sends: {} });
    ex('want-held', [s1, s2], msg('want', [alice.did]), { want: [], sends: sent(s2) });
    ex('want-not-held', [], msg('want', [alice.did]), { want: [], sends: {} });
    ex('want-not-shared', [b1], msg('want', [bob.did]), { want: [], sends: {} });
    ex('want-with-conflict', [s1, s2, s2b], msg('want', [alice.did]), { want: [], sends: sent(s2, s2b) });
    ex('want-with-forgotten-revocation', [s1, s2, s3], msg('want', [alice.did]), { want: [], sends: sent(s3, s2) });
    ex('repeated-want', [s1], msg('want', [alice.did, alice.did]), { want: [], sends: sent(s1) });

    const take = (id, records, want, peer = aliceNext, known = [alice.did]) => add('takeover', id,
      { knownRoots: known, now, records: records.map(canonical), peer: peer.did }, { sends: want });
    const claim = (key, root) => state(key, { pred: { root: root.did, at: T0 } });
    take('successor-gets-the-old-records', [s2, successor], sent(s2));
    take('successor-gets-older-revocations', [s1, s2, s3, successor], sent(s3, s2));
    take('successor-gets-both-sides-of-a-conflict', [s2, s2b, successor], sent(s2, s2b));
    const branch = state(alice, { next: nextHash(stranger.did) }), twoClaims = [s1, branch, successor, claim(stranger, alice)];
    take('one-of-two-successors', twoClaims, sent(s1, branch), stranger, [alice.did, aliceNext.did, stranger.did]);
    take('committed-key-without-its-record', [s1], {});
    take('successor-record-relayed-by-another', [s2, successor], {}, bob);
    take('old-root-gets-nothing-this-way', [s2, successor], {}, alice);
    take('claim-without-commitment', [b1, claim(aliceNext, bob)], {}, aliceNext, [bob.did, aliceNext.did]);
    take('claim-by-another-key', [s1, claim(stranger, alice)], {}, stranger, [alice.did, stranger.did]);
    take('old-root-unknown', [successor], {}, aliceNext, [aliceNext.did]);

    const reopen = (id, fields, want = 'ok', extra = {}) => add('reopen', id,
      { message: typeof fields === 'string' ? fields : canonical({ t: 'mist-reopen', v: 1, use: 'tunnel', ...fields }), ...extra }, want);
    const ask = { type: 'request' };
    reopen('reopen-request', ask);
    for (const s of ['pending', 'denied', 'unavailable']) reopen(`reopen-${s}`, { type: 'result', state: s });
    reopen('reopen-unknown-state', { type: 'result', state: 'approved' }, 'schema');
    reopen('reopen-result-without-state', { type: 'result' }, 'schema');
    reopen('reopen-request-with-state', { ...ask, state: 'pending' }, 'schema');
    reopen('reopen-other-use', { ...ask, use: 'agreement' }, 'schema');
    reopen('reopen-without-use', canonical({ t: 'mist-reopen', v: 1, type: 'request' }), 'schema');
    reopen('reopen-request-names-a-device', { ...ask, did: alicePhone.did }, 'schema');
    reopen('reopen-unknown-type', { type: 'approve' }, 'schema');
    reopen('reopen-unknown-version', { ...ask, v: 2 }, 'schema');
    reopen('reopen-other-tag', { ...ask, t: 'mist-auth' }, 'schema');
    reopen('reopen-duplicate-key', canonical({ t: 'mist-reopen', v: 1, use: 'tunnel', ...ask }).replace('{', '{"v":1,'), 'duplicate-key');
    reopen('reopen-not-an-object', '[]', 'schema');
    reopen('reopen-1024-bytes', ask, 'ok', { padTo: 1024 });
    reopen('reopen-over-1024-bytes', ask, 'size', { padTo: 1025 });
    check(rows, (c) => run[c.kind](c.input));
    return { spec: 'mist-auth v1 (draft)', status: 'draft', note: NOTE, keys, cases: rows };
  }

  // ------------------------------------------------------------ vault codes
  const VAULT_FIELDS = { hello: ['at', 'code'], check: ['room', 'slots'], moved: ['room', 'slots'], host: ['rooms'],
    codes: ['at', 'code', 'previous'], heads: ['room', 'heads'], hosted: ['rooms'] };
  const vaultCode = (c) => typeof c === 'string' && /^tcv1-[a-z2-7]{25}[aeimquy4]$/.test(c);
  const vaultRoom = (r) => typeof r === 'string' && r.startsWith('tce-') && hex(r.slice(4), 24);
  function parseVault(raw) {
    requireThat(raw.length <= 16 * 1024, 'size');
    const m = strictParse(raw);
    requireThat(object(m) && m.t === 'mist-vault' && m.v === 1 && typeof m.type === 'string' && own(VAULT_FIELDS, m.type) &&
      exactKeys(m, ['t', 'v', 'type', ...VAULT_FIELDS[m.type]]), 'schema');
    const distinct = (l) => new Set(l).size === l.length;
    const list = (l, id, test) => Array.isArray(l) && l.length >= 1 && l.length <= 64 && l.every(test) && distinct(l.map(id));
    const self = (x) => x, slot = (x) => hex(x, 32);
    const valid = {
      hello: () => (m.at === null || (uint(m.at) && m.code !== null)) && (m.code === null || vaultCode(m.code)),
      check: () => vaultRoom(m.room) && list(m.slots, self, slot),
      moved: () => vaultRoom(m.room) && list(m.slots, self, slot),
      host: () => list(m.rooms, self, vaultRoom),
      codes: () => uint(m.at) && vaultCode(m.code) && Array.isArray(m.previous) && m.previous.length <= 32 &&
        m.previous.every((p) => exactKeys(p, ['code', 'sealed']) && vaultCode(p.code) && typeof p.sealed === 'boolean') &&
        distinct([m.code, ...m.previous.map((p) => p.code)]),
      heads: () => vaultRoom(m.room) && list(m.heads, (h) => h.slot, (h) => exactKeys(h, ['slot', 'head']) && slot(h.slot) &&
        (h.head === null || hex(h.head, 64))),
      hosted: () => list(m.rooms, (r) => r.room, (r) => exactKeys(r, ['room', 'state']) && vaultRoom(r.room) &&
        ['ready', 'rooms-full', 'storage-full'].includes(r.state)),
    }[m.type];
    requireThat(valid(), 'schema');
    return m;
  }

  const sealAll = (set) => [{ code: set.code }, ...set.previous].map(({ code }) => ({ code, sealed: true }));
  /** The root's answer to a hello. `set` is null before the first one; `newCode` stands for the random code. */
  function runHello({ set, clean, now, newCode, message }) {
    const m = parseVault(utf8(message));
    requireThat(m.type === 'hello', 'schema');
    requireThat(m.at === null || m.at <= now + SKEW, 'future');
    const joined = m.code === null ? [] : [{ code: m.code, sealed: false }];
    const keep = (reply) => ({ accepted: true, set, reply });
    const change = (next) => ({ accepted: true, set: next, reply: true });
    if (!set) {
      const adopt = m.code !== null && m.at === null && clean;
      const at = m.at === null ? now : Math.max(now, m.at + 1);
      return change({ at, code: adopt ? m.code : newCode, previous: adopt ? [] : joined });
    }
    const known = [set.code, ...set.previous.map((p) => p.code)].includes(m.code);
    if (m.at !== null && m.at > set.at) {
      return change({ at: Math.max(now, m.at + 1), code: newCode, previous: [...(known ? [] : joined), ...sealAll(set)].slice(0, 32) });
    }
    if (m.code === set.code) return keep(m.at !== set.at);
    if (m.code === null || known || set.previous.length >= 16) return keep(true);
    return change({ at: Math.max(now, set.at + 1), code: set.code, previous: [...joined, ...set.previous] });
  }
  /** The set after a device was removed. */
  const runRemove = ({ set, now, newCode }) => ({ accepted: true,
    set: set && { at: Math.max(now, set.at + 1), code: newCode, previous: sealAll(set).slice(0, 32) } });
  /** Whether a device takes a `codes` message. `held` is the last set it took. */
  function runCodes({ root, peer, held, now, message }) {
    const m = parseVault(utf8(message));
    requireThat(m.type === 'codes', 'schema');
    requireThat(root !== null && peer === root, 'not-root');
    requireThat(m.at <= now + SKEW, 'future');
    requireThat(held?.root !== root || m.at > held.at, 'stale');
    return { accepted: true, at: m.at, code: m.code, previous: m.previous.map(({ code, sealed }) => ({ code, sealed })) };
  }

  function vaultVectors() {
    const rows = [];
    const run = { parse: (x) => ({ accepted: true, type: parseVault(utf8(x.message.padEnd(x.padTo ?? 0))).type }),
      hello: runHello, remove: runRemove, codes: runCodes };
    const add = (kind, id, input, want) => {
      const expected = actualResult(() => run[kind](input));
      if (typeof want === 'string') assert.equal(expected.accepted ? 'ok' : expected.reason, want, id);
      else assert.deepEqual(expected, { accepted: true, ...want }, id);
      rows.push({ id, kind, input, expected });
    };
    // Dummy codes: one or two repeated characters, never used by anyone.
    const dummy = (n) => 'tcv1-' + 'abcdefghijklmnopqrstuvwxyz234567'[n % 32].repeat(25) + 'aeimquy4'[Math.floor(n / 32)];
    const [M, N, X, Y] = [0, 1, 2, 3].map(dummy);
    const many = (count, from = 4) => Array.from({ length: count }, (_, i) => ({ code: dummy(from + i), sealed: true }));
    const room = (n) => 'tce-' + n.toString(16).padStart(24, '0'), slot = (n) => n.toString(16).padStart(32, '0');
    const upTo = (count, make) => Array.from({ length: count }, (_, i) => make(i));
    const msg = (type, fields) => canonical({ t: 'mist-vault', v: 1, type, ...fields });
    const parse = (id, message, want = 'ok', fields = {}) => add('parse', id, { message, ...fields }, want);
    const none = { at: null, code: null }, head = 'a'.repeat(64);

    parse('hello-without-code', msg('hello', none));
    parse('hello-own-code', msg('hello', { at: null, code: X }));
    parse('hello-received-code', msg('hello', { at: T0, code: M }));
    parse('hello-time-without-code', msg('hello', { at: T0, code: null }), 'schema');
    parse('hello-negative-time', msg('hello', { at: -1, code: M }), 'schema');
    parse('hello-without-at', canonical({ t: 'mist-vault', v: 1, type: 'hello', code: M }), 'schema');
    parse('code-uppercase', msg('hello', { at: null, code: M.toUpperCase() }), 'schema');
    parse('code-grouped', msg('hello', { at: null, code: 'tcv1-aaaa-' + 'a'.repeat(22) }), 'schema');
    parse('code-short', msg('hello', { at: null, code: M.slice(0, -1) }), 'schema');
    parse('code-long', msg('hello', { at: null, code: M + 'a' }), 'schema');
    parse('code-unused-bits', msg('hello', { at: null, code: M.slice(0, -1) + 'b' }), 'schema');
    parse('code-newline', msg('hello', { at: null, code: M + '\n' }), 'schema');
    parse('codes', msg('codes', { at: T0, code: M, previous: [{ code: N, sealed: true }, { code: X, sealed: false }] }));
    parse('codes-first', msg('codes', { at: T0, code: M, previous: [] }));
    parse('codes-previous-32', msg('codes', { at: T0, code: M, previous: many(32) }));
    parse('codes-previous-33', msg('codes', { at: T0, code: M, previous: many(33) }), 'schema');
    parse('codes-current-in-previous', msg('codes', { at: T0, code: M, previous: [{ code: M, sealed: true }] }), 'schema');
    parse('codes-repeated-previous', msg('codes', { at: T0, code: M, previous: [{ code: N, sealed: true }, { code: N, sealed: false }] }), 'schema');
    parse('codes-previous-as-text', msg('codes', { at: T0, code: M, previous: [N] }), 'schema');
    parse('codes-without-sealed', msg('codes', { at: T0, code: M, previous: [{ code: N }] }), 'schema');
    parse('codes-without-code', msg('codes', { at: T0, code: null, previous: [] }), 'schema');
    parse('codes-without-time', msg('codes', { at: null, code: M, previous: [] }), 'schema');
    parse('check', msg('check', { room: room(1), slots: [slot(1), slot(2)] }));
    parse('check-64', msg('check', { room: room(1), slots: upTo(64, slot) }));
    parse('check-65', msg('check', { room: room(1), slots: upTo(65, slot) }), 'schema');
    parse('check-nothing', msg('check', { room: room(1), slots: [] }), 'schema');
    parse('check-repeated-slot', msg('check', { room: room(1), slots: [slot(1), slot(1)] }), 'schema');
    parse('check-short-slot', msg('check', { room: room(1), slots: [slot(1).slice(1)] }), 'schema');
    parse('check-other-room-name', msg('check', { room: 'my-escrow-room', slots: [slot(1)] }), 'schema');
    parse('moved', msg('moved', { room: room(1), slots: [slot(1)] }));
    parse('heads', msg('heads', { room: room(1), heads: [{ slot: slot(1), head }, { slot: slot(2), head: null }] }));
    parse('heads-64', msg('heads', { room: room(1), heads: upTo(64, (n) => ({ slot: slot(n), head })) }));
    parse('heads-repeated-slot', msg('heads', { room: room(1), heads: [{ slot: slot(1), head }, { slot: slot(1), head: null }] }), 'schema');
    parse('heads-uppercase', msg('heads', { room: room(1), heads: [{ slot: slot(1), head: head.toUpperCase() }] }), 'schema');
    parse('heads-without-head', msg('heads', { room: room(1), heads: [{ slot: slot(1) }] }), 'schema');
    parse('host', msg('host', { rooms: [room(1), room(2)] }));
    parse('host-64', msg('host', { rooms: upTo(64, room) }));
    parse('host-65', msg('host', { rooms: upTo(65, room) }), 'schema');
    parse('host-other-room-name', msg('host', { rooms: ['general'] }), 'schema');
    parse('host-uppercase-room', msg('host', { rooms: [room(10).toUpperCase().replace('TCE', 'tce')] }), 'schema');
    parse('hosted', msg('hosted', { rooms: ['ready', 'rooms-full', 'storage-full'].map((state, i) => ({ room: room(i), state })) }));
    parse('hosted-unknown-state', msg('hosted', { rooms: [{ room: room(1), state: 'full' }] }), 'schema');
    parse('hosted-as-text', msg('hosted', { rooms: [room(1)] }), 'schema');
    parse('other-tag', msg('hello', { ...none, t: 'mist-auth' }), 'schema');
    parse('unknown-version', msg('hello', { ...none, v: 2 }), 'schema');
    parse('unknown-type', msg('delete', none), 'schema');
    parse('inherited-name-as-type', msg('constructor', none), 'schema');
    parse('unknown-field', msg('hello', { ...none, note: 'x' }), 'schema');
    parse('duplicate-key', msg('hello', none).replace('{', '{"v":1,'), 'duplicate-key');
    parse('not-an-object', '[]', 'schema');
    parse('message-16-kib', msg('hello', none), 'ok', { padTo: 16 * 1024 });
    parse('message-over-16-kib', msg('hello', none), 'size', { padTo: 16 * 1024 + 1 });

    const now = T0 + DAY, set = { at: T0, code: M, previous: [{ code: N, sealed: true }] };
    const hello = (id, held, at, code, want, extra = {}) => add('hello', id,
      { set: held, clean: true, now, newCode: Y, message: msg('hello', { at, code }), ...extra }, want);
    const unchanged = (held, reply = true) => ({ set: held, reply });
    const changed = (at, code, previous) => ({ set: { at, code, previous }, reply: true });
    const joined = (code) => ({ code, sealed: false }), sealed = (code) => ({ code, sealed: true });
    hello('first-device', null, null, null, changed(now, Y, []));
    hello('adopt-the-device-code', null, null, X, changed(now, X, []));
    hello('do-not-adopt-after-a-removal', null, null, X, changed(now, Y, [joined(X)]), { clean: false });
    hello('code-of-an-earlier-root', null, T0, X, changed(now, Y, [joined(X)]));
    hello('code-of-an-earlier-root-with-a-later-clock', null, now + 1, X, changed(now + 2, Y, [joined(X)]));
    hello('new-device', set, null, null, unchanged(set));
    hello('up-to-date', set, T0, M, unchanged(set, false));
    hello('same-code-entered-by-hand', set, null, M, unchanged(set));
    hello('same-code-older-set', set, T0 - 1, M, unchanged(set));
    hello('previous-code', set, T0 - 1, N, unchanged(set));
    hello('other-code-of-a-device', set, null, X, changed(now, M, [joined(X), sealed(N)]));
    hello('time-always-increases', { ...set, at: now + 1000 }, null, X, changed(now + 1001, M, [joined(X), sealed(N)]));
    const fifteen = { ...set, previous: many(15) }, sixteen = { ...set, previous: many(16) };
    hello('sixteenth-previous-code', fifteen, null, X, changed(now, M, [joined(X), ...many(15)]));
    hello('too-many-previous-codes', sixteen, null, X, unchanged(sixteen));
    hello('root-was-rolled-back', set, T0 + 1, X, changed(now, Y, [joined(X), sealed(M), sealed(N)]));
    hello('root-was-rolled-back-same-code', set, T0 + 1, M, changed(now, Y, [sealed(M), sealed(N)]));
    hello('rolled-back-root-seals-joined-codes', { ...set, previous: [joined(N)] }, now + 1, N, changed(now + 2, Y, [sealed(M), sealed(N)]));
    hello('time-at-the-limit', set, now + SKEW, X, changed(now + SKEW + 1, Y, [joined(X), sealed(M), sealed(N)]));
    hello('time-in-the-future', set, now + SKEW + 1, X, 'future');
    hello('hello-expected', set, null, null, 'schema', { message: msg('codes', { at: T0, code: M, previous: [] }) });

    const remove = (id, held, want) => add('remove', id, { set: held, now, newCode: Y }, { set: want });
    remove('nothing-was-distributed', null, null);
    remove('new-code', set, { at: now, code: Y, previous: [sealed(M), sealed(N)] });
    remove('seal-joined-codes', { ...set, previous: [joined(X), sealed(N)] }, { at: now, code: Y, previous: [sealed(M), sealed(X), sealed(N)] });
    remove('later-than-the-old-set', { ...set, at: now }, { at: now + 1, code: Y, previous: [sealed(M), sealed(N)] });
    remove('drop-the-oldest-of-33', { ...set, previous: many(32) }, { at: now, code: Y, previous: [sealed(M), ...many(31)] });

    const codes = (id, want, fields = {}, body = {}) => add('codes', id, { root: alice.did, peer: alice.did, held: { root: alice.did, at: T0 }, now,
      message: msg('codes', { at: now, code: Y, previous: [sealed(M)], ...body }), ...fields }, want);
    const taken = { at: now, code: Y, previous: [sealed(M)] };
    codes('take-newer', taken);
    codes('take-first', taken, { held: null });
    codes('take-from-a-new-root', { ...taken, at: T0 - 1 }, { root: aliceNext.did, peer: aliceNext.did }, { at: T0 - 1 });
    codes('not-my-root', 'not-root', { peer: bob.did });
    codes('no-root-yet', 'not-root', { root: null, held: null });
    codes('same-set-again', 'stale', {}, { at: T0 });
    codes('older-set', 'stale', {}, { at: T0 - 1 });
    codes('codes-time-at-the-limit', { ...taken, at: now + SKEW }, {}, { at: now + SKEW });
    codes('codes-time-in-the-future', 'future', {}, { at: now + SKEW + 1 });
    codes('codes-expected', 'schema', { message: msg('hello', none) });
    codes('shape-before-sender', 'schema', { peer: bob.did }, { code: null });
    check(rows, (c) => run[c.kind](c.input));
    return { spec: 'mist-vault v1 (draft)', status: 'draft', note: NOTE + ' Vault codes are repeated characters and open nobody\'s vault.', keys, cases: rows };
  }

  return {
    files: { 'auth-session-v1.json': sessionVectors(), 'auth-grant-v1.json': grantVectors(), 'auth-state-v1.json': stateVectors(),
      'auth-pairing-v2.json': pairingVectors(), 'auth-message-v1.json': messageVectors(),
      'auth-vault-v1.json': vaultVectors() },
    grants: { parseGrant, verifyGrant, grant, state, people },
  };
}

function permutations(list) {
  if (list.length < 2) return [list];
  return list.flatMap((x, i) => permutations(list.filter((_, j) => j !== i)).map((rest) => [x, ...rest]));
}
