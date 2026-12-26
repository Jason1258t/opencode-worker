// Package browser captures trusted local test pages in a disposable Chrome profile.
package browser

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"image/png"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type Config struct {
	Chrome   string
	URL      string
	Selector string
	Timeout  time.Duration
}

type Receipt struct {
	SHA256     string `json:"sha256"`
	Size       int    `json:"sizeBytes"`
	HTTPStatus int    `json:"httpStatus"`
	Width      int    `json:"width"`
	Height     int    `json:"height"`
}

func Find() string {
	for _, candidate := range []string{"chromium", "chromium-browser", "google-chrome", "chrome-headless-shell", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"} {
		if p, err := exec.LookPath(candidate); err == nil && filepath.IsAbs(p) {
			return p
		}
	}
	return ""
}

func origin(raw string) (string, error) {
	u, e := url.Parse(raw)
	if e == nil && u.Scheme == "http" && u.User == nil && u.Hostname() == "127.0.0.1" && u.Fragment == "" && u.RawQuery == "" && !u.ForceQuery && !strings.ContainsAny(raw, "\\#") {
		if n, e := strconv.Atoi(u.Port()); e == nil && n > 0 && n <= 65535 && u.Host == "127.0.0.1:"+strconv.Itoa(n) {
			return "http://" + u.Host + "/", nil
		}
	}
	return "", errors.New("expected http://127.0.0.1:PORT/path without credentials, query or fragment")
}

// Capture never passes an existing profile, debugging TCP port or inherited
// credentials to Chrome. Returned bytes are bounded and checked before use.
func Capture(ctx context.Context, c Config) (data []byte, receipt Receipt, err error) {
	base, err := origin(c.URL)
	if err != nil {
		return nil, receipt, err
	}
	if c.Timeout <= 0 || c.Timeout > 2*time.Minute || len(c.Selector) > 512 || len(c.URL) > 2048 {
		return nil, receipt, errors.New("invalid capture parameters")
	}
	if c.Selector == "" {
		c.Selector = "body"
	}
	if c.Chrome == "" {
		c.Chrome = Find()
	}
	if !filepath.IsAbs(c.Chrome) {
		return nil, receipt, errors.New("absolute Chromium executable required")
	}
	ctx, cancel := context.WithTimeout(ctx, c.Timeout)
	defer cancel()
	if err = ctx.Err(); err != nil {
		return nil, receipt, err
	}
	dir, err := os.MkdirTemp("", "forge-browser-")
	if err != nil {
		return nil, receipt, err
	}
	defer func() { err = errors.Join(err, os.RemoveAll(dir)) }()
	cin, tx, err := os.Pipe()
	if err != nil {
		return nil, receipt, err
	}
	defer cin.Close()
	defer tx.Close()
	rx, cout, err := os.Pipe()
	if err != nil {
		return nil, receipt, err
	}
	defer rx.Close()
	defer cout.Close()
	cmd := exec.Command(c.Chrome, "--headless", "--use-mock-keychain", "--password-store=basic", "--remote-debugging-pipe", "--user-data-dir="+filepath.Join(dir, "profile"),
		"--disable-background-networking", "--disable-sync", "--disable-component-update", "--disable-extensions", "--no-first-run",
		"--no-default-browser-check", "--disable-crash-reporter", "--disable-quic", "--disable-default-apps", "--disable-breakpad",
		"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
		"--proxy-server=http://127.0.0.1:0", "--proxy-bypass-list=<-loopback>;"+strings.TrimSuffix(strings.TrimPrefix(base, "http://"), "/"),
		"--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--window-size=1280,800", "about:blank")
	cmd.ExtraFiles = []*os.File{cin, cout}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Dir = dir
	cmd.Env = []string{"HOME=" + dir, "TMPDIR=" + dir, "XDG_CONFIG_HOME=" + dir, "XDG_CACHE_HOME=" + dir, "PATH=/usr/bin:/bin", "LANG=en_US.UTF-8"}
	if err = cmd.Start(); err != nil {
		return nil, receipt, err
	}
	cin.Close()
	cout.Close()
	// Closing both pipes unblocks a pending read or write, including a stalled startup.
	done := make(chan struct{})
	stop := context.AfterFunc(ctx, func() { rx.Close(); tx.Close(); close(done) })
	defer func() {
		if !stop() {
			<-done
		}
		tx.Close()
		rx.Close()
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		_ = cmd.Wait()
		if ctx.Err() != nil {
			err = ctx.Err()
		}
	}()
	scan := bufio.NewScanner(rx)
	scan.Buffer(make([]byte, 64<<10), 16<<20)
	scan.Split(func(in []byte, eof bool) (int, []byte, error) {
		if i := bytes.IndexByte(in, 0); i >= 0 {
			return i + 1, in[:i], nil
		}
		if eof && len(in) > 0 {
			return 0, nil, io.ErrUnexpectedEOF
		}
		return 0, nil, nil
	})
	p := protocol{tx: tx, rx: scan, base: base}
	data, err = p.capture(ctx, c)
	if err != nil {
		return nil, receipt, err
	}
	info, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		return nil, receipt, err
	}
	receipt = Receipt{fmt.Sprintf("%x", sha256.Sum256(data)), len(data), p.status, info.Width, info.Height}
	return data, receipt, nil
}

