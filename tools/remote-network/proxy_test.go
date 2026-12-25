package main

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"tailscale.com/tailcfg"
)

func TestBackendProxyReportsActualPeerAfterUntrustedForwardedHeader(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, r.Header.Get("X-Forwarded-For"))
	}))
	defer backend.Close()
	target, _ := url.Parse(backend.URL)
	proxy := newBackendProxy(target)
	defer proxy.Transport.(*http.Transport).CloseIdleConnections()
	request := httptest.NewRequest(http.MethodGet, "http://192.168.1.8:7691/v1/status", nil)
	request.RemoteAddr = net.JoinHostPort("100.64.0.7", "12345")
	request.Header.Set("X-Forwarded-For", "8.8.8.8")
	response := httptest.NewRecorder()
	proxy.ServeHTTP(response, request)
	parts := strings.Split(response.Body.String(), ",")
	if response.Code != http.StatusOK || strings.TrimSpace(parts[len(parts)-1]) != "100.64.0.7" {
		t.Fatalf("actual peer missing from proxy chain: %s", response.Body.String())
	}
}

func TestBackendProxyCancelsSlowRequestWhenClientLeaves(t *testing.T) {
	started := make(chan struct{})
	cancelled := make(chan struct{})
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-r.Context().Done()
		close(cancelled)
	}))
	defer backend.Close()
	target, _ := url.Parse(backend.URL)
	proxy := newBackendProxy(target)
	defer proxy.Transport.(*http.Transport).CloseIdleConnections()
	server := httptest.NewServer(proxy)
	defer server.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		response, err := server.Client().Do(request)
		if response != nil {
			_ = response.Body.Close()
		}
		done <- err
	}()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("request did not reach backend")
	}
	cancel()
	select {
	case <-cancelled:
	case <-time.After(3 * time.Second):
		t.Fatal("backend request survived client cancellation")
	}
	if err := <-done; err == nil {
		t.Fatal("cancelled request succeeded")
	}
}

func TestBackendProxyAllowsSlowBusinessResponse(t *testing.T) {
	started := make(chan struct{})
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/slow" {
			close(started)
			select {
			case <-time.After(11 * time.Second):
			case <-r.Context().Done():
				return
			}
		}
		_, _ = io.WriteString(w, "ready")
	}))
	defer backend.Close()
	target, _ := url.Parse(backend.URL)
	proxy := newBackendProxy(target)
	defer proxy.Transport.(*http.Transport).CloseIdleConnections()
	server := httptest.NewServer(proxy)
	defer server.Close()
	client := &http.Client{Timeout: 15 * time.Second}
	type result struct {
		status int
		body   string
		err    error
	}
	read := func(path string) result {
		response, err := client.Get(server.URL + path)
		if err != nil {
			return result{err: err}
		}
		defer response.Body.Close()
		body, err := io.ReadAll(response.Body)
		return result{response.StatusCode, string(body), err}
	}
	done := make(chan result, 1)
	go func() { done <- read("/slow") }()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("slow request did not start")
	}
	fast := make(chan result, 1)
	go func() { fast <- read("/tasks") }()
	select {
	case value := <-fast:
		if value.err != nil || value.status != http.StatusOK || value.body != "ready" {
			t.Fatalf("fast response: %+v", value)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("task read waited for slow business request")
	}
	value := <-done
	if value.err != nil || value.status != http.StatusOK || value.body != "ready" {
		t.Fatalf("slow response: %+v", value)
	}
}

func TestResolveControlProxyBypassKeepsWorkingProxy(t *testing.T) {
	req, err := http.NewRequest(http.MethodGet, "https://controlplane.tailscale.com/key?v=148", nil)
	if err != nil {
		t.Fatal(err)
	}
	proxy, _ := url.Parse("http://127.0.0.1:7890")
	var calls []string
	bypass, ok := resolveControlProxyBypass(context.Background(), req, proxy, "localhost", func(_ context.Context, _ *http.Request, usedProxy *url.URL) bool {
		if usedProxy != nil {
			calls = append(calls, "proxy")
			return true
		}
		calls = append(calls, "direct")
		return true
	})
	if ok || bypass != "" {
		t.Fatalf("expected working proxy to be kept, got ok=%v bypass=%q", ok, bypass)
	}
	if strings.Join(calls, ",") != "proxy" {
		t.Fatalf("expected only proxy probe, got %v", calls)
	}
}

