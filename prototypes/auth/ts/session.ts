// Draft interoperability prototype. Do not use in production.
import type { KeyObject } from 'node:crypto';
import {
  base64url, check, decodeUtf8, didFromKey, didKey, dummyKey, fields, fromHex, isHex,
  isObject, parseStrict, Rejection, sha256, signText, utf8, verifyText, wellFormed,
} from './common.ts';
import { NoiseXX, reservedNonce, type Role, type Transport } from './noise.ts';

type Prologue = { room: string; initiator: string; responder: string; purpose: string; sidHex: string };
type SessionInput = {
  room: string;
  self: string;
  peer: string;
  dummySeedByte: number;
  dummyStaticByte: number;
  dummyEphemeralByte: number;
  incoming: string[];
} & ({ receiver: 'initiator'; purpose: string; sidHex: string } | { receiver: 'responder' });
type PreferredInput = {
  self: string;
  peer: string;
  nowMs: number;
  sessions: { initiated: boolean; establishedMs: number; sends: boolean }[];
};

export type SessionCase =
  | { kind: 'session'; input: SessionInput }
  | { kind: 'prologue'; input: Prologue }
  | { kind: 'preferred'; input: PreferredInput };

const purposes = new Set(['tunnel', 'ai', 'escrow', 'capability', 'chat', 'profile', 'sync']);
const magic = Buffer.of(0, 0x6d, 0x73, 1);
const frame = { init: 1, response: 2, finish: 3, accept: 4, data: 5, reset: 6 } as const;
type HandshakeReply = typeof frame.response | typeof frame.finish | typeof frame.accept;

const headerSize = 21;
const maxHandshakeBody = 2048;
const finishHandshakeSize = 64;
const maxBindingCiphertext = 1040;
const fragmentSize = 32 * 1024;
const maxParts = 256;
const replayWindow = 2048n;

function field(value: string): Buffer {
  check(typeof value === 'string' && wellFormed(value), 'field');
  const bytes = utf8(value);
  check(bytes.length >= 1 && bytes.length <= 512, 'field');
  return bytes;
}

function prologue({ room, initiator, responder, purpose, sidHex }: Prologue): Buffer {
  check(initiator !== responder && isHex(sidHex, 32), 'field');
  const values = [room, initiator, responder, purpose, sidHex].map(field);
  check(purposes.has(purpose), 'purpose');
  const parts = [utf8('mistl/peer-session\0\x01')];
  for (const bytes of values) parts.push(Buffer.of(bytes.length >> 8, bytes.length & 255), bytes);
  return Buffer.concat(parts);
}

function preferredIndex({ self, peer, nowMs, sessions }: PreferredInput): number {
  const smallerInitiated = Buffer.compare(field(self), field(peer)) < 0;
  const eligible = sessions.map((session, index) => ({ ...session, index }))
    .filter(session => session.sends && nowMs - session.establishedMs < 60 * 60 * 1000)
    .reverse();
  const latest = eligible[0];
  check(latest, 'no-session');
  if (latest.initiated === smallerInitiated) return latest.index;
  const earlier = eligible.find(session => session.initiated === smallerInitiated &&
    latest.establishedMs - session.establishedMs < 10_000);
  return earlier?.index ?? latest.index;
}

function frameHex(type: number, sidHex: string, ...body: Buffer[]): string {
  return Buffer.concat([magic, Buffer.of(type), fromHex(sidHex), ...body]).toString('hex');
}

function bindingMessage(role: Role, hash: Buffer): Buffer {
  return Buffer.concat([utf8('mistl/peer-session/v1/binding|' + role + '\0'), hash]);
}

function nodeIdMatches(id: string, did: string, key: KeyObject): boolean {
  if (id.startsWith('k1') && isHex(id.slice(2), 32)) {
    const publicKey = key.export({ type: 'spki', format: 'der' }).subarray(-32);
    return id.slice(2) === sha256('mistlib/node-id/v1\0', publicKey).toString('hex', 0, 16);
  }
  return id === sha256(did).toString('hex', 0, 8);
}

function verifyBinding(transport: Transport, ciphertext: Buffer, role: Role, peer: string): string {
  check(ciphertext.length <= maxBindingCiphertext, 'size');
  const plaintext = transport.receive.decrypt(0n, ciphertext);
  let binding;
  try {
    binding = parseStrict(plaintext);
  } catch (error) {
    if (error instanceof Rejection) throw new Rejection('binding-shape');
    throw error;
  }
  check(isObject(binding) && fields(binding, 'did sig v') &&
    binding.v === 1 && typeof binding.did === 'string', 'binding-shape');
  const signature = base64url(binding.sig, 64);
  check(signature, 'binding-shape');
  const key = didKey(binding.did);
  check(key, 'did');
  check(verifyText(key, bindingMessage(role, transport.hash), signature), 'binding-signature');
  check(nodeIdMatches(peer, binding.did, key), 'node-id');
  return binding.did;
}

