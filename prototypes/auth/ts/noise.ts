// Draft interoperability prototype. Do not use in production.
import {
  createCipheriv, createDecipheriv, createHmac, diffieHellman, type KeyObject,
} from 'node:crypto';
import { check, publicBytes, rawPrivateKey, rawPublicKey, Rejection, sha256 } from './common.ts';

export type Role = 'initiator' | 'responder';
const handshakeLengths = [32, 96, 64] as const;
const empty = Buffer.alloc(0);
const tagLength = 16;
export const reservedNonce = (1n << 64n) - 1n;

function hkdf(chainingKey: Buffer, input: Buffer): [Buffer, Buffer] {
  const prk = createHmac('sha256', chainingKey).update(input).digest();
  const first = createHmac('sha256', prk).update(Buffer.of(1)).digest();
  const second = createHmac('sha256', prk).update(first).update(Buffer.of(2)).digest();
  return [first, second];
}

function dh(local: KeyObject, remote: Buffer): Buffer {
  const publicKey = rawPublicKey('x25519', remote);
  try {
    return diffieHellman({ privateKey: local, publicKey });
  } catch (error) {
    if (error instanceof Error && 'code' in error &&
        error.code === 'ERR_OSSL_FAILED_DURING_DERIVATION') throw new Rejection('handshake');
    throw error;
  }
}

class CipherState {
  private key: Buffer;

  constructor(key: Buffer) {
    this.key = key;
  }

  private iv(nonce: bigint): Buffer {
    if (nonce === reservedNonce) throw new Error('Noise nonce exhausted');
    const iv = Buffer.alloc(12);
    iv.writeBigUInt64LE(nonce, 4);
    return iv;
  }

  encrypt(nonce: bigint, plaintext: Buffer, ad: Buffer = empty): Buffer {
    const cipher = createCipheriv('chacha20-poly1305', this.key, this.iv(nonce), { authTagLength: tagLength });
    cipher.setAAD(ad, { plaintextLength: plaintext.length });
    return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  }

  decrypt(nonce: bigint, ciphertext: Buffer, ad: Buffer = empty): Buffer {
    check(ciphertext.length >= tagLength, 'decrypt');
    const decipher = createDecipheriv('chacha20-poly1305', this.key, this.iv(nonce), { authTagLength: tagLength });
    decipher.setAAD(ad, { plaintextLength: ciphertext.length - tagLength });
    decipher.setAuthTag(ciphertext.subarray(-tagLength));
    const chunk = decipher.update(ciphertext.subarray(0, -tagLength));
    let last: Buffer;
    try {
      last = decipher.final();
    } catch (error) {
      if (error instanceof Error && error.constructor === Error &&
          error.message === 'Unsupported state or unable to authenticate data') {
        throw new Rejection('decrypt');
      }
      throw error;
    }
    return Buffer.concat([chunk, last]);
  }
}

class SymmetricState {
  private chainingKey: Buffer = Buffer.from('Noise_XX_25519_ChaChaPoly_SHA256'); // Exactly 32 bytes.
  private cipher?: CipherState;
  private nonce = 0n;
  hash: Buffer;

  constructor(prologue: Buffer) {
    this.hash = this.chainingKey;
    this.mixHash(prologue);
  }

  mixHash(bytes: Buffer): void {
    this.hash = sha256(this.hash, bytes);
  }

  mixKey(bytes: Buffer): void {
    const [ck, key] = hkdf(this.chainingKey, bytes);
    this.chainingKey = ck;
    this.cipher = new CipherState(key);
    this.nonce = 0n;
  }

  encrypt(plaintext: Buffer): Buffer {
    const ciphertext = this.cipher?.encrypt(this.nonce, plaintext, this.hash) ?? plaintext;
    this.nonce++;
    this.mixHash(ciphertext);
    return ciphertext;
  }

  decrypt(ciphertext: Buffer): Buffer {
    const plaintext = this.cipher?.decrypt(this.nonce, ciphertext, this.hash) ?? ciphertext;
    this.nonce++;
    this.mixHash(ciphertext);
    return plaintext;
  }

  split(): [CipherState, CipherState] {
    const [first, second] = hkdf(this.chainingKey, empty);
    return [new CipherState(first), new CipherState(second)];
  }
}

const patterns = [['e'], ['e', 'ee', 's', 'es'], ['s', 'se']] as const;

export type Transport = { send: CipherState; receive: CipherState; hash: Buffer };

export class NoiseXX {
  private initiator: boolean;
  private symmetric: SymmetricState;
  private localStatic: KeyObject;
  private localEphemeral: KeyObject;
  private remoteEphemeral?: Buffer;
  private remoteStatic?: Buffer;
  private step = 0;
  private failed = false;
  private split = false;

  constructor(role: Role, prologue: Buffer, staticPrivate: Buffer, ephemeralPrivate: Buffer) {
    this.initiator = role === 'initiator';
    this.symmetric = new SymmetricState(prologue);
    this.localStatic = rawPrivateKey('x25519', staticPrivate);
    this.localEphemeral = rawPrivateKey('x25519', ephemeralPrivate);
  }

  private get complete(): boolean {
    return this.step === patterns.length;
  }

  private advance(incoming?: Buffer): Buffer {
    const writing = incoming === undefined;
    if (this.failed || this.complete || writing !== (this.initiator === (this.step % 2 === 0))) {
      throw new Error('Noise handshake called out of turn');
    }
    const outgoing: Buffer[] = [];
    let offset = 0;
    const read = (size: number): Buffer => {
      const bytes = incoming!.subarray(offset, offset + size);
      offset += size;
      return bytes;
    };
    const { symmetric } = this;
    try {
      if (incoming) check(incoming.length >= handshakeLengths[this.step] &&
        incoming.length <= 65535, 'handshake');
      for (const token of patterns[this.step]) {
        switch (token) {
          case 'e': {
            const ephemeral = writing ? publicBytes(this.localEphemeral) : read(32);
            if (writing) outgoing.push(ephemeral);
            else this.remoteEphemeral = ephemeral;
            symmetric.mixHash(ephemeral);
            break;
          }
          case 's':
            if (writing) outgoing.push(symmetric.encrypt(publicBytes(this.localStatic)));
            else this.remoteStatic = symmetric.decrypt(read(32 + tagLength));
            break;
          case 'ee':
            symmetric.mixKey(dh(this.localEphemeral, this.remoteEphemeral!));
            break;
          case 'es':
            symmetric.mixKey(this.initiator
              ? dh(this.localEphemeral, this.remoteStatic!)
              : dh(this.localStatic, this.remoteEphemeral!));
            break;
          case 'se':
            symmetric.mixKey(this.initiator
              ? dh(this.localStatic, this.remoteEphemeral!)
              : dh(this.localEphemeral, this.remoteStatic!));
            break;
        }
      }
      // Send empty payloads and authenticate received payloads without using them.
      if (writing) outgoing.push(symmetric.encrypt(empty));
      else symmetric.decrypt(incoming.subarray(offset));
    } catch (error) {
      this.failed = true;
      if (error instanceof Rejection && error.reason === 'decrypt') throw new Rejection('handshake');
      throw error;
    }
    this.step++;
    return Buffer.concat(outgoing);
  }

  write(): Buffer {
    return this.advance();
  }

  read(message: Buffer): void {
    this.advance(message);
  }

  transport(): Transport {
    if (!this.complete || this.split) throw new Error('Invalid Noise split');
    this.split = true;
    const [first, second] = this.symmetric.split();
    return {
      send: this.initiator ? first : second,
      receive: this.initiator ? second : first,
      hash: this.symmetric.hash,
    };
  }
}
