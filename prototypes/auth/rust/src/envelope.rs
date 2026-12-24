use std::cmp::Ordering;

use serde_json::{json, Value};

use crate::{
    canonical, crypto,
    grant::{self, encode_segment},
    state::Store,
    time, Result, DAY, FIVE_MINUTES,
};

const DOMAIN: &str = "tc-signed-envelope/v2\n";
const TWO_MINUTES: i64 = 120_000;
const PEER_MAX: usize = 7_800;

pub struct Context<'a> {
    pub peer: bool,
    pub room: &'a str,
    pub sender: &'a str,
    pub own_node: &'a str,
    pub now: i64,
    pub verifier: &'a str,
    pub seen_nonces: &'a [Value],
    pub seen_digests: &'a [&'a str],
}

fn id(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| (1..=128).contains(&s.len()))
}

fn valid_type(name: &str) -> bool {
    let segments: Vec<_> = name.split(':').collect();
    let first = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    segments.len() >= 2
        && segments.iter().all(|s| {
            s.bytes().next().is_some_and(first)
                && s.bytes().all(|b| first(b) || matches!(b, b'.' | b'-'))
        })
}

fn shape(e: &Value, peer: bool) -> Option<()> {
    let object = e.as_object()?;
    let has = |key: &str| object.contains_key(key);
    if e["v"] != 2 || e["kind"] != if peer { "peer" } else { "record" } || !e["body"].is_object() {
        return None;
    }
    id(&e["type"]).filter(|name| valid_type(name))?;
    time(&e["ts"])?;
    for key in ["fromId", "personId"] {
        crypto::verifying_key(e[key].as_str()?)?;
    }
    crypto::signature(&e["signature"])?;
    if has("grant") && has("delegation") {
        return None;
    }
    for (key, max) in [("grant", 2_048), ("delegation", 1_024)] {
        if has(key) && !(e[key].is_object() && canonical::serialize(&e[key]).len() <= max) {
            return None;
        }
    }
    let record_fields = ["collection", "recordId", "rev", "op"];
    let peer_fields = ["roomId", "peerId", "toPeerId", "nonce"];
    if peer {
        id(&e["roomId"])?;
        id(&e["peerId"])?;
        if !(has("toPeerId") && e["toPeerId"].is_null()) {
            id(&e["toPeerId"])?;
        }
        crypto::decode(e["nonce"].as_str()?).filter(|nonce| nonce.len() == 16)?;
        (!record_fields.into_iter().any(has)).then_some(())
    } else {
        id(&e["collection"])?;
        id(&e["recordId"])?;
        time(&e["rev"]).filter(|rev| *rev > 0)?;
        (matches!(e["op"].as_str(), Some("put" | "delete")) && !peer_fields.into_iter().any(has))
            .then_some(())
    }
}

/// The signing string of a DelegationV1 covers exactly its five fields.
pub fn delegation_signing_string(d: &Value) -> String {
    canonical::serialize(
        &json!({"exp": d["exp"], "iat": d["iat"], "leaf": d["leaf"], "root": d["root"], "v": d["v"]}),
    )
}

/// `YYYY-MM-DDThh:mm:ss.sssZ`, the only form that may be issued.
fn parse_time(text: &str) -> Option<i64> {
    let mut digits = text.bytes();
    for expected in b"0000-00-00T00:00:00.000Z" {
        let byte = digits.next()?;
        if (*expected == b'0' && !byte.is_ascii_digit()) || (*expected != b'0' && byte != *expected)
        {
            return None;
        }
    }
    if digits.next().is_some() {
        return None;
    }
    let number = |from: usize, to: usize| text[from..to].parse::<i64>().unwrap();
    let (year, month, day) = (number(0, 4), number(5, 7), number(8, 10));
    // Days from civil, counting years from March.
    let (y, m) = if month > 2 {
        (year, month - 3)
    } else {
        (year - 1, month + 9)
    };
    let days = 365 * y + y / 4 - y / 100 + y / 400 + (153 * m + 2) / 5 + day - 1 - 719_468;
    let seconds = (number(11, 13) * 60 + number(14, 16)) * 60 + number(17, 19);
    Some(days * DAY + seconds * 1000 + number(20, 23))
}

fn valid_delegation(e: &Value, at: i64) -> Option<()> {
    let d = &e["delegation"];
    let (iat, exp) = (
        parse_time(d["iat"].as_str()?)?,
        parse_time(d["exp"].as_str()?)?,
    );
    if d["v"] != 1
        || d["root"] != e["personId"]
        || d["leaf"] != e["fromId"]
        || d["root"] == d["leaf"]
        || iat >= exp
        || exp - iat > 400 * DAY
        || !(iat - FIVE_MINUTES..=exp + FIVE_MINUTES).contains(&at)
    {
        return None;
    }
    crypto::verifying_key(d["root"].as_str()?)?
        .verify_strict(
            delegation_signing_string(d).as_bytes(),
            &crypto::signature(&d["sig"])?,
        )
        .ok()
}

