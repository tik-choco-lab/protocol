// Draft interoperability prototype. Do not use in production.
import { createHmac } from 'node:crypto';
import {
  canonical, check, isDid, isHex, isObject, Rejection, sha256, utf8, type JsonObject,
} from './common.ts';
import { verifyGrant } from './grant.ts';
import { StateStore } from './state.ts';

export type PairingInput = {
  derive: { code: string };
  request: { code: string; message: string };
  response: { code: string; message: string; leaf: string; nonce: string; use: string[]; now: number };
};

export function derive({ code }: PairingInput['derive']) {
  const normalized = code.toUpperCase().replace(/[IL]/g, '1').replaceAll('O', '0').replace(/[^0-9A-HJKMNP-TV-Z]/g, '');
  check(normalized.length === 16, 'code');
  return {
    normalized,
    roomId: 'tc-did-pair-' + sha256('tc-did-pair-v1|room|' + normalized).toString('hex').slice(0, 32),
  };
}

function open(message: string, types: string[]): JsonObject {
  let value: unknown;
  try {
    value = JSON.parse(message);
  } catch {
    throw new Rejection('message');
  }
  check(isObject(value) && value.v === 2 && typeof value.type === 'string' && types.includes(value.type) &&
    typeof value.mac === 'string', 'message');
  return value;
}

function checkMac(code: string, { mac, ...message }: JsonObject): void {
  const key = sha256('tc-did-pair-v1|mac|' + derive({ code }).normalized);
  // A product compares in constant time.
  check(createHmac('sha256', key).update(utf8(canonical(message))).digest('base64url') === mac, 'mac');
}

export function readRequest({ code, message }: PairingInput['request']) {
  const request = open(message, ['tc-did-pair:request']);
  checkMac(code, request);
  const { leaf, nonce, app, use } = request;
  check(isDid(leaf) && isHex(nonce, 32) && typeof app === 'string' && Array.isArray(use) &&
    use.length >= 1 && use.length <= 16 && use.every(item => typeof item === 'string') && new Set(use).size === use.length, 'schema');
  return { leaf, app, use };
}

export function readResponse({ code, message, leaf, nonce, use, now }: PairingInput['response']) {
  const response = open(message, ['tc-did-pair:response', 'tc-did-pair:error']);
  check(response.nonce === nonce, 'nonce');
  checkMac(code, response);
  if (response.type === 'tc-did-pair:error') return { error: response.code };
  const { grants } = response;
  check(Array.isArray(grants) && grants.length >= 1 && grants.length <= use.length, 'grants');
  const granted: string[] = [];
  let root: unknown;
  for (const grant of grants) {
    check(isObject(grant) && grant.rel === 'device' && grant.par === null, 'grants');
    root ??= grant.iss;
    const purpose = use.find(item => item === grant.use);
    check(grant.iss === root && purpose !== undefined && !granted.includes(purpose), 'grants');
    try {
      // Its own action and resource, so only the receiver, time, form and signature are left to fail.
      verifyGrant(canonical(grant), {
        at: now, timeProven: false, holder: leaf, verifier: Array.isArray(grant.to) ? String(grant.to[0]) : '',
        use: purpose, act: Array.isArray(grant.act) ? String(grant.act[0]) : '', res: String(grant.res), trustedRoots: [],
      }, new StateStore([]));
    } catch (error) {
      if (error instanceof Rejection && !error.reason.startsWith('state-')) throw new Rejection('grants');
      if (!(error instanceof Rejection)) throw error; // Freshness of state records matters at use, not here.
    }
    granted.push(purpose);
  }
  return { root, use: granted };
}
