use std::{fs, path::Path};

use auth_draft::{
    canonical, crypto, envelope, grant, message, pairing, session, state, vault, Result,
};
use serde_json::{json, Value};

fn load(name: &str) -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../docs/data-contracts/test-vectors")
        .join(name);
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

fn string<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key]
        .as_str()
        .unwrap_or_else(|| panic!("missing string {key}"))
}

fn array<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value[key]
        .as_array()
        .unwrap_or_else(|| panic!("missing array {key}"))
}

fn strings<'a>(value: &'a Value, key: &str) -> Vec<&'a str> {
    array(value, key)
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect()
}

fn seed(value: &Value) -> u8 {
    value["dummySeedByte"].as_u64().unwrap().try_into().unwrap()
}

fn keys(file: &Value) -> Vec<&str> {
    let keys = file["keys"].as_object().unwrap();
    assert!(!keys.is_empty());
    keys.values()
        .map(|entry| {
            let did = string(entry, "did");
            assert_eq!(
                crypto::did(&crypto::dummy_key(seed(entry)).verifying_key()),
                did
            );
            did
        })
        .collect()
}

fn check(file: &Value, mut run: impl FnMut(&Value) -> Value) {
    let cases = array(file, "cases");
    assert!(!cases.is_empty());
    let mut differences = Vec::new();
    for case in cases {
        let got = run(case);
        if got != case["expected"] {
            differences.push(format!(
                "{}\n  actual   {got}\n  expected {}",
                string(case, "id"),
                case["expected"]
            ));
        }
    }
    assert!(differences.is_empty(), "{}", differences.join("\n"));
}

fn verdict(result: Result<Value>) -> Value {
    match result {
        Ok(mut value) => {
            value["accepted"] = json!(true);
            value
        }
        Err(reason) => json!({"accepted": false, "reason": reason}),
    }
}

fn indexed(result: std::result::Result<Value, (&str, usize)>) -> Value {
    match result {
        Ok(value) => verdict(Ok(value)),
        Err((reason, index)) => json!({"accepted": false, "reason": reason, "index": index}),
    }
}

#[test]
fn canonical_json() {
    let file = load("canonical-json.json");
    check(&file, |case| {
        assert!(case.get("kind").is_none());
        let bytes = match case.get("inputHex") {
            Some(input) => hex::decode(input.as_str().unwrap()).unwrap(),
            None => string(case, "input").as_bytes().to_vec(),
        };
        verdict(
            canonical::parse(&bytes)
                .map(|value| json!({"canonical": canonical::serialize(&value)})),
        )
    });
}

fn session_prologue(input: &Value) -> Result<Value> {
    let bytes = session::prologue(&session::Context {
        room: string(input, "room"),
        initiator: string(input, "initiator"),
        responder: string(input, "responder"),
        purpose: string(input, "purpose"),
        sid: session::parse_sid(string(input, "sidHex"))?,
    })?;
    Ok(json!({"prologueHex": hex::encode(bytes)}))
}

fn session_preferred(input: &Value) -> Result<Value> {
    let sessions: Vec<_> = array(input, "sessions")
        .iter()
        .map(|item| session::SendState {
            initiated: item["initiated"].as_bool().unwrap(),
            established_ms: item["establishedMs"].as_u64().unwrap(),
            sends: item["sends"].as_bool().unwrap(),
        })
        .collect();
    let index = session::preferred(
        string(input, "self"),
        string(input, "peer"),
        input["nowMs"].as_u64().unwrap(),
        &sessions,
    )
    .ok_or("no-session")?;
    Ok(json!({"index": index}))
}

