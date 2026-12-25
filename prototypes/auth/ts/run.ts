// Draft interoperability prototype. Do not use in production.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  canonical, didFromKey, dummyKey, fromHex, parseStrict, Rejection, signingString, signText,
  utf8, type JsonObject,
} from './common.ts';
import { compareRecords, delegationSigningString, verifyEnvelope, type EnvelopeContext } from './envelope.ts';
import { grantDomain, verifyGrant, type GrantContext } from './grant.ts';
import { exchange, parseMessage, parseReopen, takeover, type ExchangeInput, type TakeoverInput } from './message.ts';
import { derive, readRequest, readResponse, type PairingInput } from './pairing.ts';
import { runSessionCase, type SessionCase } from './session.ts';
import { mergeStates, mistsignRevocation, stateDigest, stateDomain, StateStore, type MergeInput } from './state.ts';
import { answerHello, parseVaultMessage, removeDevice, takeCodes, type VaultInput } from './vault.ts';

type Vector = { id: string; expected: unknown };
type Suite<T extends Vector> = { cases: T[] };
type KeyFixture = { did: string; dummySeedByte: number };
type Signing = { input: JsonObject; signingString: string; signature: string };
type SignedSuite<T extends Vector, S extends Signing = Signing> = Suite<T> & {
  keys: Record<string, KeyFixture>;
  signing: S;
};
type GrantVector = Vector & {
  kind?: never;
  input: string;
  context: GrantContext & { now: number; states: string[] };
};
type StateVector = Vector & (
  | { kind: 'merge'; input: MergeInput; anyOrder?: boolean }
  | { kind: 'mistsign-revocation'; input: { record: string; dummySeedByte: number } }
);
type EnvelopeVector = Vector & { input: string; byteLength: number; context: EnvelopeContext };
type EnvelopeSuite = Suite<EnvelopeVector> & {
  keys: Record<string, KeyFixture>;
  delegationV1: Signing;
  mergeCases: { id: string; inputCaseIds: [string, string]; expectedWinner: string }[];
};
type PairingVector = Vector & { [K in keyof PairingInput]: { kind: K; input: PairingInput[K] } }[keyof PairingInput];
type MessageVector = Vector & (
  | { kind: 'parse' | 'reopen'; input: { message: string; padTo?: number } }
  | { kind: 'takeover'; input: TakeoverInput }
  | { kind: 'exchange'; input: ExchangeInput }
);
type VaultVector = Vector & { [K in keyof VaultInput]: { kind: K; input: VaultInput[K] } }[keyof VaultInput];
type CanonicalVector = Vector & { kind?: never; input: string } | Vector & { kind?: never; inputHex: string };

const vectors = new URL('../../../docs/data-contracts/test-vectors/', import.meta.url);
let permutationCount = 0;

function readSuite<T>(file: string): T {
  return JSON.parse(readFileSync(new URL(file, vectors), 'utf8')) as T;
}

function result(check: () => object): object {
  try {
    return { accepted: true, ...check() };
  } catch (error) {
    if (!(error instanceof Rejection)) throw error;
    const { reason, index } = error;
    return index === undefined ? { accepted: false, reason } : { accepted: false, reason, index };
  }
}

function failed(label: string, error: unknown): void {
  process.exitCode = 1;
  console.error(label, error instanceof Error ? error.message : error);
  if (!(error instanceof assert.AssertionError) && error instanceof Error) console.error(error.stack);
}

function runSuite<T extends Vector>(
  name: string, suite: Suite<T>, check: (test: T) => object,
  extra?: { name: string; check: () => void },
): void {
  assert(suite.cases.length > 0, name + ' has no cases');
  const ids = new Set<string>();
  let passed = 0;
  for (const test of suite.cases) {
    try {
      assert(typeof test.id === 'string' && !ids.has(test.id), 'Missing or repeated case id');
      ids.add(test.id);
      assert.deepStrictEqual(result(() => check(test)), test.expected);
      passed++;
    } catch (error) {
      failed(name + ' / ' + test.id, error);
    }
  }
  let extraCount = '';
  if (extra) {
    try {
      extra.check();
      extraCount = ', 1/1 ' + extra.name;
    } catch (error) {
      failed(name + ' / ' + extra.name, error);
      extraCount = ', 0/1 ' + extra.name;
    }
  }
  console.log(name + ': ' + passed + '/' + suite.cases.length + ' cases' + extraCount);
}

function checkSigning(
  fixture: Signing, domain: string, signer: JsonObject[string], keys: Record<string, KeyFixture>,
): void {
  const keyFixture = Object.values(keys).find(key => key.did === signer);
  assert(keyFixture, 'Missing signing key fixture');
  const key = dummyKey(keyFixture.dummySeedByte);
  assert.equal(didFromKey(key), signer);
  const message = signingString(domain, fixture.input);
  const signature = signText(key, message);
  assert.equal(message, fixture.signingString);
  assert.equal(signature, fixture.signature);
  assert.equal(signature, fixture.input.sig);
}

function* permutations<T>(items: T[]): Generator<T[]> {
  if (items.length === 0) yield [];
  for (const [i, item] of items.entries()) {
    const rest = items.filter((_, index) => index !== i);
    for (const tail of permutations(rest)) yield [item, ...tail];
  }
}

