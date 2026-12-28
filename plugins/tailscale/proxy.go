package main

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
)

const taggedDevicesLogin = "tagged-devices"

// PeerIdentity holds the verified Tailscale identity of a connecting client.
type PeerIdentity struct {
	LoginName string
	UserName  string
	NodeName  string
	IsFunnel  bool
}

// WhoIsResolver abstracts Tailscale LocalClient.WhoIs so authorization and
// reverse-proxying can be unit-tested without a live tailnet.
type WhoIsResolver interface {
	ResolvePeer(ctx context.Context, remoteAddr string) (*PeerIdentity, error)
}

// OwnerProvider returns the current node owner login (e.g. "alice@github" or "tagged-devices").
type OwnerProvider func() string

// AuthorizePeer enforces Leash's zero-token Tailscale identity policy:
//   - Funnel / internet ingress is always rejected.
//   - Empty or unauthenticated peer identities are rejected.
//   - Tagged peer devices ("tagged-devices") are rejected unless explicitly listed in allowedUsers.
//   - When the Leash node itself is user-owned, that owner login is allowed automatically, plus any allowedUsers.
//   - When the Leash node is ACL-tagged ("tagged-devices"), access fails closed unless allowedUsers lists the peer.
func AuthorizePeer(peer *PeerIdentity, ownerLogin string, allowedUsers []string) error {
	if peer == nil {
		return fmt.Errorf("missing Tailscale peer identity")
	}
	if peer.IsFunnel {
		return fmt.Errorf("Tailscale Funnel ingress is not permitted")
	}
	login := strings.TrimSpace(peer.LoginName)
	if login == "" {
		return fmt.Errorf("peer has no Tailscale user login")
	}

	for _, allowed := range allowedUsers {
		trimmed := strings.TrimSpace(allowed)
		if trimmed != "" && strings.EqualFold(login, trimmed) {
			return nil
		}
	}

	if strings.EqualFold(login, taggedDevicesLogin) {
		return fmt.Errorf("tagged device %q is not in plugins.tailscale.allowedUsers", peer.NodeName)
	}

	owner := strings.TrimSpace(ownerLogin)
	if owner == "" {
		return fmt.Errorf("node owner identity is not resolved yet")
	}
	if strings.EqualFold(owner, taggedDevicesLogin) {
		return fmt.Errorf(
			"this Leash Tailscale node is ACL-tagged (%s); add your login (%s) to plugins.tailscale.allowedUsers",
			taggedDevicesLogin,
			login,
		)
	}
	if strings.EqualFold(login, owner) {
		return nil
	}
	return fmt.Errorf("Tailscale user %q is not authorized to access this Leash daemon", login)
}

// NewUnixSocketProxy builds an HTTP + WebSocket reverse proxy forwarding verified tailnet
// requests over Leash's 0600 Unix domain socket.
func NewUnixSocketProxy(
	upstreamSocket string,
	resolver WhoIsResolver,
	ownerFn OwnerProvider,
	allowedUsers []string,
) http.Handler {
	target := &url.URL{
		Scheme: "http",
		Host:   "leash.local",
	}
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", upstreamSocket)
		},
	}

	proxy := &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(target)
			pr.Out.Host = pr.In.Host
			// Strip any client-supplied X-Tailscale-* headers before injecting verified ones.
			for k := range pr.Out.Header {
				if strings.HasPrefix(strings.ToLower(k), "x-tailscale-") {
					pr.Out.Header.Del(k)
				}
			}
			if peer, ok := pr.In.Context().Value(peerContextKey{}).(*PeerIdentity); ok && peer != nil {
				pr.Out.Header.Set("X-Tailscale-User-Login", peer.LoginName)
				if peer.UserName != "" {
					pr.Out.Header.Set("X-Tailscale-User-Name", peer.UserName)
				}
				if peer.NodeName != "" {
					pr.Out.Header.Set("X-Tailscale-Node-Name", peer.NodeName)
				}
			}
		},
		Transport: transport,
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadGateway)
			_, _ = fmt.Fprintf(w, `{"error":%q}`, "Leash daemon socket unreachable: "+err.Error())
		},
	}

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Tailscale-Funnel-Request") != "" {
			writeJSONError(w, http.StatusForbidden, "Tailscale Funnel ingress is not permitted")
			return
		}
		peer, err := resolver.ResolvePeer(r.Context(), r.RemoteAddr)
		if err != nil {
			writeJSONError(w, http.StatusForbidden, "could not verify Tailscale peer identity: "+err.Error())
			return
		}
		if err := AuthorizePeer(peer, ownerFn(), allowedUsers); err != nil {
			writeJSONError(w, http.StatusForbidden, err.Error())
			return
		}
		ctx := context.WithValue(r.Context(), peerContextKey{}, peer)
		proxy.ServeHTTP(w, r.WithContext(ctx))
	})
}

type peerContextKey struct{}

func writeJSONError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = fmt.Fprintf(w, `{"error":%q}`, msg)
}
