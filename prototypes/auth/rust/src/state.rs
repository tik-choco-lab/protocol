use std::collections::{BTreeMap, BTreeSet};

use ed25519_dalek::{SigningKey, VerifyingKey};
use serde_json::{json, Value};

use crate::{canonical, crypto, fields, lower_hex, time, Result, DAY, FIVE_MINUTES};

pub const DOMAIN: &str = "mist-state/v1\n";
const MAX_REVOCATIONS: usize = 1024;

#[derive(Clone)]
struct Record {
    document: Value,
    digest: String,
}

impl Record {
    fn root(&self) -> &str {
        self.document["root"].as_str().unwrap()
    }

    fn seq(&self) -> i64 {
        self.document["seq"].as_i64().unwrap()
    }

    fn ts(&self) -> i64 {
        self.document["ts"].as_i64().unwrap()
    }

    fn next(&self) -> Option<&str> {
        self.document["next"].as_str()
    }

    fn pred(&self) -> Option<(&str, i64)> {
        let pred = &self.document["pred"];
        Some((pred["root"].as_str()?, pred["at"].as_i64()?))
    }

    fn revocations(&self, category: &str) -> &[Value] {
        self.document["revoked"][category].as_array().unwrap()
    }

    fn conflicts_with(&self, other: &Self) -> bool {
        let (older, newer) = if self.seq() < other.seq() {
            (self, other)
        } else {
            (other, self)
        };
        older.seq() == newer.seq()
            || (older.seq() + 1 == newer.seq() && newer.document["prev"] != older.digest)
            || (older.next().is_some() && older.next() != newer.next())
            || older.pred() != newer.pred()
    }

    fn verify(&self, key: &VerifyingKey) -> Result<()> {
        let message = crypto::signing_string(DOMAIN, &self.document, "sig");
        let signature = crypto::signature(&self.document["sig"]).ok_or("schema")?;
        key.verify_strict(message.as_bytes(), &signature)
            .map_err(|_| "signature")
    }
}

fn parse(raw: &[u8]) -> Result<(Record, VerifyingKey)> {
    if raw.len() > 49_152 {
        return Err("size");
    }
    let value = canonical::parse(raw)?;
    let key = shape(&value).ok_or("schema")?;
    let digest = crypto::digest(&value);
    Ok((
        Record {
            document: value,
            digest,
        },
        key,
    ))
}

fn shape(value: &Value) -> Option<VerifyingKey> {
    let required = [
        "t", "v", "root", "seq", "ts", "prev", "next", "pred", "devices", "revoked", "sig",
    ];
    if !fields(value, &required, &[]) || value["t"] != "mist-state" || value["v"] != 1 {
        return None;
    }
    let root = value["root"].as_str()?;
    let key = crypto::verifying_key(root)?;
    let seq = time(&value["seq"])?;
    let deadline = time(&value["ts"])? + FIVE_MINUTES;
    if seq == 0 || (seq == 1) != value["prev"].is_null() {
        return None;
    }
    for key in ["prev", "next"] {
        if !value[key].is_null() && !lower_hex(value[key].as_str()?, 64) {
            return None;
        }
    }

    let pred = &value["pred"];
    if !pred.is_null() {
        if !fields(pred, &["root", "at"], &[]) || pred["root"] == root {
            return None;
        }
        crypto::verifying_key(pred["root"].as_str()?)?;
        time(&pred["at"])?;
    }

    let revoked = &value["revoked"];
    if !fields(revoked, &["devices", "grants"], &[]) {
        return None;
    }
    let devices = sorted_entries(&value["devices"], "did", 64)?;
    let revoked_devices = sorted_entries(&revoked["devices"], "did", 256)?;
    let revoked_grants = sorted_entries(&revoked["grants"], "id", 128)?;

    for (did, entry) in &devices {
        if !fields(entry, &["did", "kind", "added"], &[])
            || *did == root
            || !matches!(entry["kind"].as_str(), Some("browser" | "native"))
            || time(&entry["added"])? > deadline
            || revoked_devices
                .binary_search_by_key(did, |(id, _)| *id)
                .is_ok()
        {
            return None;
        }
        crypto::verifying_key(did)?;
    }

    for (did, entry) in revoked_devices {
        if !fields(entry, &["did", "at"], &[]) || did == root || time(&entry["at"])? > deadline {
            return None;
        }
        crypto::verifying_key(did)?;
    }
    for (id, entry) in revoked_grants {
        if !fields(entry, &["id", "at"], &[])
            || !lower_hex(id, 32)
            || time(&entry["at"])? > deadline
        {
            return None;
        }
    }
    crypto::signature(&value["sig"])?;
    Some(key)
}