/// Purpose, action and resource that the type stands for.
fn request(e: &Value) -> Option<(&'static str, &'static str, String)> {
    let peer = e["kind"] == "peer";
    match e["type"].as_str()? {
        "tc:profile" => Some(("profile", "publish", "*".into())),
        "tc:avatar" if peer => Some(("profile", "publish", encode_segment(e["roomId"].as_str()?))),
        "tc:test" => {
            let place = if peer { "roomId" } else { "collection" };
            Some(("chat", "post", encode_segment(e[place].as_str()?)))
        }
        _ => None,
    }
}

fn valid_grant(e: &Value, at: i64, verifier: &str, store: &Store) -> Option<()> {
    let grant = &e["grant"];
    let (purpose, action, resource) = request(e)?;
    if grant["rel"] != "device"
        || !grant["par"].is_null()
        || grant["iss"] != e["personId"]
        || grant["aud"] != e["fromId"]
        || grant.get("lim").is_some()
    {
        return None;
    }
    let context = grant::Context {
        at,
        time_proven: false,
        holder: e["fromId"].as_str()?,
        verifier,
        purpose,
        action,
        resource: &resource,
        trusted_roots: &[],
    };
    grant::verify(canonical::serialize(grant).as_bytes(), &context, store)
        .ok()
        .map(|_| ())
}

fn valid_ref(value: &Value) -> bool {
    let Some(text) = value.as_str().map(str::trim) else {
        return false;
    };
    let (cid, key) = text
        .split_once('.')
        .map_or((text, None), |(cid, key)| (cid, Some(key)));
    text.len() <= 128
        && !cid.is_empty()
        && cid
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'_' | b'-'))
        && key.is_none_or(|key| crypto::decode(key).is_some_and(|key| key.len() == 32))
}

// The body rules of tc:profile have their own fixtures (tc-profile.json) and are left out here.
fn authorise(e: &Value, person: &str, size: usize) -> Result<()> {
    match e["type"].as_str().unwrap() {
        "tc:profile" => {
            if e["collection"] != "tc:profile" || e["recordId"] != person || e["op"] != "put" {
                return Err("profile-authorisation");
            }
            if size > PEER_MAX {
                return Err("profile-size");
            }
        }
        "tc:avatar" => {
            if e["kind"] != "peer" {
                return Err("avatar-authorisation");
            }
            if !valid_ref(&e["body"]["vrmRef"]) {
                return Err("ref");
            }
        }
        "tc:test" => {}
        _ => return Err("type"),
    }
    Ok(())
}

pub fn verify(raw: &[u8], context: &Context<'_>, store: &Store) -> Result<Value> {
    if raw.len() > if context.peer { PEER_MAX } else { 57_344 } {
        return Err("size");
    }
    let e = canonical::parse(raw)?;
    shape(&e, context.peer).ok_or("schema")?;
    let now = context.now;
    let ts = e["ts"].as_i64().unwrap();
    if context.peer {
        if e["roomId"] != context.room {
            return Err("room");
        }
        if e["peerId"] != context.sender {
            return Err("sender");
        }
        if !e["toPeerId"].is_null() && e["toPeerId"] != context.own_node {
            return Err("recipient");
        }
        if (now - ts).abs() > TWO_MINUTES {
            return Err("freshness");
        }
    } else if ts - now > FIVE_MINUTES {
        return Err("future-ts");
    }

    let leaf = e["fromId"].as_str().unwrap();
    let message = crypto::signing_string(DOMAIN, &e, "signature");
    crypto::verifying_key(leaf)
        .unwrap()
        .verify_strict(
            message.as_bytes(),
            &crypto::signature(&e["signature"]).unwrap(),
        )
        .map_err(|_| "signature")?;

    let at = if context.peer { now } else { ts };
    let delegated = e.get("grant").is_some();
    let legacy = e.get("delegation").is_some();
    if delegated {
        valid_grant(&e, at, context.verifier, store).ok_or("grant")?;
    } else if legacy {
        valid_delegation(&e, at).ok_or("delegation")?;
    } else if e["personId"] != leaf {
        return Err("person");
    }
    let person = if delegated {
        e["personId"].as_str().unwrap()
    } else {
        leaf
    };

    let digest = crypto::digest(&e);
    if context.peer {
        let repeated = context.seen_nonces.iter().any(|seen| {
            let kept_from = seen["ts"]
                .as_i64()
                .max(seen["acceptedAt"].as_i64())
                .unwrap();
            ["roomId", "peerId", "fromId", "nonce"]
                .iter()
                .all(|key| seen[*key] == e[*key])
                && now <= kept_from + TWO_MINUTES
        });
        if repeated {
            return Err("nonce");
        }
    } else if context.seen_digests.contains(&digest.as_str()) {
        return Err("duplicate-digest");
    }
    authorise(&e, person, raw.len())?;
    Ok(json!({
        "identity": {"leaf": leaf, "person": person, "delegated": delegated, "legacyDelegation": legacy},
        "signingString": message,
        "signature": e["signature"],
        "digest": digest,
    }))
}

/// `Greater` when `a` wins. Both must have been verified.
pub fn compare_records(a: &[u8], b: &[u8]) -> Result<Ordering> {
    let order = |raw| -> Result<_> {
        let e = canonical::parse(raw)?;
        Ok((e["rev"].as_i64(), e["ts"].as_i64(), crypto::digest(&e)))
    };
    Ok(order(a)?.cmp(&order(b)?))
}