func TestResolveControlProxyBypassFallsBackOnDeadProxy(t *testing.T) {
	req, err := http.NewRequest(http.MethodGet, "https://controlplane.tailscale.com/key?v=148", nil)
	if err != nil {
		t.Fatal(err)
	}
	proxy, _ := url.Parse("http://127.0.0.1:9")
	bypass, ok := resolveControlProxyBypass(context.Background(), req, proxy, "localhost", func(_ context.Context, _ *http.Request, usedProxy *url.URL) bool {
		return usedProxy == nil
	})
	if !ok || bypass != "localhost,tailscale.com" {
		t.Fatalf("unexpected bypass result: ok=%v bypass=%q", ok, bypass)
	}

	customReq, err := http.NewRequest(http.MethodGet, "https://headscale.example/key?v=148", nil)
	if err != nil {
		t.Fatal(err)
	}
	bypass, ok = resolveControlProxyBypass(context.Background(), customReq, proxy, "", func(_ context.Context, _ *http.Request, usedProxy *url.URL) bool {
		return usedProxy == nil
	})
	if !ok || bypass != "headscale.example" {
		t.Fatalf("unexpected custom bypass result: ok=%v bypass=%q", ok, bypass)
	}

	bypass, ok = resolveControlProxyBypass(context.Background(), req, proxy, "localhost", func(context.Context, *http.Request, *url.URL) bool {
		return false
	})
	if ok || bypass != "" {
		t.Fatalf("expected no bypass when both fail, got ok=%v bypass=%q", ok, bypass)
	}
}

func TestProbeControlKeyChecksProxyAndDirect(t *testing.T) {
	control := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/key" && r.URL.Query().Get("v") == "148" {
			w.WriteHeader(http.StatusOK)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer control.Close()
	req, err := http.NewRequest(http.MethodGet, control.URL+"/key?v=148", nil)
	if err != nil {
		t.Fatal(err)
	}
	if !probeControlKey(context.Background(), req, nil) {
		t.Fatal("expected direct probe to succeed")
	}
	deadProxy, _ := url.Parse("http://127.0.0.1:1")
	if probeControlKey(context.Background(), req, deadProxy) {
		t.Fatal("expected unreachable proxy probe to fail")
	}
}

