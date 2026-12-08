use super::keys;
use curve25519_dalek::edwards::CompressedEdwardsY;
use ring::signature::{UnparsedPublicKey, ED25519};
use sha2::{Digest, Sha256};
use std::sync::OnceLock;

const DOMAIN: &str = "lolicode-device-connection-v1";
const MAX_GRANT_LIFETIME_MS: u64 = 90_000;
const DESKTOP_CLOCK_SKEW_MS: u64 = 5_000;
const MAX_PAYLOAD_SEGMENT: usize = 512;
const SIGNATURE_SEGMENT_LENGTH: usize = 86;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct VerifiedGrant {
    pub(super) digest: [u8; 32],
    pub(super) expires_at: u64,
}

impl VerifiedGrant {
    pub(super) fn is_live(&self, now: u64) -> bool {
        self.expires_at > now
            && self.expires_at - now <= MAX_GRANT_LIFETIME_MS + DESKTOP_CLOCK_SKEW_MS
    }
}

fn public_key(encoded: &str) -> Option<[u8; 32]> {
    let bytes: [u8; 32] = keys::decode(encoded, 43).ok()?.try_into().ok()?;
    let point = CompressedEdwardsY(bytes).decompress()?;
    (point.compress().to_bytes() == bytes && !point.is_small_order() && point.is_torsion_free())
        .then_some(bytes)
}

fn issuer_key() -> Option<&'static [u8; 32]> {
    static KEY: OnceLock<Option<[u8; 32]>> = OnceLock::new();
    KEY.get_or_init(|| option_env!("LOLICODE_REMOTE_LOGIN_ISSUER_PUBLIC_KEY").and_then(public_key))
        .as_ref()
}

pub(super) fn issuer_available() -> bool {
    issuer_key().is_some()
}

pub(super) fn verify(envelope: &str, binding: [&str; 7], now: u64) -> Option<VerifiedGrant> {
    verify_with_key(issuer_key()?, envelope, binding, now)
}

fn verify_with_key(
    issuer: &[u8; 32],
    envelope: &str,
    binding: [&str; 7],
    now: u64,
) -> Option<VerifiedGrant> {
    if envelope.len() > 5 + MAX_PAYLOAD_SEGMENT + 1 + SIGNATURE_SEGMENT_LENGTH {
        return None;
    }
    let (signed, sig) = envelope.rsplit_once('.')?;
    let encoded = signed.strip_prefix("lcd1.")?;
    let payload = keys::decode(encoded, MAX_PAYLOAD_SEGMENT).ok()?;
    let payload = std::str::from_utf8(&payload).ok()?;
    let (claimed_binding, expires) = payload.rsplit_once('\n')?;
    let expected = std::iter::once(DOMAIN)
        .chain(binding)
        .collect::<Vec<_>>()
        .join("\n");
    if claimed_binding != expected {
        return None;
    }
    let expiry_seconds: u64 = expires.parse().ok()?;
    let expires_at = expiry_seconds.checked_mul(1000)?;
    if expires != expiry_seconds.to_string()
        || expires_at > now.saturating_add(MAX_GRANT_LIFETIME_MS + DESKTOP_CLOCK_SKEW_MS)
    {
        return None;
    }
    let signature: [u8; 64] = keys::decode(sig, SIGNATURE_SEGMENT_LENGTH)
        .ok()?
        .try_into()
        .ok()?;
    UnparsedPublicKey::new(&ED25519, issuer)
        .verify(signed.as_bytes(), &signature)
        .ok()?;
    // The native reservation checks current expiry. An admitted session keeps the
    // immutable binding after the short request and admission grant have expired.
    Some(VerifiedGrant {
        digest: Sha256::digest(envelope.as_bytes()).into(),
        expires_at,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    use ring::signature::{Ed25519KeyPair, KeyPair};

    fn signed_part(fields: [&str; 7], expires: &str) -> String {
        let payload = std::iter::once(DOMAIN)
            .chain(fields)
            .chain([expires])
            .collect::<Vec<_>>()
            .join("\n");
        format!("lcd1.{}", URL_SAFE_NO_PAD.encode(payload))
    }

    fn envelope(signer: &Ed25519KeyPair, fields: [&str; 7], expires: &str) -> String {
        let signed = signed_part(fields, expires);
        format!(
            "{signed}.{}",
            URL_SAFE_NO_PAD.encode(signer.sign(signed.as_bytes()))
        )
    }

    #[test]
    fn binds_every_field_and_enforces_canonical_keys_encodings_and_horizon() {
        let signer = Ed25519KeyPair::from_seed_unchecked(&[11; 32]).unwrap();
        let key = public_key(&URL_SAFE_NO_PAD.encode(signer.public_key())).unwrap();
        assert!(public_key(&URL_SAFE_NO_PAD.encode([0; 32])).is_none());
        assert!(public_key(&format!("{}=", URL_SAFE_NO_PAD.encode(key))).is_none());
        let binding = [
            "42",
            "host",
            "host-key",
            "viewer",
            "viewer-key",
            "id",
            "nonce",
        ];
        let now = 1_900_000_000_000;
        let signed = envelope(&signer, binding, "1900000090");
        let proof = verify_with_key(&key, &signed, binding, now).unwrap();
        assert_eq!(proof.expires_at, now + 90_000);
        assert!(verify_with_key(&key, &signed, binding, now - 5_000).is_some());
        assert!(verify_with_key(&key, &signed, binding, now - 5_001).is_none());
        assert!(!proof.is_live(now + 90_000));
        for field in 0..binding.len() {
            let mut wrong = binding;
            wrong[field] = "other";
            assert!(verify_with_key(&key, &signed, wrong, now).is_none());
        }
        for expiry in [
            "1900000096",
            "01900000090",
            "+1900000090",
            "18446744073709551615",
        ] {
            let invalid = envelope(&signer, binding, expiry);
            assert!(verify_with_key(&key, &invalid, binding, now).is_none());
        }
        let forged = envelope(
            &Ed25519KeyPair::from_seed_unchecked(&[12; 32]).unwrap(),
            binding,
            "1900000090",
        );
        assert!(verify_with_key(&key, &forged, binding, now).is_none());
        assert!(verify_with_key(&key, &format!("{signed}="), binding, now).is_none());
    }

    #[test]
    fn verifies_an_ed25519_receipt_from_node_crypto() {
        let key = public_key("Zr5-Myx6RTMyvZ0Kf32wVfXF7xoGraZtmLOftoEMRzo").unwrap();
        let host_fingerprint = "1".repeat(64);
        let viewer_fingerprint = "2".repeat(64);
        let challenge = URL_SAFE_NO_PAD.encode([3; 32]);
        let binding = [
            "42",
            "11111111-1111-4111-8111-111111111111",
            &host_fingerprint,
            "22222222-2222-4222-8222-222222222222",
            &viewer_fingerprint,
            "33333333-3333-4333-8333-333333333333",
            &challenge,
        ];
        let signed = signed_part(binding, "1900000090");
        let receipt = format!(
            "{signed}.kSr6d5NS43L0YuOVv7651t97LSzJjyGEEjHRJC7qMIV4PZeUODhfEEw0De1WQ4b3wXz0nuOURDJU8ioUrp3VAQ"
        );
        let now = 1_900_000_000_000;
        assert_eq!(
            verify_with_key(&key, &receipt, binding, now)
                .unwrap()
                .expires_at,
            now + 90_000
        );
    }
}