type protocol struct {
	tx                 io.Writer
	rx                 *bufio.Scanner
	seq                int
	session, base, url string
	status             int
}
type object map[string]any

func (p *protocol) send(method string, params object) (int, error) {
	p.seq++
	msg := object{"id": p.seq, "method": method, "params": params}
	if p.session != "" {
		msg["sessionId"] = p.session
	}
	b, err := json.Marshal(msg)
	if err != nil {
		return 0, err
	}
	_, err = p.tx.Write(append(b, 0))
	return p.seq, err
}

func (p *protocol) call(method string, params object, out any) error {
	id, err := p.send(method, params)
	if err != nil {
		return err
	}
	for p.rx.Scan() {
		var msg struct {
			ID     int
			Method string
			Error  json.RawMessage
			Result json.RawMessage
			Params struct {
				RequestID string
				Type      string
				Request   struct{ URL string }
				Response  struct {
					Status int
					URL    string
				}
			}
		}
		if err = json.Unmarshal(p.rx.Bytes(), &msg); err != nil {
			return err
		}
		if msg.Method == "Fetch.requestPaused" {
			action := "Fetch.continueRequest"
			args := object{"requestId": msg.Params.RequestID}
			if !strings.HasPrefix(msg.Params.Request.URL, p.base) {
				action = "Fetch.failRequest"
				args["errorReason"] = "BlockedByClient"
			}
			if _, err = p.send(action, args); err != nil {
				return err
			}
		}
		if msg.Method == "Network.responseReceived" && msg.Params.Type == "Document" && msg.Params.Response.URL == p.url {
			p.status = msg.Params.Response.Status
		}
		if msg.ID != id {
			continue
		}
		if msg.Error != nil {
			return fmt.Errorf("Chromium rejected %s", method)
		}
		if out != nil {
			return json.Unmarshal(msg.Result, out)
		}
		return nil
	}
	if e := p.rx.Err(); e != nil {
		return e
	}
	return errors.New("Chromium closed the debugging pipe")
}

func (p *protocol) capture(ctx context.Context, c Config) ([]byte, error) {
	var target struct{ TargetID, SessionID, ErrorText string }
	if err := p.call("Target.createTarget", object{"url": "about:blank"}, &target); err != nil {
		return nil, err
	}
	if err := p.call("Target.attachToTarget", object{"targetId": target.TargetID, "flatten": true}, &target); err != nil {
		return nil, err
	}
	p.session = target.SessionID
	for _, method := range []string{"Network.enable", "Fetch.enable"} {
		if err := p.call(method, object{}, nil); err != nil {
			return nil, err
		}
	}
	p.url = c.URL
	if p.url+"/" == p.base {
		p.url = p.base
	}
	if err := p.call("Page.navigate", object{"url": p.url}, &target); err != nil {
		return nil, err
	}
	if target.ErrorText != "" || p.status < 200 || p.status >= 300 {
		return nil, fmt.Errorf("local document did not load successfully (HTTP %d)", p.status)
	}
	selector, _ := json.Marshal(c.Selector)
	address, _ := json.Marshal(p.url)
	expression := `location.href===` + string(address) + ` && document.readyState==='complete' && !!document.querySelector(` + string(selector) + `)?.getClientRects().length`
	for {
		var state struct {
			Result           struct{ Value bool }
			ExceptionDetails json.RawMessage
		}
		if err := p.call("Runtime.evaluate", object{"expression": expression, "returnByValue": true}, &state); err != nil {
			return nil, err
		}
		if state.ExceptionDetails != nil {
			return nil, errors.New("readiness selector failed")
		}
		if state.Result.Value {
			break
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(75 * time.Millisecond):
		}
	}
	var shot struct{ Data []byte }
	if err := p.call("Page.captureScreenshot", object{"format": "png"}, &shot); err != nil {
		return nil, err
	}
	return shot.Data, nil
}
