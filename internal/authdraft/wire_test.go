package authdraft

import (
	"encoding/hex"
	"strings"
	"testing"
)

func TestEd25519KeyEncoding(t *testing.T) {
	cases := []struct {
		name, encoded string
		valid         bool
	}{
		{"order-one", "01" + strings.Repeat("00", 31), false},
		{"order-two", "ec" + strings.Repeat("ff", 30) + "7f", false},
		{"order-four", strings.Repeat("00", 32), false},
		{"order-eight", "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05", false},
		{"order-eight-other-y", "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a", false},
		{"y-equals-field-prime", "ed" + strings.Repeat("ff", 30) + "7f", false},
		{"y-above-field-prime", "f0" + strings.Repeat("ff", 30) + "7f", false},
		{"canonical-y-three", "03" + strings.Repeat("00", 31), true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			key, err := hex.DecodeString(tc.encoded)
			if err != nil || len(key) != 32 {
				t.Fatalf("invalid test key %q: %v", tc.encoded, err)
			}
			for _, signBit := range []byte{0, 0x80} {
				key[31] = key[31]&0x7f | signBit
				if got := validEd25519Key(key); got != tc.valid {
					t.Errorf("key %x: valid = %t, want %t", key, got, tc.valid)
				}
			}
		})
	}
}
