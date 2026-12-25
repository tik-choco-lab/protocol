use ed25519_dalek::{Signature, VerifyingKey};
use serde_json::{json, Value};

use crate::{canonical, crypto, fields, lower_hex, state::Store, strings, time, Result, DAY};

pub const DOMAIN: &str = "mist-grant/v1\n";
const LIMITS: [&str; 3] = ["max_requests", "max_output_chars", "max_stored_bytes"];

pub struct Context<'a> {
    pub at: i64,
    pub time_proven: bool,
    pub holder: &'a str,
    pub verifier: &'a str,
    pub purpose: &'a str,
    pub action: &'a str,
    pub resource: &'a str,
    pub trusted_roots: &'a [&'a str],
}

struct Grant<'a> {
    value: &'a Value,
    issuer: &'a str,
    audience: &'a str,
    resource: &'a str,
    purpose: &'a str,
    actions: Vec<&'a str>,
    verifiers: Option<Vec<&'a str>>,
    limit: Option<&'a Value>,
    device: bool,
    nbf: i64,
    exp: i64,
    key: VerifyingKey,
    signature: Signature,
}

fn shape(value: &Value) -> Option<Grant<'_>> {
    let required = [
        "t", "v", "id", "iss", "aud", "rel", "use", "act", "res", "nbf", "exp", "par", "sig",
    ];
    if !fields(value, &required, &["to", "lim"])
        || value["t"] != "mist-grant"
        || value["v"] != 1
        || !lower_hex(value["id"].as_str()?, 32)
        || !(value["par"].is_null() || value["par"].is_object())
    {
        return None;
    }
    let issuer = value["iss"].as_str()?;
    let audience = value["aud"].as_str()?;
    let key = crypto::verifying_key(issuer)?;
    crypto::verifying_key(audience)?;
    let nbf = time(&value["nbf"])?;
    let exp = time(&value["exp"])?;
    let purpose = value["use"].as_str()?;
    let resource = value["res"].as_str()?;
    if issuer == audience || nbf >= exp || !valid_resource(resource) {
        return None;
    }
    let device = match value["rel"].as_str()? {
        "device" => true,
        "guest" => false,
        _ => return None,
    };
    let mut verifiers = None;
    if let Some(to) = value.get("to") {
        let list = strings(to, 8)?;
        for did in &list {
            crypto::verifying_key(did)?;
        }
        verifiers = Some(list);
    }
    let limit = value.get("lim");
    if let Some(limit) = limit {
        if !fields(limit, &["period"], &LIMITS)
            || !matches!(limit["period"].as_str(), Some("day" | "month" | "total"))
            || !LIMITS.iter().any(|key| limit.get(key).is_some())
            || LIMITS
                .iter()
                .filter_map(|key| limit.get(key))
                .any(|n| time(n).is_none())
        {
            return None;
        }
    }
    Some(Grant {
        value,
        issuer,
        audience,
        resource,
        purpose,
        actions: strings(&value["act"], 8)?,
        verifiers,
        limit,
        device,
        nbf,
        exp,
        key,
        signature: crypto::signature(&value["sig"])?,
    })
}

fn policy(purpose: &str) -> Result<(&'static [&'static str], bool, i64)> {
    let entry: (&[_], _, _) = match purpose {
        "chat" => (&["post"], false, 14),
        "profile" => (&["publish"], false, 14),
        "ai" => (&["infer"], true, 14),
        "escrow" => (&["read", "write"], true, 14),
        "sync" => (&["exchange"], false, 14),
        "tunnel" => (&["connect", "stdio"], true, 1),
        "file-sign" => (&["sign"], false, 14),
        "agreement" => (&["accept"], false, 1),
        _ => return Err("unknown-purpose"),
    };
    Ok((entry.0, entry.1, entry.2 * DAY))
}

fn valid_resource(resource: &str) -> bool {
    if resource.len() > 512 {
        return false;
    }
    let segments: Vec<_> = resource.split('/').collect();
    if segments.len() > 8 {
        return false;
    }
    let (last, prefix) = segments.split_last().unwrap();
    prefix.iter().all(|s| segment(s)) && (*last == "*" || segment(last))
}

