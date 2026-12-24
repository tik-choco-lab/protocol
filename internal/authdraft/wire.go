package authdraft

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"maps"
	"math/big"
	"slices"
	"strings"
)

const (
	grantPrefix = "mist-grant/v1\n"
	statePrefix = "mist-state/v1\n"
	minute      = 60_000
	day         = 24 * 60 * minute
)

func fields(o object, required, optional string) bool {
	keys := strings.Fields(required)
	extra := strings.Fields(optional)
	if len(o) < len(keys) || len(o) > len(keys)+len(extra) {
		return false
	}
	for _, key := range keys {
		if _, ok := o[key]; !ok {
			return false
		}
	}
	for key := range o {
		if !slices.Contains(keys, key) && !slices.Contains(extra, key) {
			return false
		}
	}
	return true
}

func str(v any) string {
	s, _ := v.(string)
	return s
}

func natural(v any) bool {
	n, ok := v.(int64)
	return ok && n >= 0
}

func lowerHex(v any, size int) bool {
	s := str(v)
	return len(s) == size && strings.IndexFunc(s, func(r rune) bool {
		return !strings.ContainsRune("0123456789abcdef", r)
	}) == -1
}

func digest(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func signingString(o object, field, prefix string) string {
	payload := maps.Clone(o)
	delete(payload, field)
	return prefix + canonical(payload)
}

func signature(v any) []byte {
	s := str(v)
	data, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil || len(data) != ed25519.SignatureSize || base64.RawURLEncoding.EncodeToString(data) != s {
		return nil
	}
	return data
}

const base58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"

func didKey(v any) ed25519.PublicKey {
	s := str(v)
	if len(s) != 56 || !strings.HasPrefix(s, "did:key:z") {
		return nil
	}
	var n big.Int
	for _, c := range s[len("did:key:z"):] {
		i := strings.IndexRune(base58, c)
		if i < 0 {
			return nil
		}
		n.Mul(&n, big.NewInt(58))
		n.Add(&n, big.NewInt(int64(i)))
	}
	// The Ed25519 multicodec varint is 0xed 0x01.
	raw := n.Bytes()
	if len(raw) != 2+ed25519.PublicKeySize || raw[0] != 0xed || raw[1] != 0x01 {
		return nil
	}
	if !validEd25519Key(raw[2:]) {
		return nil
	}
	return ed25519.PublicKey(raw[2:])
}

var edPrime = new(big.Int).Sub(new(big.Int).Lsh(big.NewInt(1), 255), big.NewInt(19))

var edD = func() *big.Int {
	d := new(big.Int).ModInverse(big.NewInt(121666), edPrime)
	return d.Mul(d, big.NewInt(-121665)).Mod(d, edPrime)
}()

func validEd25519Key(key []byte) bool {
	yBytes := slices.Clone(key)
	yBytes[31] &= 0x7f
	slices.Reverse(yBytes)
	y := new(big.Int).SetBytes(yBytes)
	if y.Cmp(edPrime) >= 0 || y.Sign() == 0 {
		return false
	}

	// On Edwards25519, x² = (y² - 1)/(d*y² + 1), d = -121665/121666.
	one := big.NewInt(1)
	y2 := new(big.Int).Mul(y, y)
	y2.Mod(y2, edPrime)
	den := new(big.Int).Mul(edD, y2)
	den.Add(den, one)
	if den.ModInverse(den, edPrime) == nil {
		return false
	}
	x2 := new(big.Int).Sub(y2, one)
	x2.Mul(x2, den).Mod(x2, edPrime)
	if big.Jacobi(x2, edPrime) != 1 {
		return false // Off curve, or x = 0 (order 1 or 2).
	}

	// The remaining small-order points have y(P) = 0 or y(2P) = 0.
	return x2.Add(x2, y2).Mod(x2, edPrime).Sign() != 0
}

func sign(key ed25519.PrivateKey, message string) string {
	return base64.RawURLEncoding.EncodeToString(ed25519.Sign(key, []byte(message)))
}

func verify(key ed25519.PublicKey, message string, sig []byte) bool {
	return len(key) == ed25519.PublicKeySize && ed25519.Verify(key, []byte(message), sig)
}

func sameKey(key ed25519.PrivateKey, public ed25519.PublicKey) bool {
	return len(key) == ed25519.PrivateKeySize && bytes.Equal(key.Public().(ed25519.PublicKey), public)
}
