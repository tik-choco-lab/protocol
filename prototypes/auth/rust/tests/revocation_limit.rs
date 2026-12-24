use auth_draft::{canonical, crypto, grant, state};
use ed25519_dalek::SigningKey;
use serde_json::{json, Value};

fn signed(mut value: Value, domain: &str, key: &SigningKey) -> String {
    let message = crypto::signing_string(domain, &value, "sig");
    value["sig"] = json!(crypto::sign(key, message.as_bytes()));
    canonical::serialize(&value)
}

#[test]
fn revocation_overflow_invalidates_grants_without_conflict() {
    let key = crypto::dummy_key(1);
    let issuer = crypto::did(&key.verifying_key());
    let holder = crypto::did(&crypto::dummy_key(2).verifying_key());
    let input = signed(
        json!({
            "t": "mist-grant", "v": 1, "id": format!("{:032x}", 0),
            "iss": issuer, "aud": holder, "rel": "device",
            "use": "file-sign", "act": ["sign"], "res": "*",
            "nbf": 0, "exp": 100, "par": null,
        }),
        grant::DOMAIN,
        &key,
    );
    let ctx = grant::Context {
        at: 1,
        time_proven: true,
        holder: &holder,
        verifier: &issuer,
        purpose: "file-sign",
        action: "sign",
        resource: "*",
        trusted_roots: &[],
    };

    let mut dids: Vec<_> = (1..=1025_u16)
        .map(|n| {
            let mut seed = [0; 32];
            seed[..2].copy_from_slice(&n.to_be_bytes());
            crypto::did(&SigningKey::from_bytes(&seed).verifying_key())
        })
        .collect();
    dids.sort_unstable();
    let devices: Vec<_> = dids
        .iter()
        .map(|did| json!({"did": did, "at": 2}))
        .collect();
    let grants: Vec<_> = (1..=1025)
        .map(|id| json!({"id": format!("{id:032x}"), "at": 2}))
        .collect();

    for (kind, entries, per_record) in [("devices", devices, 256), ("grants", grants, 128)] {
        let mut store = state::Store::default();
        let mut prev = Value::Null;
        for (index, chunk) in entries.chunks(per_record).chain([&[][..]]).enumerate() {
            let mut revoked = json!({"devices": [], "grants": []});
            revoked[kind] = json!(chunk);
            let raw = signed(
                json!({
                    "t": "mist-state", "v": 1, "root": issuer, "seq": index + 1,
                    "ts": 2, "prev": prev, "next": null, "pred": null,
                    "devices": [], "revoked": revoked,
                }),
                state::DOMAIN,
                &key,
            );
            let outcome = store.ingest(raw.as_bytes(), &[&issuer], 2).unwrap();
            assert_eq!(outcome["outcome"], "updated", "{kind}, seq {}", index + 1);
            prev = outcome["digest"].clone();
            let verdict = grant::verify(input.as_bytes(), &ctx, &store);
            if index < 1024 / per_record {
                assert!(verdict.is_ok(), "{kind}, seq {}: {verdict:?}", index + 1);
            } else {
                assert_eq!(verdict, Err("revoked"), "{kind}, seq {}", index + 1);
            }
        }
        let snapshot = &store.snapshot()[&issuer];
        assert_eq!(snapshot["conflict"], false);
        let field = if kind == "devices" {
            "revokedDevices"
        } else {
            "revokedGrants"
        };
        assert_eq!(snapshot[field].as_array().unwrap().len(), 1024);
    }
}
