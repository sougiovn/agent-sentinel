package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
)

var version = "0.2.0-alpha.0"

// StatusEvent is emitted as single-line JSON on stdout for leash-daemon to consume.
type StatusEvent struct {
	State       string `json:"state"`
	FQDN        string `json:"fqdn,omitempty"`
	URL         string `json:"url,omitempty"`
	TailnetName string `json:"tailnet_name,omitempty"`
	OwnerLogin  string `json:"owner_login,omitempty"`
	AuthURL     string `json:"auth_url,omitempty"`
	Error       string `json:"error,omitempty"`
}

type eventEmitter struct {
	mu   sync.Mutex
	last string
}

func (e *eventEmitter) emit(ev StatusEvent) {
	raw, err := json.Marshal(ev)
	if err != nil {
		return
	}
	line := string(raw)
	e.mu.Lock()
	defer e.mu.Unlock()
	if line == e.last {
		return
	}
	e.last = line
	_, _ = fmt.Fprintln(os.Stdout, line)
}

type localWhoIsResolver struct {
	lc *local.Client
}

func (r *localWhoIsResolver) ResolvePeer(ctx context.Context, remoteAddr string) (*PeerIdentity, error) {
	who, err := r.lc.WhoIs(ctx, remoteAddr)
	if err != nil {
		return nil, err
	}
	peer := &PeerIdentity{}
	if who.UserProfile != nil {
		peer.LoginName = who.UserProfile.LoginName
		peer.UserName = who.UserProfile.DisplayName
	}
	if who.Node != nil {
		peer.NodeName = strings.TrimSuffix(who.Node.Name, ".")
		if peer.NodeName == "" {
			peer.NodeName = who.Node.ComputedName
		}
	}
	if _, ok := who.CapMap[tailcfg.PeerCapability("https://tailscale.com/cap/funnel")]; ok {
		peer.IsFunnel = true
	}
	return peer, nil
}

func extractNodeMeta(st *ipnstate.Status, certDomains []string) (fqdn, tailnet, owner string) {
	if st != nil {
		if st.Self != nil {
			fqdn = strings.TrimSuffix(st.Self.DNSName, ".")
			if u, ok := st.User[st.Self.UserID]; ok {
				owner = u.LoginName
			}
		}
		if st.CurrentTailnet != nil {
			tailnet = st.CurrentTailnet.MagicDNSSuffix
			if tailnet == "" {
				tailnet = st.CurrentTailnet.Name
			}
		}
	}
	if fqdn == "" && len(certDomains) > 0 {
		fqdn = strings.TrimSuffix(certDomains[0], ".")
	}
	return fqdn, tailnet, owner
}

func parseAllowedUsers(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if t := strings.TrimSpace(p); t != "" {
			out = append(out, t)
		}
	}
	return out
}