fn plain(byte: u8) -> bool {
    matches!(byte, b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'.' | b'_' | b'~' | b':' | b'-')
}

/// Writes any text, such as a room name, as one resource segment.
pub fn encode_segment(text: &str) -> String {
    text.bytes()
        .map(|byte| match byte {
            byte if plain(byte) => char::from(byte).to_string(),
            byte => format!("%{byte:02X}"),
        })
        .collect()
}

fn segment(segment: &str) -> bool {
    let upper_hex = |byte| matches!(byte, b'0'..=b'9' | b'A'..=b'F');
    let mut bytes = segment.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    while let Some((&byte, rest)) = bytes.split_first() {
        if plain(byte) {
            bytes = rest;
            decoded.push(byte);
        } else if let [b'%', a, b, rest @ ..] = bytes {
            if !upper_hex(*a) || !upper_hex(*b) {
                return false;
            }
            let mut octet = [0];
            hex::decode_to_slice([*a, *b], &mut octet).unwrap();
            if plain(octet[0]) {
                return false;
            }
            bytes = rest;
            decoded.push(octet[0]);
        } else {
            return false;
        }
    }
    !decoded.is_empty() && std::str::from_utf8(&decoded).is_ok()
}

fn contains(parent: &str, child: &str) -> bool {
    parent == "*"
        || parent == child
        || parent
            .strip_suffix('*')
            .is_some_and(|prefix| prefix.ends_with('/') && child.starts_with(prefix))
}

fn narrower(child: &Grant<'_>, parent: &Grant<'_>) -> bool {
    child.issuer == parent.audience
        && child.purpose == parent.purpose
        && child.actions.iter().all(|a| parent.actions.contains(a))
        && contains(parent.resource, child.resource)
        && child.nbf >= parent.nbf
        && child.exp <= parent.exp
        && parent.verifiers.as_ref().is_none_or(|allowed| {
            child
                .verifiers
                .as_ref()
                .is_some_and(|child| child.iter().all(|did| allowed.contains(did)))
        })
        && parent.limit.is_none_or(|limit| {
            child.limit.is_some_and(|child| {
                limit["period"] == child["period"]
                    && LIMITS
                        .iter()
                        .filter_map(|key| Some((key, limit[*key].as_i64()?)))
                        .all(|(key, max)| child[*key].as_i64().is_some_and(|n| n <= max))
            })
        })
}

