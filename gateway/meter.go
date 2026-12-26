package gateway

import (
	"bytes"
	"encoding/json"
	"time"
)

// Parse a bounded line at a time without retaining a transcript. Missing
// protocol completion is unknown even on a clean TCP EOF.
type meter struct {
	start              time.Time
	obs                *Observation
	pending            []byte
	skip, done, failed bool
}

func (m *meter) feed(b []byte, stream bool) {
	for len(b) > 0 {
		part, rest, cut := b, []byte(nil), false
		if stream {
			part, rest, cut = bytes.Cut(b, []byte("\n"))
		}
		if len(m.pending)+len(part) > 1<<20 {
			m.skip = true
			m.pending = nil
		}
		if !m.skip {
			m.pending = append(m.pending, part...)
		}
		if !cut {
			return
		}
		if !m.skip {
			m.consume(m.pending, true)
		}
		m.pending = m.pending[:0]
		m.skip = false
		b = rest
	}
}
func (m *meter) consume(b []byte, stream bool) {
	b = bytes.TrimSpace(b)
	if stream {
		if !bytes.HasPrefix(b, []byte("data:")) {
			return
		}
		b = bytes.TrimSpace(b[5:])
		if bytes.Equal(b, []byte("[DONE]")) {
			m.done = true
			return
		}
	}
	var x map[string]any
	d := json.NewDecoder(bytes.NewReader(b))
	d.UseNumber()
	if !json.Valid(b) || d.Decode(&x) != nil || x == nil {
		return
	}
	typ, _ := x["type"].(string)
	if typ == "error" || typ == "response.failed" || typ == "response.incomplete" || x["error"] != nil {
		m.failed = true
	}
	if typ == "message_stop" || typ == "response.completed" || !stream && (x["choices"] != nil || x["content"] != nil || x["status"] == "completed") {
		m.done = true
	}
	if res, ok := x["response"].(map[string]any); ok {
		x["usage"] = res["usage"]
	}
	if u, ok := x["usage"].(map[string]any); ok {
		for _, k := range []string{"output_tokens", "completion_tokens"} {
			if v, ok := u[k].(json.Number); ok {
				if n, e := v.Int64(); e == nil && n >= 0 {
					m.obs.OutputTokens = &n
				}
			}
		}
	}
	if !stream || m.obs.TTFTMs != nil {
		return
	}
	var text string
	if typ == "response.output_text.delta" {
		text, _ = x["delta"].(string)
	}
	if typ == "content_block_delta" {
		delta, _ := x["delta"].(map[string]any)
		text, _ = delta["text"].(string)
	}
	if choices, ok := x["choices"].([]any); ok && len(choices) > 0 {
		choice, _ := choices[0].(map[string]any)
		delta, _ := choice["delta"].(map[string]any)
		text, _ = delta["content"].(string)
	}
	if text != "" {
		n := time.Since(m.start).Milliseconds()
		m.obs.TTFTMs = &n
	}
}
func (m *meter) finish(stream bool) {
	if !stream && !m.skip {
		m.consume(m.pending, false)
	}
	if m.failed {
		m.obs.Outcome = "error"
	} else if m.done {
		m.obs.Outcome = "success"
	}
}
