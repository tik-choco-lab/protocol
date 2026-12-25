use std::collections::BTreeSet;

use serde_json::{json, Value};

use crate::{canonical, fields, lower_hex, time, Result, FIVE_MINUTES};

const MAX_BYTES: usize = 16_384;
const MAX_PREVIOUS: usize = 32;
/// Codes that devices bring along stop here, which leaves room for removals.
const MAX_JOINED: usize = 16;

fn is_code(value: &Value) -> bool {
    value
        .as_str()
        .and_then(|code| code.strip_prefix("tcv1-"))
        .is_some_and(|body| {
            body.len() == 26
                && body.bytes().all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
                && body.ends_with(['a', 'e', 'i', 'm', 'q', 'u', 'y', '4'])
        })
}

fn is_room(value: &Value) -> bool {
    value
        .as_str()
        .and_then(|room| room.strip_prefix("tce-"))
        .is_some_and(|id| lower_hex(id, 24))
}

fn is_hex(value: &Value, len: usize) -> bool {
    value.as_str().is_some_and(|text| lower_hex(text, len))
}

/// 1-64 items (previous codes: 0-32) that differ in `id`, a string `valid` vouches for.
fn list(value: &Value, max: usize, id: &str, valid: impl Fn(&Value) -> bool) -> bool {
    let Some(items) = value.as_array() else {
        return false;
    };
    let mut seen = BTreeSet::new();
    items.len() <= max
        && items.iter().all(|item| {
            let key = if id.is_empty() { item } else { &item[id] };
            valid(item) && key.as_str().is_some_and(|key| seen.insert(key))
        })
}

fn filled(value: &Value, id: &str, valid: impl Fn(&Value) -> bool) -> bool {
    value != &json!([]) && list(value, 64, id, valid)
}

fn valid(m: &Value) -> bool {
    let exact = |names: &[&str]| fields(m, &[&["t", "v", "type"], names].concat(), &[]);
    let slots = || {
        exact(&["room", "slots"])
            && is_room(&m["room"])
            && filled(&m["slots"], "", |slot| is_hex(slot, 32))
    };
    match m["type"].as_str() {
        Some("hello") => {
            exact(&["at", "code"])
                && match (&m["at"], &m["code"]) {
                    (Value::Null, Value::Null) => true,
                    (at, code) => is_code(code) && (at.is_null() || time(at).is_some()),
                }
        }
        Some("check" | "moved") => slots(),
        Some("host") => exact(&["rooms"]) && filled(&m["rooms"], "", is_room),
        Some("codes") => {
            exact(&["at", "code", "previous"])
                && time(&m["at"]).is_some()
                && is_code(&m["code"])
                && list(&m["previous"], MAX_PREVIOUS, "code", |p| {
                    fields(p, &["code", "sealed"], &[])
                        && is_code(&p["code"])
                        && p["code"] != m["code"]
                        && p["sealed"].is_boolean()
                })
        }
        Some("heads") => {
            exact(&["room", "heads"])
                && is_room(&m["room"])
                && filled(&m["heads"], "slot", |h| {
                    fields(h, &["slot", "head"], &[])
                        && is_hex(&h["slot"], 32)
                        && (h["head"].is_null() || is_hex(&h["head"], 64))
                })
        }
        Some("hosted") => {
            exact(&["rooms"])
                && filled(&m["rooms"], "room", |r| {
                    fields(r, &["room", "state"], &[])
                        && is_room(&r["room"])
                        && matches!(
                            r["state"].as_str(),
                            Some("ready" | "rooms-full" | "storage-full")
                        )
                })
        }
        _ => false,
    }
}

fn read(raw: &[u8]) -> Result<Value> {
    if raw.len() > MAX_BYTES {
        return Err("size");
    }
    let message = canonical::parse(raw)?;
    if message["t"] != "mist-vault" || message["v"] != 1 || !valid(&message) {
        return Err("schema");
    }
    Ok(message)
}

fn read_as(kind: &str, raw: &[u8]) -> Result<Value> {
    read(raw).and_then(|m| {
        if m["type"] == kind {
            Ok(m)
        } else {
            Err("schema")
        }
    })
}

