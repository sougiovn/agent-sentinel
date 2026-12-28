package main

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestAuthorizePeerPolicy(t *testing.T) {
	// 1. Owner login is permitted automatically with zero extra config.
	if err := AuthorizePeer(&PeerIdentity{LoginName: "Alice@GitHub", NodeName: "iphone"}, "alice@github", nil); err != nil {
		t.Fatalf("expected owner to be authorized, got: %v", err)
	}

	// 2. Another user on the same tailnet is rejected unless in allowedUsers.
	if err := AuthorizePeer(&PeerIdentity{LoginName: "bob@github", NodeName: "bob-laptop"}, "alice@github", nil); err == nil {
		t.Fatalf("expected non-owner tailnet member to be rejected")
	}
	if err := AuthorizePeer(&PeerIdentity{LoginName: "bob@github", NodeName: "bob-laptop"}, "alice@github", []string{"Bob@GitHub"}); err != nil {
		t.Fatalf("expected allowlisted user to be authorized, got: %v", err)
	}

	// 3. Funnel ingress is always rejected even if identity looks valid.
	if err := AuthorizePeer(&PeerIdentity{LoginName: "alice@github", IsFunnel: true}, "alice@github", nil); err == nil {
		t.Fatalf("expected Funnel traffic to be rejected")
	}

	// 4. ACL-tagged Leash node ("tagged-devices") fails closed unless allowedUsers is configured.
	if err := AuthorizePeer(&PeerIdentity{LoginName: "alice@github"}, "tagged-devices", nil); err == nil {
		t.Fatalf("expected tagged node with empty allowedUsers to fail closed")
	}
	if err := AuthorizePeer(&PeerIdentity{LoginName: "alice@github"}, "tagged-devices", []string{"alice@github"}); err != nil {
		t.Fatalf("expected tagged node with explicit allowedUsers to allow listed user: %v", err)
	}

	// 5. Tagged peer device cannot match a tagged node unless explicitly listed.
	if err := AuthorizePeer(&PeerIdentity{LoginName: "tagged-devices", NodeName: "ci-runner"}, "tagged-devices", nil); err == nil {
		t.Fatalf("expected tagged peer to be rejected")
	}
}

func TestUnixSocketProxyHTTPAndWebSocketUpgrade(t *testing.T) {
	sockPath := filepath.Join(t.TempDir(), "leash.sock")
	udsLn, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen unix: %v", err)
	}
	defer func() { _ = udsLn.Close() }()

	mux := http.NewServeMux()
	mux.HandleFunc("/api/status", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]string{
			"login":   r.Header.Get("X-Tailscale-User-Login"),
			"name":    r.Header.Get("X-Tailscale-User-Name"),
			"node":    r.Header.Get("X-Tailscale-Node-Name"),
			"spoofed": r.Header.Get("X-Tailscale-Spoof"),
		})
	})
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			http.Error(w, "expected websocket upgrade", http.StatusBadRequest)
			return
		}
		hj, ok := w.(http.Hijacker)
		if !ok {
			http.Error(w, "hijack unsupported", http.StatusInternalServerError)
			return
		}
		conn, rw, err := hj.Hijack()
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }()
		_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
		_ = rw.Flush()
		line, _ := rw.ReadString('\n')
		_, _ = rw.WriteString("echo:" + line)
		_ = rw.Flush()
	})

	upstreamSrv := &http.Server{Handler: mux}
	go func() { _ = upstreamSrv.Serve(udsLn) }()
	defer func() { _ = upstreamSrv.Close() }()

	currentPeer := &PeerIdentity{
		LoginName: "owner@example.com",
		UserName:  "Owner",
		NodeName:  "iphone.tailnet.ts.net",
	}
	proxyHandler := NewUnixSocketProxy(
		sockPath,
		&dynamicResolver{peer: &currentPeer},
		func() string { return "owner@example.com" },
		nil,
	)
	edge := httptest.NewServer(proxyHandler)
	defer edge.Close()

	// 1. Authorized HTTP request strips spoofed X-Tailscale-* headers and injects verified ones.
	req, _ := http.NewRequest(http.MethodGet, edge.URL+"/api/status", nil)
	req.Header.Set("X-Tailscale-Spoof", "evil")
	req.Header.Set("X-Tailscale-User-Login", "attacker@example.com")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET /api/status: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("expected 200, got %d: %s", resp.StatusCode, string(body))
	}
	var got map[string]string
	if err := json.NewDecoder(resp.Body).Decode(&got); err != nil {
		t.Fatalf("decode json: %v", err)
	}
	if got["login"] != "owner@example.com" || got["spoofed"] != "" {
		t.Fatalf("unexpected identity headers forwarded: %+v", got)
	}

	// 2. Funnel header is rejected with 403.
	funnelReq, _ := http.NewRequest(http.MethodGet, edge.URL+"/api/status", nil)
	funnelReq.Header.Set("Tailscale-Funnel-Request", "?1")
	funnelResp, err := http.DefaultClient.Do(funnelReq)
	if err != nil {
		t.Fatalf("funnel request failed: %v", err)
	}
	_ = funnelResp.Body.Close()
	if funnelResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for funnel request, got %d", funnelResp.StatusCode)
	}

	// 3. WebSocket HTTP/1.1 Upgrade streams bidirectionally over the Unix socket.
	rawConn, err := net.Dial("tcp", strings.TrimPrefix(edge.URL, "http://"))
	if err != nil {
		t.Fatalf("dial edge: %v", err)
	}
	defer func() { _ = rawConn.Close() }()
	_, _ = rawConn.Write([]byte("GET /ws HTTP/1.1\r\nHost: leash.ts.net\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"))
	reader := bufio.NewReader(rawConn)
	statusLine, err := reader.ReadString('\n')
	if err != nil || !strings.Contains(statusLine, "101") {
		t.Fatalf("expected 101 Switching Protocols, got %q (err=%v)", statusLine, err)
	}
	for {
		line, err := reader.ReadString('\n')
		if err != nil || line == "\r\n" {
			break
		}
	}
	_, _ = rawConn.Write([]byte("ping-from-pwa\n"))
	echoed, err := reader.ReadString('\n')
	if err != nil || strings.TrimSpace(echoed) != "echo:ping-from-pwa" {
		t.Fatalf("expected bidirectional upgraded stream echo, got %q (err=%v)", echoed, err)
	}

	// 4. Unauthorized tailnet user is blocked before reaching the Unix socket.
	currentPeer = &PeerIdentity{LoginName: "intruder@example.com", NodeName: "shared-box"}
	unauthResp, err := http.Get(edge.URL + "/api/status")
	if err != nil {
		t.Fatalf("GET unauthorized: %v", err)
	}
	_ = unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for intruder, got %d", unauthResp.StatusCode)
	}
}

type dynamicResolver struct {
	peer **PeerIdentity
}

func (d *dynamicResolver) ResolvePeer(_ context.Context, _ string) (*PeerIdentity, error) {
	return *d.peer, nil
}
