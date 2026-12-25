use std::collections::VecDeque;

use ed25519_dalek::{SigningKey, VerifyingKey};
use snow::{Builder, HandshakeState, StatelessTransportState};

use crate::{canonical, crypto, fields, lower_hex, Result};

pub const PATTERN: &str = "Noise_XX_25519_ChaChaPoly_SHA256";

const MAGIC: [u8; 4] = [0, b'm', b's', 1];
const INIT: u8 = 1;
const RESPONSE: u8 = 2;
const FINISH: u8 = 3;
const ACCEPT: u8 = 4;
const DATA: u8 = 5;
const RESET: u8 = 6;
const MAX_HANDSHAKE_BODY: usize = 2048;
const HANDSHAKE_3: usize = 64;
const TAG_BYTES: usize = 16;
const MAX_BINDING: usize = 1024;
const WINDOW: usize = 2048;
const CHUNK: usize = 32 * 1024;
const MAX_PARTS: usize = 256;
const HANDSHAKE_MS: u64 = 10_000;
const SESSION_MS: u64 = 60 * 60 * 1000;
const PURPOSES: [&str; 7] = [
    "tunnel",
    "ai",
    "escrow",
    "capability",
    "chat",
    "profile",
    "sync",
];

pub type Sid = [u8; 16];

pub fn parse_sid(hex: &str) -> Result<Sid> {
    let mut sid = [0; 16];
    if !lower_hex(hex, 32) {
        return Err("field");
    }
    hex::decode_to_slice(hex, &mut sid).map_err(|_| "field")?;
    Ok(sid)
}

pub struct Context<'a> {
    pub room: &'a str,
    pub initiator: &'a str,
    pub responder: &'a str,
    pub purpose: &'a str,
    pub sid: Sid,
}

fn known_purpose(bytes: &[u8]) -> Result<&'static str> {
    PURPOSES
        .into_iter()
        .find(|purpose| purpose.as_bytes() == bytes)
        .ok_or("purpose")
}

pub fn prologue(context: &Context<'_>) -> Result<Vec<u8>> {
    let sid = hex::encode(context.sid);
    let mut output = b"mistl/peer-session\x00\x01".to_vec();
    if context.initiator == context.responder {
        return Err("field");
    }
    for value in [
        context.room,
        context.initiator,
        context.responder,
        context.purpose,
        &sid,
    ] {
        if !(1..=512).contains(&value.len()) {
            return Err("field");
        }
        output.extend_from_slice(&(value.len() as u16).to_be_bytes());
        output.extend_from_slice(value.as_bytes());
    }
    known_purpose(context.purpose.as_bytes())?;
    Ok(output)
}

fn frame(kind: u8, sid: Sid, body: &[u8]) -> Vec<u8> {
    let mut wire = Vec::with_capacity(21 + body.len());
    wire.extend_from_slice(&MAGIC);
    wire.push(kind);
    wire.extend_from_slice(&sid);
    wire.extend_from_slice(body);
    wire
}

fn read_handshake(noise: &mut HandshakeState, body: &[u8]) -> Result<()> {
    if body.len() > u16::MAX as usize {
        return Err("handshake");
    }
    noise
        .read_message(body, &mut vec![0; body.len()])
        .map(|_| ())
        .map_err(|_| "handshake")
}

fn write_handshake(noise: &mut HandshakeState) -> Result<Vec<u8>> {
    let mut output = [0; 96];
    let n = noise
        .write_message(&[], &mut output)
        .map_err(|_| "handshake")?;
    Ok(output[..n].to_vec())
}

fn binding_message(role: &str, hash: &[u8; 32]) -> Vec<u8> {
    let mut message = format!("mistl/peer-session/v1/binding|{role}\0").into_bytes();
    message.extend_from_slice(hash);
    message
}

struct Channel {
    transport: StatelessTransportState,
    hash: [u8; 32],
}

impl Channel {
    fn new(noise: HandshakeState) -> Result<Self> {
        let hash = noise.get_handshake_hash().try_into().unwrap();
        let transport = noise
            .into_stateless_transport_mode()
            .map_err(|_| "handshake")?;
        Ok(Self { transport, hash })
    }

