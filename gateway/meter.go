package gateway

import (
	"bytes"
	"encoding/json"
	"time"
	"unicode/utf8"
)

const maxEventBytes = 1 << 20

// Parse a bounded event at a time without retaining a transcript. Missing
// protocol completion is unknown even on a clean TCP EOF.
type meter struct {
	start                   time.Time
	obs                     *Observation
	pending, event          []byte
	tokens                  *int64
	format                  string
	done, failed, malformed bool
	lineStart               int
	dispatch                func([]byte) bool
	eventFailed             bool
}

// Hold the raw event until its blank line identifies it. A CLI may close
// the request as soon as it sees the terminal event, so that one is only
// dispatched by finish after a clean upstream EOF.
func (m *meter) feed(b []byte, stream bool) bool {
	if !stream {
		if len(m.pending)+len(b) > maxEventBytes {
			m.malformed = true
		} else if !m.malformed {
			m.pending = append(m.pending, b...)
		}
		return true
	}
	for len(b) > 0 {
		n := bytes.IndexByte(b, '\n') + 1
		if n == 0 {
			n = len(b)
		}
		if len(m.pending)+n > maxEventBytes {
			m.malformed = true
			return false
		}
		m.pending = append(m.pending, b[:n]...)
		b = b[n:]
		if m.pending[len(m.pending)-1] != '\n' {
			break
		}
		line := bytes.TrimSuffix(m.pending[m.lineStart:len(m.pending)-1], []byte("\r"))
		m.lineStart = len(m.pending)
		if !utf8.Valid(line) || bytes.IndexByte(line, '\r') >= 0 {
			m.malformed = true
			return false
		}
		if m.done {
			// Preserve only complete comments and blank lines after completion.
			if len(line) > 0 && line[0] != ':' {
				m.malformed = true
				return false
			}
			continue
		}
		m.line(line)
		if m.malformed {
			return false
		}
		if len(line) == 0 && !m.done {
			if m.dispatch != nil && !m.dispatch(m.pending) {
				return false
			}
			m.pending = m.pending[:0]
			m.lineStart = 0
		}
	}
	return true
}

// A newline finishes a field, not the event. In particular, EOF immediately
// after "data: [DONE]\n" leaves the client without a dispatched terminal event.
func (m *meter) line(b []byte) {
	if len(b) == 0 {
		if len(m.event) != 0 {
			m.failed = m.failed || m.eventFailed
			m.consume(m.event, true)
			m.event = m.event[:0]
		}
		m.eventFailed = false
		return
	}
	field, value, _ := bytes.Cut(b, []byte(":"))
	value = bytes.TrimPrefix(value, []byte(" "))
	switch string(field) {
	case "event":
		m.eventFailed = failureType(string(value))
		return
	case "data":
	default:
		return
	}
	m.event = append(m.event, value...)
	m.event = append(m.event, '\n')
}

func failureType(typ string) bool {
	return typ == "error" || typ == "response.failed" || typ == "response.incomplete"
}

func (m *meter) consume(b []byte, stream bool) {
	b = bytes.TrimSpace(b)
	if stream && bytes.Equal(b, []byte("[DONE]")) {
		if m.format == Chat {
			m.done = true
		} else {
			m.malformed = true
		}
		return
	}
	var x map[string]any
	d := json.NewDecoder(bytes.NewReader(b))
	d.UseNumber()
	if !json.Valid(b) || d.Decode(&x) != nil || x == nil {
		m.malformed = true
		return
	}
	typ, _ := x["type"].(string)
	if failureType(typ) || x["error"] != nil {
		m.failed = true
	}
	switch m.format {
	case Messages:
		_, content := x["content"].([]any)
		m.done = m.done || stream && typ == "message_stop" || !stream && content
	case Responses:
		m.done = m.done || stream && typ == "response.completed" || !stream && x["status"] == "completed"
	case Chat:
		_, choices := x["choices"].([]any)
		m.done = m.done || !stream && choices
	}
	if res, ok := x["response"].(map[string]any); ok {
		x["usage"] = res["usage"]
	}
	if u, ok := x["usage"].(map[string]any); ok {
		for _, k := range []string{"output_tokens", "completion_tokens"} {
			if v, ok := u[k].(json.Number); ok {
				if n, e := v.Int64(); e == nil && n >= 0 {
					m.tokens = &n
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
	if !stream && !m.malformed {
		m.consume(m.pending, false)
	}
	if m.failed {
		m.obs.Outcome = "error"
	} else if m.done && !m.malformed && (!stream || m.lineStart == len(m.pending)) {
		if stream && m.dispatch != nil && !m.dispatch(m.pending) {
			return
		}
		m.obs.Outcome = "success"
		// Earlier chunks may only describe provisional usage.
		m.obs.OutputTokens = m.tokens
	}
}