function invariants(stores: ReturnType<typeof mergeStates>['stores']) {
  return Object.fromEntries(Object.entries(stores).map(([root, { latestSeq, latestDigest, ...stable }]) =>
    [root, stable]));
}

const sessionFile = 'auth-session-v1.json';
runSuite(sessionFile, readSuite<Suite<Vector & SessionCase>>(sessionFile), ({ id: _id, expected: _expected, ...test }) => {
  return runSessionCase(test);
});

const grantFile = 'auth-grant-v1.json';
const grants = readSuite<SignedSuite<GrantVector>>(grantFile);
runSuite(grantFile, grants, test => {
  assert.equal(test.kind, undefined, 'Unknown Grant case kind');
  const store = new StateStore(Object.values(grants.keys).map(key => key.did));
  const { states, now, ...context } = test.context;
  for (const [index, state] of states.entries()) {
    try {
      store.add(state, now);
    } catch (error) {
      throw new Error('Could not ingest Grant context state ' + index, { cause: error });
    }
  }
  return verifyGrant(test.input, context, store);
}, {
  name: 'signing',
  check: () => checkSigning(grants.signing, grantDomain, grants.signing.input.iss, grants.keys),
});

const stateFile = 'auth-state-v1.json';
const states = readSuite<SignedSuite<StateVector, Signing & { digest: string }>>(stateFile);
runSuite(stateFile, states, test => {
  switch (test.kind) {
    case 'merge': {
      const merged = mergeStates(test.input);
      if (test.anyOrder) {
        const baseline = invariants(merged.stores);
        for (const records of permutations(test.input.records)) {
          const permuted = mergeStates({ ...test.input, records });
          assert.deepStrictEqual(invariants(permuted.stores), baseline);
          permutationCount++;
        }
      }
      return merged;
    }
    case 'mistsign-revocation':
      return mistsignRevocation(test.input);
    default:
      throw new Error('Unknown state case kind');
  }
}, {
  name: 'signing',
  check: () => {
    checkSigning(states.signing, stateDomain, states.signing.input.root, states.keys);
    assert.equal(stateDigest(states.signing.input), states.signing.digest);
  },
});

const envelopeFile = 'signed-envelope-v2.json';
const envelopes = readSuite<EnvelopeSuite>(envelopeFile);
const envelopeRoots = Object.values(envelopes.keys).map(key => key.did);
runSuite(envelopeFile, envelopes, test => {
  assert.equal(utf8(test.input).length, test.byteLength);
  return verifyEnvelope(test.input, test.context, envelopeRoots);
}, {
  name: 'signing',
  check: () => {
    const { input, ...expected } = envelopes.delegationV1;
    const message = delegationSigningString(input);
    assert.deepStrictEqual({ signingString: message, signature: signText(dummyKey(envelopes.keys.root.dummySeedByte), message) }, expected);
  },
});
runSuite(envelopeFile + ' merge', { cases: envelopes.mergeCases.map(({ expectedWinner, ...test }) =>
  ({ ...test, expected: { accepted: true, winners: [expectedWinner, expectedWinner] } })) }, ({ inputCaseIds: [a, b] }) => {
  const input = (id: string) => envelopes.cases.find(test => test.id === id)!.input;
  const winner = (x: string, y: string) => compareRecords(input(x), input(y)) > 0 ? x : y;
  return { winners: [winner(a, b), winner(b, a)] };
});

const pairingFile = 'auth-pairing-v2.json';
runSuite(pairingFile, readSuite<Suite<PairingVector>>(pairingFile), test => {
  switch (test.kind) {
    case 'derive': return derive(test.input);
    case 'request': return readRequest(test.input);
    case 'response': return readResponse(test.input);
    default: throw new Error('Unknown pairing case kind');
  }
});

const messageFile = 'auth-message-v1.json';
runSuite(messageFile, readSuite<Suite<MessageVector>>(messageFile), test => {
  switch (test.kind) {
    case 'parse': return parseMessage(test.input);
    case 'exchange': return exchange(test.input);
    case 'takeover': return takeover(test.input);
    case 'reopen': return parseReopen(test.input);
    default: throw new Error('Unknown message case kind');
  }
});

const vaultFile = 'auth-vault-v1.json';
runSuite(vaultFile, readSuite<Suite<VaultVector>>(vaultFile), test => {
  switch (test.kind) {
    case 'parse': return parseVaultMessage(test.input);
    case 'hello': return answerHello(test.input);
    case 'remove': return removeDevice(test.input);
    case 'codes': return takeCodes(test.input);
    default: throw new Error('Unknown vault case kind');
  }
});

const jsonFile = 'canonical-json.json';
runSuite(jsonFile, readSuite<Suite<CanonicalVector>>(jsonFile), test => {
  assert.equal(test.kind, undefined, 'Unknown canonical JSON case kind');
  const bytes = 'input' in test ? utf8(test.input) : fromHex(test.inputHex);
  return { canonical: canonical(parseStrict(bytes)) };
});
console.log('State anyOrder permutations passed: ' + permutationCount);