    fn seal_binding(&self, role: &str, identity: &SigningKey) -> Result<Vec<u8>> {
        let did = crypto::did(&identity.verifying_key());
        let sig = crypto::sign(identity, &binding_message(role, &self.hash));
        let binding = format!(r#"{{"v":1,"did":"{did}","sig":"{sig}"}}"#);
        let mut output = vec![0; binding.len() + TAG_BYTES];
        self.transport
            .write_message(0, binding.as_bytes(), &mut output)
            .map_err(|_| "handshake")?;
        Ok(output)
    }

    fn decrypt(&self, nonce: u64, ciphertext: &[u8]) -> Result<Vec<u8>> {
        if ciphertext.len() > u16::MAX as usize {
            return Err("decrypt");
        }
        let mut plain = vec![0; ciphertext.len().saturating_sub(TAG_BYTES)];
        let n = self
            .transport
            .read_message(nonce, ciphertext, &mut plain)
            .map_err(|_| "decrypt")?;
        plain.truncate(n);
        Ok(plain)
    }

    fn open_binding(&self, ciphertext: &[u8], role: &str, peer: &str) -> Result<String> {
        if ciphertext.len() > MAX_BINDING + TAG_BYTES {
            return Err("size");
        }
        let plain = self.decrypt(0, ciphertext)?;
        let value = canonical::parse(&plain).map_err(|_| "binding-shape")?;
        if !fields(&value, &["v", "did", "sig"], &[]) || value["v"] != 1 {
            return Err("binding-shape");
        }
        let did = value["did"].as_str().ok_or("binding-shape")?;
        let sig = crypto::signature(&value["sig"]).ok_or("binding-shape")?;
        let key = crypto::verifying_key(did).ok_or("did")?;
        key.verify_strict(&binding_message(role, &self.hash), &sig)
            .map_err(|_| "binding-signature")?;
        if !node_id_matches(peer, did, &key) {
            return Err("node-id");
        }
        Ok(did.to_owned())
    }
}

/// The form of `id` alone selects the rule, so a failed key-bound check never
/// falls back to the 64-bit one.
fn node_id_matches(id: &str, did: &str, key: &VerifyingKey) -> bool {
    match id.strip_prefix("k1").filter(|hex| lower_hex(hex, 32)) {
        Some(hex) => {
            let input = [b"mistlib/node-id/v1\0".as_slice(), key.as_bytes()].concat();
            crypto::sha256(&input)[..32] == *hex
        }
        None => crypto::sha256(did.as_bytes())[..16] == *id,
    }
}

struct Replay {
    latest: u64,
    seen: Box<[u64]>,
}

impl Replay {
    fn new() -> Self {
        Self {
            latest: 0,
            seen: vec![0; WINDOW].into_boxed_slice(),
        }
    }

    fn slot(number: u64) -> usize {
        (number % WINDOW as u64) as usize
    }

    fn check(&self, number: u64) -> Result<()> {
        if number == 0
            || number == u64::MAX
            || self.latest.saturating_sub(number) >= WINDOW as u64
            || self.seen[Self::slot(number)] == number
        {
            return Err("replay");
        }
        Ok(())
    }