func TestConfigureTailscaleProxyModesAndValidation(t *testing.T) {
	restore := func() func() {
		keys := []string{"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"}
		saved := map[string]struct {
			val string
			ok  bool
		}{}
		for _, k := range keys {
			v, ok := os.LookupEnv(k)
			saved[k] = struct {
				val string
				ok  bool
			}{v, ok}
		}
		return func() {
			for k, s := range saved {
				if s.ok {
					_ = os.Setenv(k, s.val)
				} else {
					_ = os.Unsetenv(k)
				}
			}
		}
	}()
	defer restore()

	clearProxyEnv()
	_ = os.Setenv("HTTPS_PROXY", "http://127.0.0.1:7890")
	mode, target, err := configureTailscaleProxy(context.Background(), "http://127.0.0.1:1", "off", "", "")
	if err != nil || mode != "off" || target != "" || os.Getenv("HTTPS_PROXY") != "" {
		t.Fatalf("off mode failed: mode=%q target=%q err=%v env=%q", mode, target, err, os.Getenv("HTTPS_PROXY"))
	}

	if _, _, err := configureTailscaleProxy(context.Background(), "http://127.0.0.1:1", "custom", "socks5://127.0.0.1:7890", ""); err == nil {
		t.Fatal("expected non-http custom proxy to fail")
	}
	if _, _, err := configureTailscaleProxy(context.Background(), "http://127.0.0.1:1", "custom", "http://user:pass@127.0.0.1:7890", ""); err == nil {
		t.Fatal("expected credentialed custom proxy to fail")
	}

	alwaysProxy := func(_ context.Context, _ *http.Request, used *url.URL) bool { return used != nil }
	directOnly := func(_ context.Context, _ *http.Request, used *url.URL) bool { return used == nil }

	_ = os.Setenv("NO_PROXY", "controlplane.tailscale.com")
	mode, target, err = configureTailscaleProxyWithProbe(context.Background(), "https://controlplane.tailscale.com", "custom", "http://127.0.0.1:17890/", "", alwaysProxy)
	if err != nil || mode != "custom" || target != "127.0.0.1:17890" || os.Getenv("HTTPS_PROXY") != "http://127.0.0.1:17890" || os.Getenv("HTTP_PROXY") != "http://127.0.0.1:17890" || os.Getenv("NO_PROXY") != "localhost,127.0.0.1,::1" {
		t.Fatalf("custom mode unexpected: mode=%q target=%q err=%v https=%q no=%q", mode, target, err, os.Getenv("HTTPS_PROXY"), os.Getenv("NO_PROXY"))
	}

	// 自托管 http:// 控制面同样应走自定义代理。
	clearProxyEnv()
	mode, target, err = configureTailscaleProxyWithProbe(context.Background(), "http://headscale.example", "custom", "http://127.0.0.1:17890", "", alwaysProxy)
	if err != nil || mode != "custom" || target != "127.0.0.1:17890" {
		t.Fatalf("custom http control mode unexpected: mode=%q target=%q err=%v", mode, target, err)
	}

	clearProxyEnv()
	_ = os.Unsetenv("NO_PROXY")
	_ = os.Unsetenv("no_proxy")
	mode, target, err = configureTailscaleProxyWithProbe(context.Background(), "https://controlplane.tailscale.com", "system", "", "http://127.0.0.1:17891", alwaysProxy)
	if err != nil || mode != "system" || target != "127.0.0.1:17891" || os.Getenv("HTTPS_PROXY") != "http://127.0.0.1:17891" || os.Getenv("HTTP_PROXY") != "http://127.0.0.1:17891" {
		t.Fatalf("system proxy fallback unexpected: mode=%q target=%q err=%v", mode, target, err)
	}

	// 小写 no_proxy 应被保留，且命中控制面时如实上报 direct 而不误报 system。
	clearProxyEnv()
	_ = os.Unsetenv("NO_PROXY")
	_ = os.Setenv("no_proxy", "controlplane.tailscale.com")
	mode, target, err = configureTailscaleProxyWithProbe(context.Background(), "https://controlplane.tailscale.com", "system", "", "http://127.0.0.1:17891", alwaysProxy)
	if err != nil || mode != "direct" || target != "" || os.Getenv("HTTPS_PROXY") != "" || !strings.Contains(os.Getenv("no_proxy"), "controlplane.tailscale.com") {
		t.Fatalf("lowercase no_proxy should report direct without setting proxy env: mode=%q target=%q https=%q no_proxy=%q err=%v", mode, target, os.Getenv("HTTPS_PROXY"), os.Getenv("no_proxy"), err)
	}

	// 仅设 HTTP_PROXY 时 HTTPS 控制面不会走它，应继续回退至 systemProxy。
	clearProxyEnv()
	_ = os.Unsetenv("NO_PROXY")
	_ = os.Unsetenv("no_proxy")
	_ = os.Setenv("HTTP_PROXY", "http://127.0.0.1:17892")
	mode, target, err = configureTailscaleProxyWithProbe(context.Background(), "https://controlplane.tailscale.com", "system", "", "http://127.0.0.1:17893", alwaysProxy)
	if err != nil || mode != "system" || target != "127.0.0.1:17893" {
		t.Fatalf("HTTP_PROXY-only should not mask HTTPS systemProxy: mode=%q target=%q err=%v", mode, target, err)
	}

	// 死代理 + 可达控制面应触发 bypass 并如实上报。
	clearProxyEnv()
	_ = os.Unsetenv("NO_PROXY")
	_ = os.Unsetenv("no_proxy")
	mode, target, err = configureTailscaleProxyWithProbe(context.Background(), "https://controlplane.tailscale.com", "custom", "http://127.0.0.1:1", "", directOnly)
	if err != nil || mode != "bypass" || target != "127.0.0.1:1" {
		t.Fatalf("expected bypass on dead custom proxy: mode=%q target=%q err=%v", mode, target, err)
	}

	clearProxyEnv()
	mode, target, err = configureTailscaleProxyWithProbe(context.Background(), "https://controlplane.tailscale.com", "system", "", "", alwaysProxy)
	if err != nil || mode != "direct" || target != "" {
		t.Fatalf("direct fallback unexpected: mode=%q target=%q err=%v", mode, target, err)
	}
}

func TestDerpRegionsFromMapSortsAndFiltersEmpty(t *testing.T) {
	regions := derpRegionsFromMap(&tailcfg.DERPMap{
		Regions: map[tailcfg.DERPRegionID]*tailcfg.DERPRegion{
			20: {RegionID: 20, RegionCode: "hkg", RegionName: "Hong Kong", Nodes: []*tailcfg.DERPNode{{Name: "20b"}}},
			9:  {RegionID: 9, RegionCode: "empty", RegionName: "Empty"},
			7:  {RegionID: 7, RegionCode: "tok", RegionName: "Tokyo", Nodes: []*tailcfg.DERPNode{{Name: "7e"}}},
		},
	})
	if len(regions) != 2 || regions[0].Code != "tok" || regions[1].Code != "hkg" {
		t.Fatalf("unexpected regions: %+v", regions)
	}
}
