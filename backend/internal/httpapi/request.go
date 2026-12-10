package httpapi

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
)

type RequestInfo struct {
	IP        string
	UserAgent string
}

func RequestInfoFrom(r *http.Request) RequestInfo {
	return RequestInfo{
		IP:        requestIP(r),
		UserAgent: strings.TrimSpace(r.UserAgent()),
	}
}

// QueryBool reads an optional boolean query parameter, false when absent.
func QueryBool(r *http.Request, name string) (bool, error) {
	value := r.URL.Query().Get(name)
	if value == "" {
		return false, nil
	}
	b, err := strconv.ParseBool(value)
	if err != nil {
		return false, fmt.Errorf("%s must be a boolean", name)
	}
	return b, nil
}

type trustedProxiesKey struct{}

// WithTrustedProxies names the networks whose forwarded host and scheme
// RequestBaseURL believes besides loopback.
func WithTrustedProxies(ctx context.Context, networks []netip.Prefix) context.Context {
	return context.WithValue(ctx, trustedProxiesKey{}, networks)
}

func trustedProxyRequest(r *http.Request) bool {
	if LoopbackRequest(r) {
		return true
	}
	addr, err := netip.ParseAddrPort(r.RemoteAddr)
	if err != nil {
		return false
	}
	networks, _ := r.Context().Value(trustedProxiesKey{}).([]netip.Prefix)
	return slices.ContainsFunc(networks, func(network netip.Prefix) bool { return network.Contains(addr.Addr().Unmap()) })
}

func RequestBaseURL(r *http.Request) string {
	var host, proto string
	if trustedProxyRequest(r) {
		host = firstHeaderValue(r.Header.Get("X-Forwarded-Host"))
		proto = strings.ToLower(firstHeaderValue(r.Header.Get("X-Forwarded-Proto")))
	}
	if host == "" {
		host = strings.TrimSpace(r.Host)
	}
	if host == "" {
		return ""
	}
	if proto != "http" && proto != "https" {
		proto = "http"
		if r.TLS != nil {
			proto = "https"
		}
	}
	return proto + "://" + host
}

func requestIP(r *http.Request) string {
	for _, header := range []string{"X-Forwarded-For", "X-Real-IP"} {
		raw := strings.TrimSpace(r.Header.Get(header))
		if raw == "" {
			continue
		}
		host := strings.TrimSpace(strings.Split(raw, ",")[0])
		if ip := net.ParseIP(host); ip != nil {
			return ip.String()
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	if ip := net.ParseIP(host); ip != nil {
		return ip.String()
	}
	return strings.TrimSpace(host)
}

func firstHeaderValue(value string) string {
	part, _, _ := strings.Cut(value, ",")
	return strings.TrimSpace(part)
}

// TrustedLocalRequest reports a loopback request addressed to a loopback host
// that carries no proxy headers, so it did not pass through a proxy.
func TrustedLocalRequest(r *http.Request) bool {
	if !LoopbackRequest(r) {
		return false
	}
	host := (&url.URL{Host: r.Host}).Hostname()
	if host != "localhost" && host != "127.0.0.1" && host != "::1" {
		return false
	}
	return !ForwardedRequest(r)
}

// ForwardedRequest reports a request that carries proxy headers.
func ForwardedRequest(r *http.Request) bool {
	for _, name := range []string{"Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "CF-Connecting-IP"} {
		if r.Header.Get(name) != "" {
			return true
		}
	}
	return false
}

func LoopbackRequest(r *http.Request) bool {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// WebSocketProtocol returns the value of the handshake subprotocol with
// prefix, the only place a browser WebSocket can carry credentials.
func WebSocketProtocol(r *http.Request, prefix string) string {
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		return ""
	}
	for _, protocol := range strings.Split(r.Header.Get("Sec-WebSocket-Protocol"), ",") {
		if value, ok := strings.CutPrefix(strings.TrimSpace(protocol), prefix); ok {
			return value
		}
	}
	return ""
}