    fn mark(&mut self, number: u64) {
        self.latest = self.latest.max(number);
        self.seen[Self::slot(number)] = number;
    }
}

struct Parts {
    id: u32,
    remaining: usize,
    fragments: Vec<Option<Vec<u8>>>,
}

fn message(plain: &[u8], assembling: &mut VecDeque<Parts>) -> Result<Option<Vec<u8>>> {
    let (id, index, count, fragment) = match plain {
        [0, whole @ ..] => return Ok(Some(whole.to_vec())),
        [1, a, b, c, d, e, f, g, h, fragment @ ..] => (
            u32::from_be_bytes([*a, *b, *c, *d]),
            usize::from(u16::from_be_bytes([*e, *f])),
            usize::from(u16::from_be_bytes([*g, *h])),
            fragment,
        ),
        _ => return Err("part"),
    };
    if count > MAX_PARTS || index >= count || fragment.len() > CHUNK {
        return Err("part");
    }
    let position = match assembling.iter().position(|parts| parts.id == id) {
        Some(position) => position,
        None => {
            if assembling.len() == 4 {
                assembling.pop_front();
            }
            assembling.push_back(Parts {
                id,
                remaining: count,
                fragments: vec![None; count],
            });
            assembling.len() - 1
        }
    };
    let parts = &mut assembling[position];
    if parts.fragments.len() != count || parts.fragments[index].is_some() {
        return Err("part");
    }
    parts.fragments[index] = Some(fragment.to_vec());
    parts.remaining -= 1;
    if parts.remaining != 0 {
        return Ok(None);
    }
    let complete = assembling.remove(position).unwrap();
    Ok(Some(
        complete.fragments.into_iter().flatten().flatten().collect(),
    ))
}

pub struct SendState {
    pub initiated: bool,
    pub established_ms: u64,
    pub sends: bool,
}

impl SendState {
    fn expired(&self, now_ms: u64) -> bool {
        now_ms.saturating_sub(self.established_ms) >= SESSION_MS
    }
}

pub fn preferred(local: &str, peer: &str, now_ms: u64, sessions: &[SendState]) -> Option<usize> {
    preferred_from(local < peer, now_ms, sessions.iter().enumerate())
}

fn preferred_from<'a, T>(
    local_is_smaller: bool,
    now_ms: u64,
    sessions: impl DoubleEndedIterator<Item = (T, &'a SendState)>,
) -> Option<T> {
    let mut usable = sessions
        .rev()
        .filter(|(_, state)| state.sends && !state.expired(now_ms));
    let (index, newest) = usable.next()?;
    if newest.initiated == local_is_smaller {
        return Some(index);
    }
    let simultaneous = usable
        .take_while(|(_, state)| newest.established_ms - state.established_ms < HANDSHAKE_MS)
        .find(|(_, state)| state.initiated == local_is_smaller);
    Some(simultaneous.map_or(index, |(index, _)| index))
}

pub enum Outcome {
    Reply(Vec<u8>),
    Established {
        peer_did: String,
        hash: [u8; 32],
        reply: Option<Vec<u8>>,
    },
    Message {
        peer_did: String,
        data: Vec<u8>,
    },
    Partial,
    Reset(Vec<u8>),
    ResetReceived,
}

enum Stage {
    Response(HandshakeState),
    Finish(HandshakeState),
    Accept(Channel),
}

impl Stage {
    fn kind(&self) -> u8 {
        match self {
            Self::Response(_) => RESPONSE,
            Self::Finish(_) => FINISH,
            Self::Accept(_) => ACCEPT,
        }
    }
}

struct Pending {
    sid: Sid,
    purpose: &'static str,
    stage: Stage,
    started_ms: u64,
}

struct Established {
    sid: Sid,
    purpose: &'static str,
    channel: Channel,
    peer_did: String,
    send: SendState,
    replay: Replay,
    parts: VecDeque<Parts>,
}

/// The wire state for frames arriving from one observed peer in one room.
pub struct Peer<'a> {
    room: &'a str,
    local: &'a str,
    peer: &'a str,
    identity: &'a SigningKey,
    static_private: &'a [u8; 32],
    fixed_ephemeral: Option<&'a [u8; 32]>,
    pending: VecDeque<Pending>,
    established: VecDeque<Established>,
    last_reset_ms: Option<u64>,
}

impl<'a> Peer<'a> {
    pub fn new(
        room: &'a str,
        local: &'a str,
        peer: &'a str,
        identity: &'a SigningKey,
        static_private: &'a [u8; 32],
    ) -> Self {
        Self {
            room,
            local,
            peer,
            identity,
            static_private,
            fixed_ephemeral: None,
            pending: VecDeque::new(),
            established: VecDeque::new(),
            last_reset_ms: None,
        }
    }

    pub fn with_fixed_ephemeral_for_testing_only(mut self, key: &'a [u8; 32]) -> Self {
        self.fixed_ephemeral = Some(key);
        self
    }

    fn noise(&self, initiated: bool, purpose: &str, sid: Sid) -> Result<HandshakeState> {
        let (initiator, responder) = if initiated {
            (self.local, self.peer)
        } else {
            (self.peer, self.local)
        };
        let prologue = prologue(&Context {
            room: self.room,
            initiator,
            responder,
            purpose,
            sid,
        })?;
        let mut builder = Builder::new(PATTERN.parse().unwrap())
            .prologue(&prologue)
            .local_private_key(self.static_private);
        if let Some(key) = self.fixed_ephemeral {
            builder = builder.fixed_ephemeral_key_for_testing_only(key);
        }
        if initiated {
            builder.build_initiator()
        } else {
            builder.build_responder()
        }
        .map_err(|_| "handshake")
    }

    fn expire(&mut self, now_ms: u64) {
        self.pending
            .retain(|pending| now_ms.saturating_sub(pending.started_ms) < HANDSHAKE_MS);
        self.established
            .retain(|session| !session.send.expired(now_ms));
    }