fn session_trace(input: &Value) -> Value {
    use session::Outcome;

    let key = |name: &str| -> [u8; 32] { [input[name].as_u64().unwrap().try_into().unwrap(); 32] };
    let identity = crypto::dummy_key(seed(input));
    let static_private = key("dummyStaticByte");
    let ephemeral_private = key("dummyEphemeralByte");
    let mut peer = session::Peer::new(
        string(input, "room"),
        string(input, "self"),
        string(input, "peer"),
        &identity,
        &static_private,
    )
    .with_fixed_ephemeral_for_testing_only(&ephemeral_private);

    // Frame traces omit pacing and expiry. All frames arrive at the same time.
    let mut result = json!({});
    match string(input, "receiver") {
        "initiator" => {
            let sid = session::parse_sid(string(input, "sidHex")).unwrap();
            let init = peer.start(string(input, "purpose"), sid, 0).unwrap();
            result["init"] = json!(hex::encode(init));
        }
        "responder" => {}
        role => panic!("unknown receiver role {role}"),
    }

    let mut clean = true;
    let mut established = false;
    let results: Vec<_> = strings(input, "incoming")
        .into_iter()
        .map(|wire| match peer.receive(&hex::decode(wire).unwrap(), 0) {
            Ok(Outcome::Reply(frame)) => {
                json!({"outcome": "reply", "frameHex": hex::encode(frame)})
            }
            Ok(Outcome::Established {
                peer_did,
                hash,
                reply,
            }) => {
                established = true;
                let mut result = json!({
                    "outcome": "established",
                    "peerDid": peer_did,
                    "handshakeHash": hex::encode(hash)
                });
                if let Some(frame) = reply {
                    result["frameHex"] = json!(hex::encode(frame));
                }
                result
            }
            Ok(Outcome::Message { data, .. }) => {
                json!({"outcome": "message", "dataHex": hex::encode(data)})
            }
            Ok(Outcome::Partial) => json!({"outcome": "partial"}),
            Ok(Outcome::Reset(frame)) => {
                clean = false;
                json!({"outcome": "reset", "frameHex": hex::encode(frame)})
            }
            Ok(Outcome::ResetReceived) => panic!("no vector outcome defined for receiving RESET"),
            Err(reason) => {
                clean = false;
                json!({"outcome": "dropped", "reason": reason})
            }
        })
        .collect();
    result["accepted"] = json!(clean && established);
    result["results"] = json!(results);
    result
}

#[test]
fn auth_sessions() {
    let file = load("auth-session-v1.json");
    keys(&file);
    assert_eq!(string(&file, "pattern"), session::PATTERN);
    check(&file, |case| {
        let input = &case["input"];
        match string(case, "kind") {
            "prologue" => verdict(session_prologue(input)),
            "preferred" => verdict(session_preferred(input)),
            "session" => session_trace(input),
            kind => panic!("unknown session case kind {kind}"),
        }
    });
}

fn signing(file: &Value, prefix: &str, issuer_field: &str) {
    let example = &file["signing"];
    let input = &example["input"];
    let issuer = string(input, issuer_field);
    let key = file["keys"]
        .as_object()
        .unwrap()
        .values()
        .find(|key| key["did"] == issuer)
        .unwrap();
    let message = crypto::signing_string(prefix, input, "sig");
    let signature = crypto::sign(&crypto::dummy_key(seed(key)), message.as_bytes());
    let mut signed = input.clone();
    signed["sig"] = json!(signature);
    assert_eq!(signed, *input);
    assert_eq!(message, string(example, "signingString"));
    assert_eq!(signature, string(example, "signature"));
    if let Some(digest) = example.get("digest") {
        assert_eq!(crypto::digest(&signed), digest.as_str().unwrap());
    }
}

#[test]
fn auth_grants() {
    let file = load("auth-grant-v1.json");
    let known_roots = keys(&file);
    signing(&file, grant::DOMAIN, "iss");
    check(&file, |case| {
        assert!(case.get("kind").is_none());
        let context = &case["context"];
        let mut store = state::Store::default();
        for record in strings(context, "states") {
            store
                .ingest(
                    record.as_bytes(),
                    &known_roots,
                    context["now"].as_i64().unwrap(),
                )
                .unwrap();
        }
        let context = grant::Context {
            at: context["at"].as_i64().unwrap(),
            time_proven: context["timeProven"].as_bool().unwrap(),
            holder: string(context, "holder"),
            verifier: string(context, "verifier"),
            purpose: string(context, "use"),
            action: string(context, "act"),
            resource: string(context, "res"),
            trusted_roots: &strings(context, "trustedRoots"),
        };
        verdict(
            grant::verify(string(case, "input").as_bytes(), &context, &store)
                .map(|identity| json!({"identity": identity})),
        )
    });
}

