use std::collections::{BTreeMap, BTreeSet};

use serde_json::{json, Value};

use crate::{canonical, crypto, fields, lower_hex, state::Store, time, Result};

fn is_did(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|did| crypto::verifying_key(did).is_some())
}

fn is_digest(value: &Value) -> bool {
    value.as_str().is_some_and(|digest| lower_hex(digest, 64))
}

fn is_have(value: &Value) -> bool {
    fields(value, &["root", "seq", "digest", "conflict"], &[])
        && is_did(&value["root"])
        && time(&value["seq"]).is_some()
        && is_digest(&value["digest"])
        && value["conflict"]
            .as_array()
            .is_some_and(|list| list.len() <= 2 && list.iter().all(is_digest))
}

/// The type and the items of a message.
fn read(raw: &[u8]) -> Result<(String, Vec<Value>)> {
    if raw.len() > 524_288 {
        return Err("size");
    }
    let mut message = canonical::parse(raw)?;
    let kind = message["type"].as_str().ok_or("schema")?.to_owned();
    let (field, max, valid): (_, _, fn(&Value) -> bool) = match kind.as_str() {
        "have" => ("states", 64, is_have),
        "want" => ("roots", 64, is_did),
        "state" => ("records", 8, Value::is_string),
        "grant" => ("grants", 8, Value::is_string),
        _ => return Err("schema"),
    };
    if !fields(&message, &["t", "v", "type", field], &[])
        || message["t"] != "mist-auth"
        || message["v"] != 1
    {
        return Err("schema");
    }
    match message[field].take() {
        Value::Array(list) if list.len() <= max && list.iter().all(valid) => Ok((kind, list)),
        _ => Err("schema"),
    }
}

pub fn parse(raw: &[u8]) -> Result<Value> {
    read(raw).map(|(kind, list)| json!({"type": kind, "count": list.len()}))
}

/// What both sides send when a `capability` session starts.
pub fn open(store: &Store, shared: &[&str]) -> Value {
    let mut have = Vec::new();
    let mut want = Vec::new();
    for did in shared {
        match store.root(did) {
            Some(root) => {
                let (seq, digest) = root.latest();
                have.push(
                    json!({"root": did, "seq": seq, "digest": digest, "conflict": root.conflict()}),
                );
            }
            None => want.push(did),
        }
    }
    json!({"have": have, "want": want})
}

/// The roots to ask for, and the digests of the records to send.
pub fn answer(store: &Store, shared: &[&str], raw: &[u8]) -> Result<Value> {
    let (kind, items) = read(raw)?;
    let mut want = BTreeSet::new();
    let mut sends = BTreeMap::new();
    for item in &items {
        let did = match kind.as_str() {
            "have" => item["root"].as_str().unwrap(),
            "want" => item.as_str().unwrap(),
            _ => break,
        };
        if !shared.contains(&did) {
            continue;
        }
        let Some(root) = store.root(did) else {
            if kind == "have" {
                want.insert(did);
            }
            continue;
        };
        if kind == "have" {
            let (seq, digest) = (
                item["seq"].as_i64().unwrap(),
                item["digest"].as_str().unwrap(),
            );
            let conflict = item["conflict"].as_array().unwrap();
            let (own_seq, own_digest) = root.latest();
            let unseen_conflict = conflict.iter().any(|d| !root.holds(d.as_str().unwrap()));
            if (seq >= own_seq && !root.holds(digest)) || (!root.has_conflict() && unseen_conflict)
            {
                want.insert(did);
            }
            let peer_lacks = own_seq > seq
                || (root.has_conflict() && conflict.is_empty())
                || (own_seq == seq
                    && own_digest != digest
                    && !conflict.iter().any(|d| d == own_digest));
            if !peer_lacks {
                continue;
            }
        }
        sends.insert(did, root.to_share());
    }
    Ok(json!({"want": want, "sends": sends}))
}

/// The records to send unasked: those of the root that `peer` took over.
pub fn takeover(store: &Store, peer: &str) -> Value {
    let mut sends = BTreeMap::new();
    for did in store.roots() {
        if store
            .successors(did)
            .any(|(successor, _)| successor == peer)
        {
            sends.insert(did, store.root(did).unwrap().to_share());
        }
    }
    json!({ "sends": sends })
}

/// A request to reopen an expired `tunnel` grant, or the answer.
pub fn parse_reopen(raw: &[u8]) -> Result<Value> {
    if raw.len() > 1024 {
        return Err("size");
    }
    let message = canonical::parse(raw)?;
    let common = message["t"] == "mist-reopen" && message["v"] == 1 && message["use"] == "tunnel";
    match (message["type"].as_str(), message["state"].as_str()) {
        (Some("request"), None) if common && fields(&message, &["t", "v", "type", "use"], &[]) => {
            Ok(json!({"type": "request"}))
        }
        (Some("result"), Some(state @ ("pending" | "denied" | "unavailable")))
            if common && fields(&message, &["t", "v", "type", "use", "state"], &[]) =>
        {
            Ok(json!({"type": "result", "state": state}))
        }
        _ => Err("schema"),
    }
}