    fn check_sid(&self, sid: Sid, purpose: &str) -> Result<()> {
        if self
            .pending
            .iter()
            .any(|pending| pending.sid == sid && pending.purpose == purpose)
            || self
                .established
                .iter()
                .any(|session| session.sid == sid && session.purpose == purpose)
        {
            return Err("repeated-sid");
        }
        Ok(())
    }

    pub fn start(&mut self, purpose: &str, sid: Sid, now_ms: u64) -> Result<Vec<u8>> {
        let purpose = known_purpose(purpose.as_bytes())?;
        self.expire(now_ms);
        self.check_sid(sid, purpose)?;
        let mut noise = self.noise(true, purpose, sid)?;
        let mut body = vec![purpose.len() as u8];
        body.extend_from_slice(purpose.as_bytes());
        body.extend(write_handshake(&mut noise)?);
        self.pending.push_back(Pending {
            sid,
            purpose,
            stage: Stage::Response(noise),
            started_ms: now_ms,
        });
        Ok(frame(INIT, sid, &body))
    }

    fn init(&mut self, sid: Sid, body: &[u8], now_ms: u64) -> Result<Outcome> {
        if body.len() > MAX_HANDSHAKE_BODY {
            return Err("size");
        }
        let (&len, body) = body.split_first().ok_or("frame")?;
        let (purpose, message) = body.split_at_checked(usize::from(len)).ok_or("frame")?;
        let purpose = known_purpose(purpose)?;
        self.check_sid(sid, purpose)?;
        let mut noise = self.noise(false, purpose, sid)?;
        read_handshake(&mut noise, message)?;
        let response = write_handshake(&mut noise)?;
        if let Some((oldest, _)) = self
            .pending
            .iter()
            .enumerate()
            .filter(|(_, pending)| pending.purpose == purpose && pending.stage.kind() == FINISH)
            .nth_back(3)
        {
            self.pending.remove(oldest);
        }
        self.pending.push_back(Pending {
            sid,
            purpose,
            stage: Stage::Finish(noise),
            started_ms: now_ms,
        });
        Ok(Outcome::Reply(frame(RESPONSE, sid, &response)))
    }

    fn advance(&mut self, kind: u8, sid: Sid, body: &[u8], now_ms: u64) -> Result<Outcome> {
        let position = self
            .pending
            .iter()
            .position(|pending| pending.sid == sid && pending.stage.kind() == kind)
            .ok_or("no-handshake")?;
        let mut pending = self.pending.remove(position).unwrap();
        let (channel, peer_did, reply) = match pending.stage {
            Stage::Response(mut noise) => {
                read_handshake(&mut noise, body)?;
                let mut finish = write_handshake(&mut noise)?;
                let channel = Channel::new(noise)?;
                finish.extend(channel.seal_binding("initiator", self.identity)?);
                pending.stage = Stage::Accept(channel);
                self.pending.insert(position, pending);
                return Ok(Outcome::Reply(frame(FINISH, sid, &finish)));
            }
            Stage::Finish(mut noise) => {
                let (message, binding) = body.split_at(HANDSHAKE_3);
                read_handshake(&mut noise, message)?;
                let channel = Channel::new(noise)?;
                let peer_did = channel.open_binding(binding, "initiator", self.peer)?;
                let reply = frame(
                    ACCEPT,
                    sid,
                    &channel.seal_binding("responder", self.identity)?,
                );
                (channel, peer_did, Some(reply))
            }
            Stage::Accept(channel) => {
                let peer_did = channel.open_binding(body, "responder", self.peer)?;
                (channel, peer_did, None)
            }
        };
        let hash = channel.hash;
        if let Some((oldest, _)) = self
            .established
            .iter()
            .enumerate()
            .filter(|(_, session)| session.purpose == pending.purpose)
            .nth_back(3)
        {
            self.established.remove(oldest);
        }
        self.established.push_back(Established {
            sid,
            purpose: pending.purpose,
            channel,
            peer_did: peer_did.clone(),
            send: SendState {
                initiated: kind == ACCEPT,
                established_ms: now_ms,
                sends: true,
            },
            replay: Replay::new(),
            parts: VecDeque::new(),
        });
        Ok(Outcome::Established {
            peer_did,
            hash,
            reply,
        })
    }

