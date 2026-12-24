use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::{crypto, grant, lower_hex, Result};

struct Secret {
    code: String,
    mac_key: [u8; 32],
}

fn secret(code: &str) -> Result<Secret> {
    let code: String = code
        .to_uppercase()
        .chars()
        .map(|c| match c {
            'I' | 'L' => '1',
            'O' => '0',
            c => c,
        })
        .filter(|c| c.is_ascii_digit() || (c.is_ascii_uppercase() && *c != 'U'))
        .collect();
    if code.len() != 16 {
        return Err("code");
    }
    let mac_key = Sha256::digest(format!("tc-did-pair-v1|mac|{code}")).into();
    Ok(Secret { code, mac_key })
}

pub fn derive(code: &str) -> Result<Value> {
    let secret = secret(code)?;
    let room = crypto::sha256(format!("tc-did-pair-v1|room|{}", secret.code).as_bytes());
    Ok(json!({
        "normalized": secret.code,
        "roomId": format!("tc-did-pair-{}", &room[..32]),
    }))
}

fn hmac(key: &[u8; 32], message: &[u8]) -> [u8; 32] {
    let pad = |byte: u8| {
        let mut block = [byte; 64];
        block.iter_mut().zip(key).for_each(|(b, k)| *b ^= k);
        block
    };
    let inner = Sha256::new().chain_update(pad(0x36)).chain_update(message);
    Sha256::new()
        .chain_update(pad(0x5c))
        .chain_update(inner.finalize())
        .finalize()
        .into()
}

fn open(message: &str, types: &[&str]) -> Result<Value> {
    let message: Value = serde_json::from_str(message).map_err(|_| "message")?;
    let known = message["type"].as_str().is_some_and(|t| types.contains(&t));
    if message["v"] != 2 || !known || !message["mac"].is_string() {
        return Err("message");
    }
    Ok(message)
}

fn check_mac(code: &str, message: &Value) -> Result<()> {
    let signed = crypto::signing_string("", message, "mac");
    // A product compares in constant time.
    if message["mac"] != URL_SAFE_NO_PAD.encode(hmac(&secret(code)?.mac_key, signed.as_bytes())) {
        return Err("mac");
    }
    Ok(())
}

pub fn read_request(code: &str, message: &str) -> Result<Value> {
    let request = open(message, &["tc-did-pair:request"])?;
    check_mac(code, &request)?;
    let valid = || -> Option<()> {
        crypto::verifying_key(request["leaf"].as_str()?)?;
        request["app"].as_str()?;
        let purposes = request["use"].as_array()?;
        let distinct = purposes
            .iter()
            .enumerate()
            .all(|(i, item)| item.is_string() && !purposes[..i].contains(item));
        (lower_hex(request["nonce"].as_str()?, 32)
            && (1..=16).contains(&purposes.len())
            && distinct)
            .then_some(())
    };
    valid().ok_or("schema")?;
    Ok(json!({"leaf": request["leaf"], "app": request["app"], "use": request["use"]}))
}

/// What the browser sent and is waiting for.
pub struct Pending<'a> {
    pub code: &'a str,
    pub leaf: &'a str,
    pub nonce: &'a str,
    pub purposes: &'a [&'a str],
}

pub fn read_response(pending: &Pending<'_>, message: &str, now: i64) -> Result<Value> {
    let response = open(message, &["tc-did-pair:response", "tc-did-pair:error"])?;
    if response["nonce"] != pending.nonce {
        return Err("nonce");
    }
    check_mac(pending.code, &response)?;
    if response["type"] == "tc-did-pair:error" {
        return Ok(json!({"error": response["code"]}));
    }
    let grants = response["grants"]
        .as_array()
        .filter(|grants| (1..=pending.purposes.len()).contains(&grants.len()))
        .ok_or("grants")?;
    let mut granted = Vec::new();
    for grant in grants {
        let purpose = grant["use"]
            .as_str()
            .filter(|p| pending.purposes.contains(p) && !granted.contains(p))
            .ok_or("grants")?;
        if grant["iss"] != grants[0]["iss"] {
            return Err("grants");
        }
        grant::verify_direct(grant, pending.leaf, now).map_err(|_| "grants")?;
        granted.push(purpose);
    }
    Ok(json!({"root": grants[0]["iss"], "use": granted}))
}
