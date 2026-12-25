//! Independent draft-spec prototype. Do not use in production.

pub mod canonical;
pub mod crypto;
pub mod envelope;
pub mod grant;
pub mod message;
pub mod pairing;
pub mod session;
pub mod state;
pub mod vault;

use serde_json::Value;

pub type Result<T> = std::result::Result<T, &'static str>;

const DAY: i64 = 86_400_000;
const FIVE_MINUTES: i64 = 300_000;

fn fields(value: &Value, required: &[&str], optional: &[&str]) -> bool {
    value.as_object().is_some_and(|object| {
        required.iter().all(|key| object.contains_key(*key))
            && object
                .keys()
                .all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))
    })
}

fn strings(value: &Value, max: usize) -> Option<Vec<&str>> {
    let items = value.as_array()?;
    if items.is_empty() || items.len() > max {
        return None;
    }
    let items = items
        .iter()
        .map(Value::as_str)
        .collect::<Option<Vec<_>>>()?;
    items
        .windows(2)
        .all(|pair| pair[0].encode_utf16().cmp(pair[1].encode_utf16()).is_lt())
        .then_some(items)
}

fn time(value: &Value) -> Option<i64> {
    value
        .as_i64()
        .filter(|n| (0..=canonical::MAX_INTEGER).contains(n))
}

fn lower_hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}
