package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func disableRealMDNSForTest(t *testing.T) {
	t.Helper()
	prev := newLANMDNSResponder
	newLANMDNSResponder = func(context.Context, string, int, []string) *mdnsResponder {
		return nil
	}
	t.Cleanup(func() {
		newLANMDNSResponder = prev
	})
}

func TestLANActuallyNegotiatesHTTP2(t *testing.T) {
	disableRealMDNSForTest(t)
	probe, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := probe.Addr().(*net.TCPAddr).Port
	_ = probe.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ready := make(chan event, 1)
	done := make(chan error, 1)
	go func() {
		done <- runLAN(ctx, t.TempDir(), port, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, r.Proto) }), func(e event) { ready <- e })
	}()
	var info event
	select {
	case info = <-ready:
	case err = <-done:
		t.Fatal(err)
	case <-time.After(5 * time.Second):
		t.Fatal("listener did not start")
	}
	transport := &http.Transport{ForceAttemptHTTP2: true, TLSClientConfig: &tls.Config{InsecureSkipVerify: true, VerifyConnection: func(state tls.ConnectionState) error {
		digest := sha256.Sum256(state.PeerCertificates[0].Raw)
		if hex.EncodeToString(digest[:]) != info.Fingerprint {
			return fmt.Errorf("fingerprint mismatch")
		}
		return nil
	}}}
	defer transport.CloseIdleConnections()
	response, err := (&http.Client{Transport: transport, Timeout: 5 * time.Second}).Get(fmt.Sprintf("https://127.0.0.1:%d/", port))
	if err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()
	if response.ProtoMajor != 2 {
		t.Fatalf("got %s, expected HTTP/2", response.Proto)
	}
	if response.TLS == nil || response.TLS.NegotiatedProtocol != "h2" || response.TLS.Version != tls.VersionTLS13 {
		t.Fatalf("unexpected TLS state: %+v", response.TLS)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("listener did not stop")
	}
}

func TestHTTPSServerNegotiatesHTTP2AndTLS13(t *testing.T) {
	cert, err := lanCertificate(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := newHTTPSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, r.Proto) }), cert)
	done := make(chan error, 1)
	go func() { done <- server.ServeTLS(listener, "", "") }()
	defer func() {
		_ = server.Close()
		<-done
	}()
	digest := sha256.Sum256(cert.Certificate[0])
	pin := hex.EncodeToString(digest[:])
	transport := &http.Transport{ForceAttemptHTTP2: true, TLSClientConfig: &tls.Config{InsecureSkipVerify: true, VerifyConnection: func(state tls.ConnectionState) error {
		got := sha256.Sum256(state.PeerCertificates[0].Raw)
		if hex.EncodeToString(got[:]) != pin {
			return fmt.Errorf("fingerprint mismatch")
		}
		return nil
	}}}
	defer transport.CloseIdleConnections()
	response, err := (&http.Client{Transport: transport, Timeout: 5 * time.Second}).Get("https://" + listener.Addr().String() + "/")
	if err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()
	if response.ProtoMajor != 2 || response.TLS == nil || response.TLS.NegotiatedProtocol != "h2" || response.TLS.Version != tls.VersionTLS13 {
		t.Fatalf("got proto=%s tls=%+v, expected HTTP/2 over TLS 1.3", response.Proto, response.TLS)
	}
}