pub fn parse(raw: &[u8]) -> Result<Value> {
    read(raw).map(|message| json!({"type": message["type"]}))
}

#[derive(Clone)]
pub struct Set {
    at: i64,
    code: String,
    /// Newest first, with whether it is read-only.
    previous: Vec<(String, bool)>,
}

impl Set {
    /// `None` for a root that has not handed out any code.
    pub fn read(value: &Value) -> Option<Self> {
        Some(Self {
            at: value["at"].as_i64()?,
            code: value["code"].as_str()?.into(),
            previous: value["previous"]
                .as_array()?
                .iter()
                .map(|p| Some((p["code"].as_str()?.into(), p["sealed"].as_bool()?)))
                .collect::<Option<_>>()?,
        })
    }

    pub fn json(&self) -> Value {
        let previous: Vec<_> = self
            .previous
            .iter()
            .map(|(code, sealed)| json!({"code": code, "sealed": sealed}))
            .collect();
        json!({"at": self.at, "code": self.code, "previous": previous})
    }

    fn lists(&self, code: &str) -> bool {
        self.code == code || self.previous.iter().any(|(known, _)| known == code)
    }

    /// Start using `code`; everything handed out before becomes read-only.
    fn replace(&mut self, at: i64, code: &str) {
        let old = std::mem::replace(&mut self.code, code.into());
        self.previous.insert(0, (old, true));
        self.previous.iter_mut().for_each(|p| p.1 = true);
        self.at = at;
    }

    /// A device was removed.
    pub fn remove_device(mut self, now: i64, new_code: &str) -> Self {
        self.replace(now.max(self.at + 1), new_code);
        self.previous.truncate(MAX_PREVIOUS);
        self
    }
}

/// The set after a `hello`, and whether to answer with it. `clean`: no device
/// was ever removed and this root succeeds nobody.
pub fn hello(
    set: Option<Set>,
    clean: bool,
    now: i64,
    new_code: &str,
    raw: &[u8],
) -> Result<(Set, bool)> {
    let message = read_as("hello", raw)?;
    let at = message["at"].as_i64();
    let code = message["code"].as_str();
    if at.is_some_and(|at| at > now + FIVE_MINUTES) {
        return Err("future");
    }
    let after_theirs = at.map_or(now, |at| now.max(at + 1));

    let Some(mut set) = set else {
        let (current, previous) = match code {
            None => (new_code, vec![]),
            Some(code) if at.is_none() && clean => (code, vec![]),
            Some(code) => (new_code, vec![(code.into(), false)]),
        };
        let first = Set {
            at: after_theirs,
            code: current.into(),
            previous,
        };
        return Ok((first, true));
    };

    let unknown = code.filter(|code| !set.lists(code));
    if at.is_some_and(|at| at > set.at) {
        set.replace(after_theirs, new_code);
        if let Some(code) = unknown {
            set.previous.insert(0, (code.into(), false));
        }
        set.previous.truncate(MAX_PREVIOUS);
        return Ok((set, true));
    }
    if code == Some(&set.code) {
        let behind = at != Some(set.at);
        return Ok((set, behind));
    }
    if let Some(code) = unknown.filter(|_| set.previous.len() < MAX_JOINED) {
        set.previous.insert(0, (code.into(), false));
        set.at = now.max(set.at + 1);
    }
    Ok((set, true))
}

/// The set a device takes from `peer`. `held`: the root and time of its last set.
pub fn take(
    root: Option<&str>,
    peer: &str,
    held: Option<(&str, i64)>,
    now: i64,
    raw: &[u8],
) -> Result<Set> {
    let set = Set::read(&read_as("codes", raw)?).ok_or("schema")?;
    if root != Some(peer) {
        return Err("not-root");
    }
    if set.at > now + FIVE_MINUTES {
        return Err("future");
    }
    if held.is_some_and(|(from, at)| from == peer && set.at <= at) {
        return Err("stale");
    }
    Ok(set)
}