func main() {
	showVersion := flag.Bool("version", false, "Print plugin version and exit")
	hostname := flag.String("hostname", "", "Tailscale device hostname (DNS label, required)")
	stateDir := flag.String("state-dir", "", "Directory for persistent tsnet node state (required)")
	upstreamSocket := flag.String("upstream-socket", "", "Path to leash-daemon Unix domain socket (required)")
	allowedUsersRaw := flag.String("allowed-users", "", "Comma-separated additional Tailscale user logins")
	watchStdin := flag.Bool("watch-stdin", true, "Exit cleanly when stdin closes (parent daemon exited)")
	flag.Parse()

	if *showVersion {
		fmt.Printf("leash-plugin-tailscale %s\n", version)
		return
	}

	logger := log.New(os.Stderr, "[leash-plugin-tailscale] ", log.LstdFlags)
	emitter := &eventEmitter{}

	if strings.TrimSpace(*hostname) == "" || strings.TrimSpace(*stateDir) == "" || strings.TrimSpace(*upstreamSocket) == "" {
		msg := "--hostname, --state-dir, and --upstream-socket are required"
		emitter.emit(StatusEvent{State: "error", Error: msg})
		logger.Fatal(msg)
	}

	if err := os.MkdirAll(*stateDir, 0o700); err != nil {
		msg := fmt.Sprintf("failed to create state dir: %v", err)
		emitter.emit(StatusEvent{State: "error", Error: msg})
		logger.Fatal(msg)
	}

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()

	if *watchStdin {
		go func() {
			_, _ = io.Copy(io.Discard, os.Stdin)
			logger.Println("stdin closed; shutting down sidecar")
			cancel()
		}()
	}

	emitter.emit(StatusEvent{State: "starting"})

	srv := &tsnet.Server{
		Hostname: strings.TrimSpace(*hostname),
		Dir:      *stateDir,
		AuthKey:  strings.TrimSpace(os.Getenv("TS_AUTHKEY")),
		Logf:     logger.Printf,
	}
	defer func() { _ = srv.Close() }()

	if err := srv.Start(); err != nil {
		msg := fmt.Sprintf("tsnet start failed: %v", err)
		emitter.emit(StatusEvent{State: "error", Error: msg})
		os.Exit(1)
	}

	lc, err := srv.LocalClient()
	if err != nil {
		msg := fmt.Sprintf("tsnet local client failed: %v", err)
		emitter.emit(StatusEvent{State: "error", Error: msg})
		os.Exit(1)
	}

	var ownerAtomic atomic.Value
	ownerAtomic.Store("")

	// Poll status during startup so interactive OAuth login URLs reach leash-daemon immediately
	// while srv.Up blocks waiting for authentication to finish.
	upDone := make(chan struct{})
	go func() {
		ticker := time.NewTicker(400 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-upDone:
				return
			case <-ticker.C:
				st, err := lc.Status(ctx)
				if err != nil || st == nil {
					continue
				}
				if st.BackendState == "NeedsLogin" || st.AuthURL != "" {
					emitter.emit(StatusEvent{
						State:   "needs_login",
						AuthURL: st.AuthURL,
					})
				}
			}
		}
	}()

	st, err := srv.Up(ctx)
	close(upDone)
	if err != nil {
		if ctx.Err() != nil {
			return
		}
		msg := fmt.Sprintf("tailscale up failed: %v", err)
		emitter.emit(StatusEvent{State: "error", Error: msg})
		os.Exit(1)
	}

	fqdn, tailnet, owner := extractNodeMeta(st, srv.CertDomains())
	ownerAtomic.Store(owner)

	ln, err := srv.ListenTLS("tcp", ":443")
	if err != nil {
		msg := fmt.Sprintf("failed to listen on tailnet TLS :443 (ensure HTTPS is enabled in your tailnet DNS settings): %v", err)
		emitter.emit(StatusEvent{State: "error", Error: msg})
		os.Exit(1)
	}
	defer func() { _ = ln.Close() }()

	if fqdn == "" {
		if domains := srv.CertDomains(); len(domains) > 0 {
			fqdn = strings.TrimSuffix(domains[0], ".")
		}
	}

	nodeURL := ""
	if fqdn != "" {
		nodeURL = "https://" + fqdn
	}
	emitter.emit(StatusEvent{
		State:       "running",
		FQDN:        fqdn,
		URL:         nodeURL,
		TailnetName: tailnet,
		OwnerLogin:  owner,
	})

	// Keep owner/FQDN fresh in the background if the tailnet state updates.
	go func() {
		ticker := time.NewTicker(10 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				cur, err := lc.Status(ctx)
				if err != nil || cur == nil {
					continue
				}
				if cur.BackendState == "NeedsLogin" {
					emitter.emit(StatusEvent{
						State:   "needs_login",
						AuthURL: cur.AuthURL,
					})
					continue
				}
				f, tn, ow := extractNodeMeta(cur, srv.CertDomains())
				if ow != "" {
					ownerAtomic.Store(ow)
				}
				if f != "" {
					emitter.emit(StatusEvent{
						State:       "running",
						FQDN:        f,
						URL:         "https://" + f,
						TailnetName: tn,
						OwnerLogin:  ow,
					})
				}
			}
		}
	}()

	handler := NewUnixSocketProxy(
		*upstreamSocket,
		&localWhoIsResolver{lc: lc},
		func() string {
			v, _ := ownerAtomic.Load().(string)
			return v
		},
		parseAllowedUsers(*allowedUsersRaw),
	)

	httpSrv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 15 * time.Second,
	}

	go func() {
		<-ctx.Done()
		shutCtx, shutCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer shutCancel()
		_ = httpSrv.Shutdown(shutCtx)
	}()

	if err := httpSrv.Serve(ln); err != nil && err != http.ErrServerClosed {
		if ctx.Err() == nil {
			msg := fmt.Sprintf("HTTPS server error: %v", err)
			emitter.emit(StatusEvent{State: "error", Error: msg})
			os.Exit(1)
		}
	}
}