fn revoked(chain: &[Grant<'_>], store: &Store, ctx: &Context<'_>) -> bool {
    let entry = &chain[0];
    let id = entry.value["id"].as_str().unwrap();
    let historical = ctx.time_proven && matches!(ctx.purpose, "file-sign" | "agreement");
    chain.iter().any(|grant| {
        store.root(grant.issuer).is_some_and(|root| {
            root.revocation_overflow
                || [
                    root.revoked_devices.get(entry.audience).copied(),
                    root.revoked_grants.get(id).copied(),
                    store.retired_at(grant.issuer),
                ]
                .into_iter()
                .flatten()
                .any(|at| !historical || ctx.at >= at)
        })
    })
}

/// Checks a `device` grant without parent for its own operation: form, receiver, time and signature.
pub fn verify_direct(value: &Value, holder: &str, at: i64) -> Result<()> {
    let raw = canonical::serialize(value);
    if raw.len() > 8192 {
        return Err("size");
    }
    let grant = shape(value).ok_or("schema")?;
    let (actions, _, lifetime) = policy(grant.purpose)?;
    if !grant.actions.iter().all(|action| actions.contains(action)) {
        return Err("unknown-action");
    }
    if !grant.device || !value["par"].is_null() {
        return Err("rel");
    }
    if grant.exp - grant.nbf > lifetime {
        return Err("lifetime");
    }
    if at < grant.nbf - 120_000 || at >= grant.exp {
        return Err("time");
    }
    if grant.audience != holder {
        return Err("audience");
    }
    let message = crypto::signing_string(DOMAIN, value, "sig");
    grant
        .key
        .verify_strict(message.as_bytes(), &grant.signature)
        .map_err(|_| "signature")
}

pub fn verify(raw: &[u8], context: &Context<'_>, store: &Store) -> Result<Value> {
    if raw.len() > 8192 {
        return Err("size");
    }
    let value = canonical::parse(raw)?;
    let mut chain = Vec::new();
    let mut current = &value;
    loop {
        if chain.len() == 3 {
            return Err("depth");
        }
        let grant = shape(current).ok_or("schema")?;
        let (actions, allows_guest, lifetime) = policy(grant.purpose)?;
        if !grant.actions.iter().all(|action| actions.contains(action)) {
            return Err("unknown-action");
        }
        let parent = &current["par"];
        if (!grant.device && !allows_guest) || (grant.device && parent["rel"] == "device") {
            return Err("rel");
        }
        if grant.exp - grant.nbf > lifetime {
            return Err("lifetime");
        }
        chain.push(grant);
        if parent.is_null() {
            break;
        }
        current = parent;
    }
    let mut audience = context.holder;
    for (index, grant) in chain.iter().enumerate() {
        if context.at < grant.nbf - 120_000 || context.at >= grant.exp {
            return Err("time");
        }
        if grant.audience != audience {
            return Err("audience");
        }
        if grant.purpose != context.purpose {
            return Err("purpose");
        }
        if !grant.actions.contains(&context.action) {
            return Err("action");
        }
        if !contains(grant.resource, context.resource) {
            return Err("resource");
        }
        if grant
            .verifiers
            .as_ref()
            .is_some_and(|to| !to.contains(&context.verifier))
        {
            return Err("verifier");
        }
        if revoked(&chain[index..], store, context) {
            return Err("revoked");
        }
        if chain
            .get(index + 1)
            .is_some_and(|parent| !narrower(grant, parent))
        {
            return Err("attenuation");
        }
        let message = crypto::signing_string(DOMAIN, grant.value, "sig");
        grant
            .key
            .verify_strict(message.as_bytes(), &grant.signature)
            .map_err(|_| "signature")?;
        audience = grant.issuer;
    }
    let authority = chain.last().unwrap().issuer;
    let guest = chain.iter().find(|grant| !grant.device);
    if guest.is_some() && !context.trusted_roots.contains(&authority) {
        return Err("untrusted-root");
    }
    check_states(&chain, authority, context, store)?;
    Ok(json!({
        "holder": context.holder,
        "person": guest.map_or(authority, |grant| grant.audience),
        "authority": authority
    }))
}

fn check_states(
    chain: &[Grant<'_>],
    authority: &str,
    context: &Context<'_>,
    store: &Store,
) -> Result<()> {
    let required = matches!(context.purpose, "tunnel" | "agreement");
    if !required && context.purpose != "file-sign" {
        return Ok(());
    }
    let mut issuers = vec![authority];
    for grant in chain.iter().rev().filter(|grant| grant.device) {
        if !issuers.contains(&grant.issuer) {
            issuers.push(grant.issuer);
        }
    }
    for issuer in issuers {
        let root = store.root(issuer);
        let record = root.and_then(|root| root.record_at(context.at));
        if required && record.is_none() {
            return Err("state-unavailable");
        }
        if root.is_some_and(|root| root.has_conflict()) {
            return Err("state-conflict");
        }
        if !required {
            continue;
        }
        let record = record.unwrap();
        if record["ts"].as_i64().unwrap() < context.at - DAY {
            return Err("state-stale");
        }
        let devices = record["devices"].as_array().unwrap();
        for grant in chain
            .iter()
            .filter(|grant| grant.device && grant.issuer == issuer)
        {
            if !devices.iter().any(|entry| entry["did"] == grant.audience) {
                return Err("device-unlisted");
            }
        }
    }
    Ok(())
}