type Outcome =
  | { outcome: 'reply' | 'reset'; frameHex: string }
  | { outcome: 'established'; peerDid: string; handshakeHash: string; frameHex?: string }
  | { outcome: 'message'; dataHex: string }
  | { outcome: 'partial' | 'reset-received' }
  | { outcome: 'dropped'; reason: string };

class DataReceiver {
  private cipher: Transport['receive'];
  private maxSeen = 0n;
  private seen: (bigint | undefined)[] = Array(Number(replayWindow));
  private parts = new Map<number, { count: number; chunks: Map<number, Buffer> }>();

  constructor(cipher: Transport['receive']) {
    this.cipher = cipher;
  }

  receive(body: Buffer): Outcome {
    const nonce = body.readBigUInt64BE();
    const slot = Number(nonce % replayWindow);
    check(nonce > 0n && nonce !== reservedNonce &&
      this.maxSeen - nonce < replayWindow && this.seen[slot] !== nonce, 'replay');
    const plaintext = this.cipher.decrypt(nonce, body.subarray(8));
    this.seen[slot] = nonce;
    if (nonce > this.maxSeen) this.maxSeen = nonce;

    if (plaintext[0] === 0) {
      check(plaintext.length - 1 <= fragmentSize * maxParts, 'part');
      return { outcome: 'message', dataHex: plaintext.subarray(1).toString('hex') };
    }
    check(plaintext[0] === 1 && plaintext.length >= 9, 'part');
    const id = plaintext.readUInt32BE(1);
    const index = plaintext.readUInt16BE(5);
    const count = plaintext.readUInt16BE(7);
    const chunk = plaintext.subarray(9);
    check(index < count && count <= maxParts && chunk.length <= fragmentSize, 'part');

    let parts = this.parts.get(id);
    if (parts) {
      check(parts.count === count && !parts.chunks.has(index), 'part');
    } else {
      parts = { count, chunks: new Map() };
      this.parts.set(id, parts);
    }
    parts.chunks.set(index, chunk);
    if (parts.chunks.size === count) {
      this.parts.delete(id);
      const chunks = Array.from({ length: count }, (_, i) => parts.chunks.get(i)!);
      return { outcome: 'message', dataHex: Buffer.concat(chunks).toString('hex') };
    }
    if (this.parts.size > 4) this.parts.delete(this.parts.keys().next().value!);
    return { outcome: 'partial' };
  }
}

type SessionId = { sidHex: string; purpose: string };
type Pending = SessionId & (
  | { waiting: typeof frame.response | typeof frame.finish; noise: NoiseXX }
  | { waiting: typeof frame.accept; transport: Transport }
);
type Established = SessionId & { data: DataReceiver; sends: boolean };

class SessionPeer {
  private input: SessionInput;
  private key: KeyObject;
  private staticKey: Buffer;
  private ephemeralKey: Buffer;
  private pending = new Set<Pending>();
  private established = new Set<Established>();

  constructor(input: SessionInput) {
    this.input = input;
    this.key = dummyKey(input.dummySeedByte);
    this.staticKey = Buffer.alloc(32, input.dummyStaticByte);
    this.ephemeralKey = Buffer.alloc(32, input.dummyEphemeralByte);
    if (this.staticKey.length !== 32 || this.ephemeralKey.length !== 32) throw new Error('Invalid fixture key length');
  }

  private noise(role: Role, sidHex: string, purpose: string): NoiseXX {
    const { room, self, peer } = this.input;
    const [initiator, responder] = role === 'initiator' ? [self, peer] : [peer, self];
    return new NoiseXX(role, prologue({ room, initiator, responder, purpose, sidHex }),
      this.staticKey, this.ephemeralKey);
  }

  start(sidHex: string, purpose: string): string {
    const noise = this.noise('initiator', sidHex, purpose);
    const name = utf8(purpose);
    const init = frameHex(frame.init, sidHex, Buffer.of(name.length), name, noise.write());
    this.pending.add({ sidHex, purpose, noise, waiting: frame.response });
    return init;
  }

  private respond(sidHex: string, body: Buffer): Outcome {
    check(body.length <= maxHandshakeBody, 'size');
    const end = 1 + body[0];
    check(body.length > 0 && end <= body.length, 'frame');
    const purpose = decodeUtf8(body.subarray(1, end));
    check(purpose !== undefined && purposes.has(purpose), 'purpose');
    const existing = [...this.pending, ...this.established];
    check(!existing.some(session => session.sidHex === sidHex && session.purpose === purpose), 'repeated-sid');

    const noise = this.noise('responder', sidHex, purpose);
    noise.read(body.subarray(end));
    const reply = frameHex(frame.response, sidHex, noise.write());
    const responding = [...this.pending].filter(session => session.waiting === frame.finish && session.purpose === purpose);
    if (responding.length >= 4) this.pending.delete(responding[0]);
    this.pending.add({ sidHex, purpose, noise, waiting: frame.finish });
    return { outcome: 'reply', frameHex: reply };
  }

