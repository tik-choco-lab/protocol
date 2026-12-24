use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::canonical;

pub fn dummy_key(seed: u8) -> SigningKey {
    SigningKey::from_bytes(&[seed; 32])
}

pub fn did(key: &VerifyingKey) -> String {
    let mut bytes = [0; 34];
    bytes[..2].copy_from_slice(&[0xed, 1]);
    bytes[2..].copy_from_slice(key.as_bytes());
    format!("did:key:z{}", bs58::encode(bytes).into_string())
}

pub fn verifying_key(did: &str) -> Option<VerifyingKey> {
    if did.len() != 56 {
        return None;
    }
    let mut bytes = [0; 34];
    let size = bs58::decode(did.strip_prefix("did:key:z")?)
        .onto(&mut bytes)
        .ok()?;
    if size != bytes.len() || bytes[..2] != [0xed, 1] {
        return None;
    }
    let compressed: [u8; 32] = bytes[2..].try_into().ok()?;
    let mut y = compressed;
    y[31] &= 0x7f;
    let mut modulus = [0xff; 32];
    modulus[0] = 0xed;
    modulus[31] = 0x7f;
    if y.iter().rev().cmp(modulus.iter().rev()).is_ge() {
        return None;
    }
    let key = VerifyingKey::from_bytes(&compressed).ok()?;
    (!key.is_weak()).then_some(key)
}

pub(crate) fn decode(text: &str) -> Option<Vec<u8>> {
    let bytes = URL_SAFE_NO_PAD.decode(text).ok()?;
    (URL_SAFE_NO_PAD.encode(&bytes) == text).then_some(bytes)
}

pub(crate) fn signature(value: &Value) -> Option<Signature> {
    Signature::from_slice(&decode(value.as_str()?)?).ok()
}

pub fn sign(key: &SigningKey, message: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(key.sign(message).to_bytes())
}

pub fn signing_string(prefix: &str, value: &Value, signature_field: &str) -> String {
    let mut unsigned = value.clone();
    unsigned.as_object_mut().unwrap().remove(signature_field);
    format!("{prefix}{}", canonical::serialize(&unsigned))
}

pub fn sha256(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub fn digest(value: &Value) -> String {
    sha256(canonical::serialize(value).as_bytes())
}