func TestLANIdentitySurvivesRestart(t *testing.T) {
	dir := t.TempDir()
	first, err := lanCertificate(dir)
	if err != nil {
		t.Fatal(err)
	}
	second, err := lanCertificate(dir)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(first.Certificate[0], second.Certificate[0]) {
		t.Fatal("certificate changed after restart")
	}
	info, err := os.Stat(filepath.Join(dir, "lan-identity.pem"))
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm()&0077 != 0 {
		t.Fatal("private key is readable by other users")
	}
	if err := os.WriteFile(filepath.Join(dir, "lan-identity.pem"), []byte("corrupt"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := lanCertificate(dir); err == nil {
		t.Fatal("corrupt identity must not be silently replaced")
	}
}

func TestLANReportsOccupiedPortError(t *testing.T) {
	occupied, err := net.Listen("tcp4", "0.0.0.0:0")
	if err != nil {
		t.Fatal(err)
	}
	defer occupied.Close()
	port := occupied.Addr().(*net.TCPAddr).Port
	err = runLAN(context.Background(), t.TempDir(), port, http.NotFoundHandler(), func(event) {})
	if err == nil || !strings.HasPrefix(err.Error(), "lan:端口 ") {
		t.Fatalf("expected user-facing lan port error, got %v", err)
	}
}

func TestLANSkipsMDNSWhenPortZero(t *testing.T) {
	var called atomic.Int32
	prev := newLANMDNSResponder
	newLANMDNSResponder = func(context.Context, string, int, []string) *mdnsResponder {
		called.Add(1)
		return nil
	}
	t.Cleanup(func() { newLANMDNSResponder = prev })

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ready := make(chan event, 1)
	done := make(chan error, 1)
	go func() {
		done <- runLAN(ctx, t.TempDir(), 0, http.NotFoundHandler(), func(e event) { ready <- e })
	}()
	select {
	case <-ready:
	case err := <-done:
		t.Fatal(err)
	case <-time.After(5 * time.Second):
		t.Fatal("listener did not start")
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("listener did not stop")
	}
	if called.Load() != 0 {
		t.Fatalf("expected port 0 not to start mDNS responder, called %d times", called.Load())
	}
}

func TestLANRetriesMDNSStartupAndClosesOnCancel(t *testing.T) {
	prevStarter := newLANMDNSResponder
	prevRefresh := lanMDNSRefreshInterval
	lanMDNSRefreshInterval = 20 * time.Millisecond
	t.Cleanup(func() {
		newLANMDNSResponder = prevStarter
		lanMDNSRefreshInterval = prevRefresh
	})

	en0 := makeTestMulticastInterface(4, "en0", "192.168.1.20/24")
	tr := newMockMDNSTransport()
	started := make(chan struct{}, 1)
	var attempts atomic.Int32
	newLANMDNSResponder = func(ctx context.Context, fingerprint string, port int, addresses []string) *mdnsResponder {
		if attempts.Add(1) == 1 {
			return nil
		}
		cfg, ok := newMDNSServiceConfig(fingerprint, port)
		if !ok {
			return nil
		}
		r := newMDNSResponder(ctx, cfg, tr, addresses, func() ([]multicastInterface, error) {
			return []multicastInterface{en0}, nil
		})
		select {
		case started <- struct{}{}:
		default:
		}
		return r
	}

	probe, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := probe.Addr().(*net.TCPAddr).Port
	_ = probe.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ready := make(chan event, 1)
	done := make(chan error, 1)
	go func() {
		done <- runLAN(ctx, t.TempDir(), port, http.NotFoundHandler(), func(e event) { ready <- e })
	}()
	select {
	case <-ready:
	case err := <-done:
		t.Fatal(err)
	case <-time.After(5 * time.Second):
		t.Fatal("listener did not start")
	}

	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("expected runLAN to retry mDNS startup after initial nil")
	}
	tr.waitSentCount(t, 1)
	tr.drainSent()

	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("listener did not stop")
	}

	goodbyes := tr.drainSent()
	if len(goodbyes) == 0 {
		t.Fatal("expected retried responder to send goodbye on runLAN shutdown")
	}
	_, ttls, anyFlush := extractARecords(t, goodbyes[len(goodbyes)-1].data)
	for _, ttl := range ttls {
		if ttl != 0 {
			t.Fatalf("expected goodbye TTL=0, got %d", ttl)
		}
	}
	if anyFlush {
		t.Fatal("expected goodbye without cache-flush bit")
	}
}