  private binding(transport: Transport, role: Role): Buffer {
    const did = didFromKey(this.key);
    const sig = signText(this.key, bindingMessage(role, transport.hash));
    return transport.send.encrypt(0n, utf8(JSON.stringify({ v: 1, did, sig })));
  }

  private complete(kind: HandshakeReply, sidHex: string, body: Buffer): Outcome {
    if (kind === frame.finish) {
      check(body.length <= maxHandshakeBody, 'size');
      check(body.length >= finishHandshakeSize, 'frame');
    }
    const matches = [...this.pending].filter(session => session.sidHex === sidHex && session.waiting === kind);
    check(matches.length === 1, 'no-handshake');
    const pending = matches[0];
    this.pending.delete(pending);
    const { purpose } = pending;

    if (pending.waiting === frame.response) {
      pending.noise.read(body);
      const message = pending.noise.write();
      const transport = pending.noise.transport();
      const reply = frameHex(frame.finish, sidHex, message, this.binding(transport, 'initiator'));
      this.pending.add({ sidHex, purpose, transport, waiting: frame.accept });
      return { outcome: 'reply', frameHex: reply };
    }

    let transport: Transport;
    let peerDid: string;
    let reply: string | undefined;
    if (pending.waiting === frame.accept) {
      transport = pending.transport;
      peerDid = verifyBinding(transport, body, 'responder', this.input.peer);
    } else {
      pending.noise.read(body.subarray(0, finishHandshakeSize));
      transport = pending.noise.transport();
      peerDid = verifyBinding(transport, body.subarray(finishHandshakeSize), 'initiator', this.input.peer);
      reply = frameHex(frame.accept, sidHex, this.binding(transport, 'responder'));
    }

    const samePurpose = [...this.established].filter(session => session.purpose === purpose);
    if (samePurpose.length >= 4) this.established.delete(samePurpose[0]);
    this.established.add({ sidHex, purpose, data: new DataReceiver(transport.receive), sends: true });
    const established = { outcome: 'established', peerDid, handshakeHash: transport.hash.toString('hex') } as const;
    return reply === undefined ? established : { ...established, frameHex: reply };
  }

  receive(bytes: Buffer): Outcome {
    try {
      check(bytes.length >= headerSize && bytes.subarray(0, magic.length).equals(magic), 'frame');
      const kind = bytes[4];
      const sidHex = bytes.subarray(5, headerSize).toString('hex');
      const body = bytes.subarray(headerSize);
      switch (kind) {
        case frame.init:
          return this.respond(sidHex, body);
        case frame.response:
        case frame.finish:
        case frame.accept:
          return this.complete(kind, sidHex, body);
        case frame.data: {
          check(body.length >= 8, 'frame');
          const matches = [...this.established].filter(session => session.sidHex === sidHex);
          check(matches.length <= 1, 'frame');
          return matches[0]?.data.receive(body) ?? { outcome: 'reset', frameHex: frameHex(frame.reset, sidHex) };
        }
        case frame.reset:
          check(body.length === 0, 'frame');
          for (const session of this.established) {
            if (session.sidHex === sidHex) session.sends = false;
          }
          return { outcome: 'reset-received' };
        default:
          throw new Rejection('frame');
      }
    } catch (error) {
      if (error instanceof Rejection) return { outcome: 'dropped', reason: error.reason };
      throw error;
    }
  }
}

function runSession(input: SessionInput) {
  const peer = new SessionPeer(input);
  let init: string | undefined;
  switch (input.receiver) {
    case 'initiator':
      init = peer.start(input.sidHex, input.purpose);
      break;
    case 'responder':
      break;
    default:
      throw new Error('Unknown receiver role');
  }
  const results = input.incoming.map(hex => peer.receive(fromHex(hex)));
  const accepted = results.some(result => result.outcome === 'established') &&
    results.every(result => result.outcome !== 'dropped' &&
      result.outcome !== 'reset' && result.outcome !== 'reset-received');
  return init === undefined ? { accepted, results } : { accepted, init, results };
}

export function runSessionCase(test: SessionCase) {
  switch (test.kind) {
    case 'session':
      return runSession(test.input);
    case 'prologue':
      return { prologueHex: prologue(test.input).toString('hex') };
    case 'preferred':
      return { index: preferredIndex(test.input) };
    default:
      throw new Error('Unknown session case kind');
  }
}