fn sorted_entries<'a>(
    value: &'a Value,
    key: &str,
    max: usize,
) -> Option<Vec<(&'a str, &'a Value)>> {
    let array = value.as_array()?;
    if array.len() > max {
        return None;
    }
    let entries = array
        .iter()
        .map(|entry| Some((entry[key].as_str()?, entry)))
        .collect::<Option<Vec<_>>>()?;
    entries
        .windows(2)
        .all(|pair| pair[0].0 < pair[1].0)
        .then_some(entries)
}

#[derive(Default)]
pub struct Store(BTreeMap<String, Root>);

#[derive(Default)]
pub(crate) struct Root {
    records: BTreeMap<i64, Record>,
    evidence: Option<[Record; 2]>,
    next: BTreeSet<String>,
    predecessors: BTreeMap<String, i64>,
    pub revocation_overflow: bool,
    pub revoked_devices: BTreeMap<String, i64>,
    pub revoked_grants: BTreeMap<String, i64>,
}

impl Root {
    pub fn record_at(&self, at: i64) -> Option<&Value> {
        self.records
            .values()
            .rev()
            .find(|record| record.ts() <= at + FIVE_MINUTES)
            .map(|record| &record.document)
    }

    pub fn has_conflict(&self) -> bool {
        self.evidence.is_some()
    }

    /// Number and digest of the record with the highest number.
    pub fn latest(&self) -> (i64, &str) {
        let (seq, record) = self.records.last_key_value().unwrap();
        (*seq, &record.digest)
    }

    /// Digests of the first two contradicting records, ascending.
    pub fn conflict(&self) -> Vec<&str> {
        let mut digests: Vec<_> = self.evidence.iter().flatten().map(|r| &*r.digest).collect();
        digests.sort_unstable();
        digests
    }

    pub fn holds(&self, digest: &str) -> bool {
        let evidence = self.evidence.iter().flatten();
        self.records
            .values()
            .chain(evidence)
            .any(|r| r.digest == digest)
    }

    /// Digests of the records that a peer needs, ascending.
    pub fn to_share(&self) -> BTreeSet<&str> {
        let ids = |record: &'_ Record| -> Vec<String> {
            let devices = record.revocations("devices").iter().map(|e| &e["did"]);
            let grants = record.revocations("grants").iter().map(|e| &e["id"]);
            devices.chain(grants).map(Value::to_string).collect()
        };
        let (_, latest) = self.records.last_key_value().unwrap();
        let mut shared = BTreeSet::new();
        let mut covered = BTreeSet::new();
        for record in std::iter::once(latest).chain(self.evidence.iter().flatten()) {
            shared.insert(&*record.digest);
            covered.extend(ids(record));
        }
        for record in self.records.values().rev() {
            let ids = ids(record);
            if ids.iter().any(|id| !covered.contains(id)) {
                shared.insert(&*record.digest);
                covered.extend(ids);
            }
        }
        shared
    }

    fn snapshot<'a>(&self, successors: impl Iterator<Item = (&'a str, i64)>) -> Value {
        let (_, latest) = self.records.last_key_value().unwrap();
        let successors: Vec<_> = successors.collect();
        json!({
            "latestSeq": latest.seq(),
            "latestDigest": latest.digest,
            "conflict": self.has_conflict(),
            "successors": successors.iter().map(|(did, _)| did).collect::<Vec<_>>(),
            "retiredAt": successors.iter().map(|(_, at)| at).min(),
            "revokedDevices": self.revoked_devices.iter().map(|(did, at)| json!({"did": did, "at": at})).collect::<Vec<_>>(),
            "revokedGrants": self.revoked_grants.iter().map(|(id, at)| json!({"id": id, "at": at})).collect::<Vec<_>>(),
        })
    }
}

impl Store {
    pub(crate) fn root(&self, did: &str) -> Option<&Root> {
        self.0.get(did)
    }

    pub fn roots(&self) -> impl Iterator<Item = &str> {
        self.0.keys().map(String::as_str)
    }

