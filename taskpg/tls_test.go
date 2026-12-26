package taskpg

import (
	"testing"
)

// connect parses the pool configuration lazily. No DNS or remote server is needed.
func TestEndpointPolicy(t *testing.T) {
	for _, tc := range []struct {
		dsn string
		ok  bool
	}{
		{"host=/tmp/socket sslmode=disable", true},
		{"host=127.0.0.1 sslmode=disable", true},
		{"host=::1 sslmode=disable", true},
		{"host=pg.invalid sslmode=verify-full", true},
		{"host=pg.invalid sslmode=verify-ca", false},
		{"host=pg.invalid sslmode=prefer", false},
		{"host=pg.invalid sslmode=require", false},
		{"host=pg.invalid sslmode=disable", false},
		{"host=127.0.0.1,pg.invalid sslmode=disable", false},
	} {
		pool, err := connect(t.Context(), tc.dsn)
		if pool != nil {
			pool.Close()
		}
		if (err == nil) != tc.ok {
			t.Errorf("%s unexpected result: %v", tc.dsn, err)
		}
	}
}