    fn data(&mut self, sid: Sid, body: &[u8], now_ms: u64) -> Result<Outcome> {
        let (number, ciphertext) = body.split_first_chunk::<8>().ok_or("frame")?;
        let Some(session) = self
            .established
            .iter_mut()
            .find(|session| session.sid == sid)
        else {
            if self
                .last_reset_ms
                .is_some_and(|last| now_ms.saturating_sub(last) < 1000)
            {
                return Err("rate");
            }
            self.last_reset_ms = Some(now_ms);
            return Ok(Outcome::Reset(frame(RESET, sid, &[])));
        };
        let number = u64::from_be_bytes(*number);
        session.replay.check(number)?;
        let plain = session.channel.decrypt(number, ciphertext)?;
        session.replay.mark(number);
        Ok(match message(&plain, &mut session.parts)? {
            Some(data) => Outcome::Message {
                peer_did: session.peer_did.clone(),
                data,
            },
            None => Outcome::Partial,
        })
    }

    pub fn receive(&mut self, wire: &[u8], now_ms: u64) -> Result<Outcome> {
        let body = wire.strip_prefix(&MAGIC).ok_or("frame")?;
        let (&kind, body) = body.split_first().ok_or("frame")?;
        let (&sid, body) = body.split_first_chunk::<16>().ok_or("frame")?;
        self.expire(now_ms);
        match kind {
            INIT => self.init(sid, body, now_ms),
            FINISH if body.len() > MAX_HANDSHAKE_BODY => Err("size"),
            FINISH if body.len() < HANDSHAKE_3 => Err("frame"),
            RESPONSE | FINISH | ACCEPT => self.advance(kind, sid, body, now_ms),
            DATA => self.data(sid, body, now_ms),
            RESET if body.is_empty() => {
                for session in self
                    .established
                    .iter_mut()
                    .filter(|session| session.sid == sid)
                {
                    session.send.sends = false;
                }
                Ok(Outcome::ResetReceived)
            }
            _ => Err("frame"),
        }
    }

    pub fn preferred_sid(&self, purpose: &str, now_ms: u64) -> Option<Sid> {
        let candidates = self
            .established
            .iter()
            .filter(|session| session.purpose == purpose)
            .map(|session| (session.sid, &session.send));
        preferred_from(self.local < self.peer, now_ms, candidates)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reset_stops_sending_but_preserves_authenticated_receive() {
        let alice = crypto::dummy_key(1);
        let bob = crypto::dummy_key(3);
        let alice_did = crypto::did(&alice.verifying_key());
        let bob_did = crypto::did(&bob.verifying_key());
        let alice_node = &crypto::sha256(alice_did.as_bytes())[..16];
        let bob_node = &crypto::sha256(bob_did.as_bytes())[..16];
        let mut initiator = Peer::new("room", alice_node, bob_node, &alice, &[1; 32])
            .with_fixed_ephemeral_for_testing_only(&[2; 32]);
        let mut responder = Peer::new("room", bob_node, alice_node, &bob, &[3; 32])
            .with_fixed_ephemeral_for_testing_only(&[4; 32]);
        let sid = [9; 16];
        let init = initiator.start("tunnel", sid, 0).unwrap();
        let Outcome::Reply(response) = responder.receive(&init, 0).unwrap() else {
            panic!("expected RESPONSE");
        };
        let Outcome::Reply(finish) = initiator.receive(&response, 0).unwrap() else {
            panic!("expected FINISH");
        };
        let Outcome::Established {
            reply: Some(accept),
            ..
        } = responder.receive(&finish, 0).unwrap()
        else {
            panic!("expected ACCEPT");
        };
        assert!(matches!(
            initiator.receive(&accept, 0),
            Ok(Outcome::Established { .. })
        ));
        assert_eq!(responder.preferred_sid("tunnel", 0), Some(sid));

        assert!(matches!(
            responder.receive(&frame(RESET, sid, &[]), 0),
            Ok(Outcome::ResetReceived)
        ));
        assert_eq!(responder.preferred_sid("tunnel", 0), None);

        let mut body = 1u64.to_be_bytes().to_vec();
        let plain = b"\0still authenticated";
        body.resize(body.len() + plain.len() + TAG_BYTES, 0);
        initiator.established[0]
            .channel
            .transport
            .write_message(1, plain, &mut body[8..])
            .unwrap();
        let wire = frame(DATA, sid, &body);
        let Outcome::Message { peer_did, data } = responder.receive(&wire, 0).unwrap() else {
            panic!("expected authenticated message");
        };
        assert_eq!(peer_did, alice_did);
        assert_eq!(data, &plain[1..]);
    }
}
