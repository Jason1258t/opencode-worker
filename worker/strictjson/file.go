// Package strictjson reads the same trusted delivery inputs in the operator CLI and Worker.
package strictjson

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strings"
	"unicode/utf8"
)

func Read(path string, dst any) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	const max = 64 << 10
	data, err := io.ReadAll(io.LimitReader(f, max+1))
	if err != nil {
		return err
	}
	if len(data) > max {
		return errors.New("JSON input exceeds 64 KiB")
	}
	if !utf8.Valid(data) {
		return errors.New("invalid UTF-8")
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err = decoder.Decode(dst); err != nil {
		return err
	}
	if decoder.Decode(new(any)) != io.EOF {
		return errors.New("expected a single JSON document")
	}
	return uniqueKeys(json.NewDecoder(bytes.NewReader(data)))
}

// encoding/json normally accepts duplicate keys and matches fields without
// regard to case. Reject ambiguous instructions before use.
func uniqueKeys(d *json.Decoder) error {
	value, err := d.Token()
	if err != nil {
		return err
	}
	if value != json.Delim('{') && value != json.Delim('[') {
		return nil
	}
	seen := map[string]bool{}
	for d.More() {
		if value == json.Delim('{') {
			tok, err := d.Token()
			if err != nil {
				return err
			}
			key := strings.ToLower(tok.(string))
			if seen[key] {
				return errors.New("duplicate JSON field")
			}
			seen[key] = true
		}
		if err := uniqueKeys(d); err != nil {
			return err
		}
	}
	_, err = d.Token()
	return err
}