    pub fn successors<'a>(&'a self, did: &'a str) -> impl Iterator<Item = (&'a str, i64)> {
        let predecessor = self.root(did);
        self.0.iter().filter_map(move |(candidate, root)| {
            let at = root.predecessors.get(did)?;
            predecessor?
                .next
                .contains(&crypto::sha256(candidate.as_bytes()))
                .then_some((candidate.as_str(), *at))
        })
    }

    pub(crate) fn retired_at(&self, did: &str) -> Option<i64> {
        self.successors(did).map(|(_, at)| at).min()
    }

    pub fn ingest(&mut self, raw: &[u8], known_roots: &[&str], now: i64) -> Result<Value> {
        let (record, key) = parse(raw)?;
        let root = record.root().to_owned();
        if !known_roots.contains(&root.as_str()) {
            let predecessor = record
                .pred()
                .and_then(|(did, _)| self.root(did))
                .ok_or("unknown-root")?;
            if !predecessor.next.contains(&crypto::sha256(root.as_bytes())) {
                return Err("succession");
            }
        }
        record.verify(&key)?;
        if record.ts() > now + FIVE_MINUTES {
            return Err("future-ts");
        }
        if self.0.len() >= 1024 && !self.0.contains_key(&root) {
            return Err("root-limit");
        }

        let store = self.0.entry(root).or_default();
        let seq = record.seq();
        let digest = record.digest.clone();
        let outcome = if store
            .records
            .get(&seq)
            .is_some_and(|old| old.digest == digest)
            || store
                .evidence
                .iter()
                .flatten()
                .any(|old| old.digest == digest)
        {
            "duplicate"
        } else {
            store.revocation_overflow |= union(
                &mut store.revoked_devices,
                record.revocations("devices"),
                "did",
            );
            store.revocation_overflow |= union(
                &mut store.revoked_grants,
                record.revocations("grants"),
                "id",
            );
            if let Some(next) = record.next() {
                store.next.insert(next.to_owned());
            }
            if let Some((did, at)) = record.pred() {
                store
                    .predecessors
                    .entry(did.to_owned())
                    .and_modify(|old| *old = (*old).min(at))
                    .or_insert(at);
            }
            if let Some(other) = store
                .records
                .values()
                .find(|other| record.conflicts_with(other))
            {
                store
                    .evidence
                    .get_or_insert_with(|| [other.clone(), record]);
                "conflict"
            } else {
                let updated = store
                    .records
                    .last_key_value()
                    .is_none_or(|(&latest, _)| seq > latest);
                store.records.insert(seq, record);
                if store.records.len() > 16 {
                    store.records.pop_first();
                }
                if updated {
                    "updated"
                } else {
                    "stale"
                }
            }
        };
        Ok(json!({"outcome": outcome, "digest": digest}))
    }

    pub fn snapshot(&self) -> Value {
        Value::Object(
            self.0
                .iter()
                .map(|(did, root)| (did.clone(), root.snapshot(self.successors(did))))
                .collect(),
        )
    }
}

fn union(map: &mut BTreeMap<String, i64>, entries: &[Value], key: &str) -> bool {
    for entry in entries {
        let id = entry[key].as_str().unwrap().to_owned();
        let at = entry["at"].as_i64().unwrap();
        map.entry(id)
            .and_modify(|old| *old = (*old).min(at))
            .or_insert(at);
    }
    let overflow = map.len() > MAX_REVOCATIONS;
    // Keep the same capped subset in every arrival order.
    while map.len() > MAX_REVOCATIONS {
        map.pop_last();
    }
    overflow
}

pub fn revocation_document(raw: &[u8], key: &SigningKey) -> Result<(String, Value)> {
    let (record, root_key) = parse(raw)?;
    record.verify(&root_key)?;
    if root_key != key.verifying_key() {
        return Err("signature");
    }
    let revoked = record.revocations("devices");
    if revoked.is_empty() {
        return Err("empty");
    }
    let entries = revoked.iter().map(|entry| {
        Ok(json!({"leaf": entry["did"], "revokedAt": timestamp(entry["at"].as_i64().unwrap())?}))
    }).collect::<Result<Vec<_>>>()?;
    let mut document = json!({
        "type": "tc-sign:revocation",
        "v": 1,
        "fromId": record.root(),
        "issuedAt": timestamp(record.document["ts"].as_i64().unwrap())?,
        "revoked": entries,
    });
    let message = crypto::signing_string("", &document, "signature");
    document["signature"] = json!(crypto::sign(key, message.as_bytes()));
    Ok((message, document))
}

fn timestamp(ms: i64) -> Result<String> {
    let is_leap = |year| year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let mut days = ms / DAY;
    let cycles = days / 146_097;
    let mut year = 1970 + cycles * 400;
    days %= 146_097;
    while days >= 365 + i64::from(is_leap(year)) {
        days -= 365 + i64::from(is_leap(year));
        year += 1;
    }
    if year > 9999 {
        return Err("time");
    }
    let months = [
        31,
        28 + i64::from(is_leap(year)),
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    let mut month = 1;
    for length in months {
        if days < length {
            break;
        }
        days -= length;
        month += 1;
    }
    let day = days + 1;
    let hour = ms / 3_600_000 % 24;
    let minute = ms / 60_000 % 60;
    let second = ms / 1000 % 60;
    let millis = ms % 1000;
    Ok(format!(
        "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z"
    ))
}