fn merge(input: &Value, records: &[&str]) -> Value {
    let mut store = state::Store::default();
    let roots = strings(input, "knownRoots");
    let now = input["now"].as_i64().unwrap();
    indexed((|| {
        let mut outcomes = Vec::new();
        for (i, record) in records.iter().enumerate() {
            outcomes.push(
                store
                    .ingest(record.as_bytes(), &roots, now)
                    .map_err(|reason| (reason, i))?,
            );
        }
        Ok(json!({"outcomes": outcomes, "stores": store.snapshot()}))
    })())
}

fn permutations<T>(items: &mut [T], index: usize, visit: &mut impl FnMut(&[T])) {
    if index == items.len() {
        visit(items);
        return;
    }
    for swap in index..items.len() {
        items.swap(index, swap);
        permutations(items, index + 1, visit);
        items.swap(index, swap);
    }
}

fn order_independent(got: &Value) -> Value {
    let mut stores = got["stores"].clone();
    for root in stores.as_object_mut().unwrap().values_mut() {
        let root = root.as_object_mut().unwrap();
        root.remove("latestSeq");
        root.remove("latestDigest");
    }
    stores
}

#[test]
fn auth_states() {
    let file = load("auth-state-v1.json");
    keys(&file);
    assert!(file["signing"]["digest"].is_string());
    signing(&file, state::DOMAIN, "root");
    let mut permutation_count = 0;
    check(&file, |case| {
        let input = &case["input"];
        match string(case, "kind") {
            "merge" => {
                let mut records = strings(input, "records");
                let actual = merge(input, &records);
                if case.get("anyOrder").is_some_and(|v| v.as_bool().unwrap()) {
                    assert_eq!(actual["accepted"], true, "{}", case["id"]);
                    let baseline = order_independent(&actual);
                    permutations(&mut records, 0, &mut |order| {
                        let got = merge(input, order);
                        assert_eq!(got["accepted"], true, "{}", case["id"]);
                        assert_eq!(order_independent(&got), baseline, "{}", case["id"]);
                        permutation_count += 1;
                    });
                }
                actual
            }
            "mistsign-revocation" => verdict(state::revocation_document(
                string(input, "record").as_bytes(), &crypto::dummy_key(seed(input)),
            ).map(|(signing_string, document)| json!({"signingString": signing_string, "document": document}))),
            kind => panic!("unknown state case kind {kind}"),
        }
    });
    assert!(permutation_count > 0);
}

fn ingest(records: &[&str], roots: &[&str], now: i64) -> state::Store {
    let mut store = state::Store::default();
    for record in records {
        store.ingest(record.as_bytes(), roots, now).unwrap();
    }
    store
}

#[test]
fn signed_envelopes() {
    let file = load("signed-envelope-v2.json");
    let known_roots = keys(&file);
    check(&file, |case| {
        let input = string(case, "input").as_bytes();
        assert_eq!(case["byteLength"], input.len());
        let context = &case["context"];
        let now = context["now"].as_i64().unwrap();
        let store = ingest(&strings(context, "states"), &known_roots, now);
        let context = envelope::Context {
            peer: string(context, "channel") == "peer",
            room: string(context, "roomId"),
            sender: string(context, "senderPeerId"),
            own_node: string(context, "selfPeerId"),
            now,
            verifier: string(context, "verifier"),
            seen_nonces: array(context, "seenNonces"),
            seen_digests: &strings(context, "seenDigests"),
        };
        verdict(envelope::verify(input, &context, &store))
    });

    let delegation = &file["delegationV1"];
    let message = envelope::delegation_signing_string(&delegation["input"]);
    assert_eq!(delegation["signingString"], message);
    let root = crypto::dummy_key(seed(&file["keys"]["root"]));
    assert_eq!(
        delegation["signature"],
        crypto::sign(&root, message.as_bytes())
    );

    let merges = array(&file, "mergeCases");
    assert!(!merges.is_empty());
    for merge in merges {
        let ids = strings(merge, "inputCaseIds");
        let input = |id: &str| {
            let case = array(&file, "cases").iter().find(|case| case["id"] == id);
            string(case.unwrap(), "input").as_bytes()
        };
        let order = envelope::compare_records(input(ids[0]), input(ids[1])).unwrap();
        assert!(order.is_ne());
        let winner = if order.is_gt() { ids[0] } else { ids[1] };
        assert_eq!(merge["expectedWinner"], winner, "{}", merge["id"]);
    }
}

