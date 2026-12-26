// Package lifecycle maintains one stopped Unix Worker profile.
package lifecycle

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
)

const (
	binaryName  = "forge-spirits"
	maxMetadata = 1 << 20
	maxBinary   = 256 << 20
)

type Manifest struct {
	Product string `json:"product"`
	Version string `json:"version"`
	GOOS    string `json:"goos"`
	GOARCH  string `json:"goarch"`
	API     int    `json:"api"`
	SHA256  string `json:"sha256"`
}

type Release struct {
	Manifest  Manifest `json:"manifest"`
	Signature []byte   `json:"signature"`
}

// SigningBytes is the complete, domain-separated Ed25519 message.
func (m Manifest) SigningBytes() []byte {
	b, _ := json.Marshal(m)
	return append([]byte("forge-spirits/release/v1\n"), b...)
}

func version(s string) ([]uint32, error) {
	parts := strings.Split(s, ".")
	if len(parts) != 3 {
		return nil, errors.New("expected stable X.Y.Z version")
	}
	v := make([]uint32, 3)
	for i, p := range parts {
		n, err := strconv.ParseUint(p, 10, 32)
		if err != nil || strconv.FormatUint(n, 10) != p {
			return nil, errors.New("invalid version component")
		}
		v[i] = uint32(n)
	}
	return v, nil
}

func (r Release) verify(key ed25519.PublicKey) error {
	m := r.Manifest
	if len(key) != ed25519.PublicKeySize || !ed25519.Verify(key, m.SigningBytes(), r.Signature) {
		return errors.New("invalid release signature")
	}
	if m.Product != binaryName || m.API != 1 || m.GOOS != runtime.GOOS || m.GOARCH != runtime.GOARCH {
		return errors.New("incompatible product, platform or API")
	}
	_, err := version(m.Version)
	return err
}

func openRegular(path string) (*os.File, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		f.Close()
		return nil, fmt.Errorf("expected regular file: %s", path)
	}
	return f, nil
}

func readJSON(path string, value any) error {
	f, err := openRegular(path)
	if err != nil {
		return err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, maxMetadata+1))
	if err != nil {
		return err
	}
	if len(b) > maxMetadata {
		return errors.New("metadata too large")
	}
	// Require exact field names and a single occurrence of each key. Compact
	// both sides so indentation is immaterial, including inside nested objects.
	var compact bytes.Buffer
	if err = json.Compact(&compact, b); err != nil {
		return err
	}
	if err = json.Unmarshal(b, value); err != nil {
		return err
	}
	canonical, err := json.Marshal(value)
	if err != nil || !bytes.Equal(canonical, compact.Bytes()) {
		return errors.New("expected canonical JSON field names, order and values")
	}
	return nil
}

// Hash exactly the bytes being staged, never re-open the source for copying.
func (m Manifest) copyVerified(dir string, dst io.Writer) error {
	f, err := openRegular(filepath.Join(dir, binaryName))
	if err != nil {
		return err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(dst, h), io.LimitReader(f, maxBinary+1))
	if err != nil {
		return err
	}
	if n == 0 || n > maxBinary || fmt.Sprintf("%x", h.Sum(nil)) != m.SHA256 {
		return errors.New("invalid binary size or SHA-256")
	}
	return nil
}
