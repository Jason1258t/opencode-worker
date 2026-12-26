package exchange

import (
	"crypto/tls"
	"errors"
	"github.com/nats-io/nats.go"
	"net"
	"net/url"
	"strconv"
	"strings"
	"time"
)

var errBroker = errors.New("invalid broker endpoint or missing authentication")

// Endpoint rejects credentials in URLs, discovery lists and remote plaintext.
func Endpoint(address, token string) (string, error) {
	if strings.ContainsAny(token, " \t\r\n\x00") {
		return "", errBroker
	}
	u, e := url.Parse(address)
	if e != nil || u.Hostname() == "" || u.User != nil || u.Path != "" || strings.ContainsAny(address, ",%?#\\ \r\n\t") {
		return "", errBroker
	}
	port, e := strconv.ParseUint(u.Port(), 10, 16)
	if e != nil || port == 0 {
		return "", errBroker
	}
	local := net.ParseIP(u.Hostname()).IsLoopback()
	if !(u.Scheme == "nats" && local || u.Scheme == "tls" && (local || token != "")) {
		return "", errBroker
	}
	// Reconstruct a single canonical address, never a NATS server list.
	address = u.Scheme + "://" + net.JoinHostPort(u.Hostname(), strconv.FormatUint(port, 10))
	return address, nil
}

// Connect uses a bounded dial. The caller owns reconnection and recovery.
func Connect(address, token string) (*nats.Conn, error) {
	address, err := Endpoint(address, token)
	if err != nil {
		return nil, err
	}
	opts := []nats.Option{nats.NoReconnect(), nats.IgnoreDiscoveredServers(), nats.Timeout(3 * time.Second),
		nats.ErrorHandler(func(*nats.Conn, *nats.Subscription, error) {})}
	if strings.HasPrefix(address, "tls://") {
		opts = append(opts, nats.Secure(&tls.Config{MinVersion: tls.VersionTLS12}))
	}
	if token != "" {
		opts = append(opts, nats.Token(token))
	}
	return nats.Connect(address, opts...)
}