#[test]
fn auth_pairing() {
    let file = load("auth-pairing-v2.json");
    keys(&file);
    check(&file, |case| {
        let input = &case["input"];
        let code = string(input, "code");
        verdict(match string(case, "kind") {
            "derive" => pairing::derive(code),
            "request" => pairing::read_request(code, string(input, "message")),
            "response" => {
                let pending = pairing::Pending {
                    code,
                    leaf: string(input, "leaf"),
                    nonce: string(input, "nonce"),
                    purposes: &strings(input, "use"),
                };
                let now = input["now"].as_i64().unwrap();
                pairing::read_response(&pending, string(input, "message"), now)
            }
            kind => panic!("unknown pairing case kind {kind}"),
        })
    });
}

/// The message, filled up with spaces to `padTo` bytes.
fn padded(input: &Value) -> Vec<u8> {
    let width = input.get("padTo").map_or(0, |n| n.as_u64().unwrap());
    let mut raw = string(input, "message").as_bytes().to_vec();
    raw.resize(raw.len().max(width.try_into().unwrap()), b' ');
    raw
}

#[test]
fn auth_messages() {
    let file = load("auth-message-v1.json");
    keys(&file);
    check(&file, |case| {
        let input = &case["input"];
        match string(case, "kind") {
            "parse" => verdict(message::parse(&padded(input))),
            "reopen" => verdict(message::parse_reopen(&padded(input))),
            "takeover" => {
                let now = input["now"].as_i64().unwrap();
                let store = ingest(
                    &strings(input, "records"),
                    &strings(input, "knownRoots"),
                    now,
                );
                verdict(Ok(message::takeover(&store, string(input, "peer"))))
            }
            "exchange" => {
                let roots = strings(input, "knownRoots");
                let now = input["now"].as_i64().unwrap();
                let store = ingest(&strings(input, "records"), &roots, now);
                let shared = strings(input, "sharedRoots");
                verdict(match input["message"].as_str() {
                    Some(raw) => message::answer(&store, &shared, raw.as_bytes()),
                    None => Ok(message::open(&store, &shared)),
                })
            }
            kind => panic!("unknown message case kind {kind}"),
        }
    });
}

#[test]
fn auth_vault() {
    let file = load("auth-vault-v1.json");
    keys(&file);
    check(&file, |case| {
        let input = &case["input"];
        let now = || input["now"].as_i64().unwrap();
        let message = || string(input, "message").as_bytes();
        let set = || vault::Set::read(&input["set"]);
        verdict(match string(case, "kind") {
            "parse" => vault::parse(&padded(input)),
            "hello" => {
                let clean = input["clean"].as_bool().unwrap();
                vault::hello(set(), clean, now(), string(input, "newCode"), message())
                    .map(|(set, reply)| json!({"set": set.json(), "reply": reply}))
            }
            "remove" => {
                let set = set().map(|set| set.remove_device(now(), string(input, "newCode")));
                Ok(json!({"set": set.map(|set| set.json())}))
            }
            "codes" => {
                let held = &input["held"];
                let held = held["root"].as_str().zip(held["at"].as_i64());
                let peer = string(input, "peer");
                vault::take(input["root"].as_str(), peer, held, now(), message())
                    .map(|set| set.json())
            }
            kind => panic!("unknown vault case kind {kind}"),
        })
    });
}
