// WeQ 专用网络入口；转发本机配对与已授权 Web，不接管系统网络。
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/net/http/httpproxy"
	"tailscale.com/client/local"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
)

type derpRegion struct {
	ID   int    `json:"id"`
	Code string `json:"code"`
	Name string `json:"name"`
}

type event struct {
	State         string       `json:"state"`
	AuthURL       string       `json:"authUrl,omitempty"`
	Address       string       `json:"address,omitempty"`
	Error         string       `json:"error,omitempty"`
	Addresses     []string     `json:"addresses,omitempty"`
	Fingerprint   string       `json:"fingerprint,omitempty"`
	Relay         string       `json:"relay,omitempty"`
	ProxyMode     string       `json:"proxyMode,omitempty"`
	ProxyTarget   string       `json:"proxyTarget,omitempty"`
	PreferredDerp int          `json:"preferredDerp,omitempty"`
	DerpRegions   []derpRegion `json:"derpRegions,omitempty"`
}

func main() {
	if err := run(); err != nil {
		msg := "网络节点启动失败，请检查网络和控制面配置。"
		if strings.HasPrefix(err.Error(), "proxy:") {
			msg = strings.TrimPrefix(err.Error(), "proxy:")
		} else if strings.HasPrefix(err.Error(), "lan:") {
			msg = strings.TrimPrefix(err.Error(), "lan:")
		}
		_ = json.NewEncoder(os.Stdout).Encode(event{State: "error", Error: msg})
		os.Exit(1)
	}
}

func run() error {
	backend := flag.String("backend", "", "本机配对 HTTP 服务")
	state := flag.String("state", "", "节点身份存储目录")
	lanState := flag.String("lan-state", "", "可选的稳定局域网证书目录")
	lanPort := flag.Int("lan-port", 7691, "局域网端口；0 用于隔离测试")
	control := flag.String("control", "", "可选的自托管控制面地址")
	mode := flag.String("mode", "tailscale", "lan、tailscale 或 both")
	proxyMode := flag.String("proxy-mode", "system", "system、off 或 custom")
	proxyURL := flag.String("proxy-url", "", "自定义 HTTP/HTTPS 代理地址")
	systemProxy := flag.String("system-proxy", "", "主进程读取的系统 HTTP/HTTPS 代理地址")
	preferDerp := flag.Int("prefer-derp", 0, "优先使用的 DERP 区域 ID；0 表示自动")
	flag.Parse()
	if *preferDerp < 0 || *preferDerp > 65535 {
		return fmt.Errorf("proxy:无效的中继区域 ID。")
	}
	if *lanPort < 0 || *lanPort > 65535 {
		return fmt.Errorf("lan:局域网端口必须在 1 到 65535 之间。")
	}
	target, err := url.Parse(*backend)
	if err != nil || target.Scheme != "http" || target.Hostname() != "127.0.0.1" || target.Port() == "" || target.Path != "" || target.User != nil || target.RawQuery != "" || target.Fragment != "" {
		return fmt.Errorf("backend must be a loopback HTTP origin")
	}
	if *state == "" {
		return fmt.Errorf("state directory required")
	}
	if err := os.MkdirAll(*state, 0700); err != nil {
		return err
	}
	if *lanState == "" {
		*lanState = *state
	}
	if err := os.MkdirAll(*lanState, 0700); err != nil {
		return err
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	// 父进程退出或管道关闭时结束，不遗留独立节点进程。
	go func() { _, _ = io.Copy(io.Discard, os.Stdin); cancel() }()
	proxy := newBackendProxy(target)
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 后端对配对和 Web 分别鉴权；允许 WebSocket、媒体 Range 及正常 Web 方法。
		r.Body = http.MaxBytesReader(w, r.Body, 32<<20)
		proxy.ServeHTTP(w, r)
	})
	lan := event{}
	encoder := json.NewEncoder(os.Stdout)
	// 状态事件可能来自主循环和 UserLogf 两个 goroutine；串行化输出、保留最新登录链接并按内容去重。
	var emitMu sync.Mutex
	lastAuthURL := ""
	previous := event{}
	emit := func(value event) {
		emitMu.Lock()
		defer emitMu.Unlock()
		if value.AuthURL != "" {
			lastAuthURL = value.AuthURL
		} else if value.State == "login" {
			value.AuthURL = lastAuthURL
		}
		if value.State == previous.State && value.AuthURL == previous.AuthURL && value.Address == previous.Address &&
			value.Error == previous.Error && value.Fingerprint == previous.Fingerprint &&
			value.Relay == previous.Relay && value.ProxyMode == previous.ProxyMode &&
			value.ProxyTarget == previous.ProxyTarget && value.PreferredDerp == previous.PreferredDerp &&
			slices.Equal(value.Addresses, previous.Addresses) &&
			slices.Equal(value.DerpRegions, previous.DerpRegions) {
			return
		}
		_ = encoder.Encode(value)
		previous = value
	}
	lanUpdates := make(chan event, 1)
	if *mode == "lan" || *mode == "both" {
		lanDone := make(chan struct{})
		failed := make(chan error, 1)
		go func() {
			defer close(lanDone)
			failed <- runLAN(ctx, *lanState, *lanPort, handler, func(value event) {
				select {
				case <-lanUpdates:
				default:
				}
				lanUpdates <- value
			})
		}()
		// 退出前短暂等待 runLAN 收尾，确保 mDNS TTL=0 goodbye 报文完整发出。
		defer func() {
			cancel()
			waitForLANShutdown(lanDone, 500*time.Millisecond)
		}()
		select {
		case lan = <-lanUpdates:
		case err := <-failed:
			return err
		case <-ctx.Done():
			return nil
		}
		if *mode == "lan" {
			if err := encoder.Encode(lan); err != nil {
				return err
			}
			for {
				select {
				case lan = <-lanUpdates:
					if err := encoder.Encode(lan); err != nil {
						return err
					}
				case err := <-failed:
					return err
				case <-ctx.Done():
					return nil
				}
			}
		}
		lan.State = "starting"
		if err := encoder.Encode(lan); err != nil {
			return err
		}
		go func() {
			select {
			case <-failed:
				cancel()
			case <-ctx.Done():
			}
		}()
	}
	activeProxyMode, activeProxyTarget, err := configureTailscaleProxy(ctx, *control, *proxyMode, *proxyURL, *systemProxy)
	if err != nil {
		return err
	}

	srv := &tsnet.Server{Dir: *state, Hostname: "weq-remote", ControlURL: *control, Logf: func(string, ...any) {}, UserLogf: func(format string, args ...any) {
		// tsnet 的登录链接只出现在用户日志里；丢弃它会让界面永远停在「已停止」且无法登录。
		if loginURL := loginURLFromMessage(fmt.Sprintf(format, args...)); loginURL != "" {
			emit(event{State: "login", AuthURL: loginURL, ProxyMode: activeProxyMode, ProxyTarget: activeProxyTarget})
		}
	}}
	defer srv.Close()
	lc, err := srv.LocalClient()
	if err != nil {
		return err
	}
	var server *http.Server
	var secureServer *http.Server
	defer func() {
		if server != nil {
			_ = server.Close()
		}
		if secureServer != nil {
			_ = secureServer.Close()
		}
	}()
	var derpRegions []derpRegion
	var lastDerpFetch time.Time
	derpApplied := *preferDerp == 0
	var derpDeadline time.Time
	appliedDerpID := 0
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		status, err := lc.Status(ctx)
		next := event{State: "offline"}
		if err != nil {
			// 控制面不可达时必须把原因透传，否则界面只会静默显示「已停止」。
			if ctx.Err() == nil {
				next.Error = fmt.Sprintf("无法获取 Tailscale 状态：%v", err)
			}
		} else {
			if status.AuthURL != "" {
				next = event{State: "login", AuthURL: status.AuthURL}
			} else if status.BackendState == "NeedsLogin" {
				// 尚未拿到登录链接时也上报 login，让界面显示「等待登录」而不是「已停止」。
				next = event{State: "login"}
			}
			if status.BackendState == "Running" && len(status.TailscaleIPs) > 0 {
				if server == nil {
					ln, err := srv.Listen("tcp", ":7691")
					if err != nil {
						return err
					}
					server = &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 60 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 8192}
					go func() {
						if err := server.Serve(ln); err != http.ErrServerClosed {
							cancel()
						}
					}()
					if *mode == "both" || *mode == "tailscale" {
						cert, err := lanCertificate(*lanState)
						if err != nil {
							return err
						}
						secure, err := srv.Listen("tcp", ":7692")
						if err != nil {
							return err
						}
						secureServer = newHTTPSServer(handler, cert)
						go func() {
							// ServeTLS 配置 ALPN 与 HTTP/2；手动 tls.NewListener + Serve 不会完成这一步。
							if err := secureServer.ServeTLS(secure, "", ""); err != http.ErrServerClosed {
								cancel()
							}
						}()
					}
				}
				if derpDeadline.IsZero() {
					derpDeadline = time.Now().Add(30 * time.Second)
				}
				if !derpApplied && time.Now().Before(derpDeadline) {
					if applyPreferredDERP(ctx, lc, *preferDerp) {
						derpApplied = true
						appliedDerpID = *preferDerp
					}
				}
				if lastDerpFetch.IsZero() || time.Since(lastDerpFetch) >= time.Minute {
					lastDerpFetch = time.Now()
					if regions := fetchDERPRegions(ctx, lc); len(regions) > 0 {
						derpRegions = regions
					}
				}
				for _, ip := range status.TailscaleIPs {
					if ip.Is4() {
						next = event{State: "online", Address: fmt.Sprintf("http://%s:7691", ip)}
						break
					}
				}
			}
			if status.Self != nil {
				next.Relay = status.Self.Relay
			}
		}
		next.ProxyMode = activeProxyMode
		next.ProxyTarget = activeProxyTarget
		next.PreferredDerp = appliedDerpID
		next.DerpRegions = derpRegions
		next.Addresses = append([]string(nil), lan.Addresses...)
		next.Fingerprint = lan.Fingerprint
		if *mode == "both" && next.State == "online" {
			address, _ := url.Parse(next.Address)
			next.Addresses = append(next.Addresses, "https://"+address.Hostname()+":7692")
		}
		emit(next)
		select {
		case <-ctx.Done():
			return nil
		case lan = <-lanUpdates:
		case <-ticker.C:
		}
	}
}

func waitForLANShutdown(done <-chan struct{}, timeout time.Duration) {
	if done == nil {
		return
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-done:
	case <-timer.C:
	}
}

// loginURLFromMessage 从 tsnet 的用户日志里取出登录链接（例如「go to: https://…/a/xxx」）。
func loginURLFromMessage(message string) string {
	lowered := strings.ToLower(message)
	if !strings.Contains(lowered, "login") && !strings.Contains(lowered, "authenticate") {
		return ""
	}
	const marker = "https://"
	index := strings.Index(message, marker)
	if index < 0 {
		return ""
	}
	length := strings.IndexAny(message[index:], " \t\r\n\"'")
	if length < 0 {
		length = len(message) - index
	}
	return message[index : index+length]
}

func normalizeHTTPProxy(raw string) (*url.URL, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 512 || strings.ContainsAny(trimmed, " \t\r\n") {
		return nil, fmt.Errorf("proxy:代理地址无效，请填写 http://主机:端口 或 https://主机:端口。")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") ||
		parsed.Hostname() == "" || parsed.User != nil ||
		(parsed.Path != "" && parsed.Path != "/") || parsed.RawQuery != "" || parsed.Fragment != "" {
		return nil, fmt.Errorf("proxy:代理地址无效，请填写 http://主机:端口 或 https://主机:端口。")
	}
	if portText := parsed.Port(); portText != "" {
		port, convErr := strconv.Atoi(portText)
		if convErr != nil || port < 1 || port > 65535 {
			return nil, fmt.Errorf("proxy:代理端口必须在 1 到 65535 之间。")
		}
	}
	parsed.Path = ""
	return parsed, nil
}

func mergeLoopbackNoProxy(existing string) string {
	parts := []string{"localhost", "127.0.0.1", "::1"}
	seen := map[string]bool{"localhost": true, "127.0.0.1": true, "::1": true}
	for _, item := range strings.Split(existing, ",") {
		trimmed := strings.TrimSpace(item)
		if trimmed != "" && !seen[trimmed] {
			seen[trimmed] = true
			parts = append(parts, trimmed)
		}
	}
	return strings.Join(parts, ",")
}

func envNoProxy() string {
	if value := os.Getenv("NO_PROXY"); strings.TrimSpace(value) != "" {
		return value
	}
	return os.Getenv("no_proxy")
}

func resolveEffectiveControlURL(control string) string {
	if control != "" {
		return control
	}
	if envControl := os.Getenv("TS_CONTROL_URL"); envControl != "" {
		return envControl
	}
	return "https://controlplane.tailscale.com"
}

func controlProxyTarget(control string) string {
	probe, err := url.JoinPath(resolveEffectiveControlURL(control), "key")
	if err != nil {
		return ""
	}
	parsed, err := url.Parse(probe)
	if err != nil || parsed.Hostname() == "" {
		return ""
	}
	proxy, err := httpproxy.FromEnvironment().ProxyFunc()(parsed)
	if err != nil || proxy == nil {
		return ""
	}
	return proxy.Host
}

func clearProxyEnv() {
	for _, key := range []string{"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"} {
		_ = os.Unsetenv(key)
	}
}

func setHTTPAndHTTPSProxy(proxyURL string, noProxy string) {
	_ = os.Setenv("HTTPS_PROXY", proxyURL)
	_ = os.Setenv("https_proxy", proxyURL)
	_ = os.Setenv("HTTP_PROXY", proxyURL)
	_ = os.Setenv("http_proxy", proxyURL)
	_ = os.Setenv("NO_PROXY", noProxy)
	_ = os.Setenv("no_proxy", noProxy)
}

func configureTailscaleProxy(ctx context.Context, control, proxyMode, customURL, systemProxy string) (string, string, error) {
	return configureTailscaleProxyWithProbe(ctx, control, proxyMode, customURL, systemProxy, probeControlKey)
}

func configureTailscaleProxyWithProbe(
	ctx context.Context,
	control, proxyMode, customURL, systemProxy string,
	probe func(context.Context, *http.Request, *url.URL) bool,
) (string, string, error) {
	switch proxyMode {
	case "off":
		// 仅清空环境变量；Windows 上 tsnet 仍可能受系统 WinHTTP/WPAD 自动代理影响。
		clearProxyEnv()
		return "off", "", nil
	case "custom":
		parsed, err := normalizeHTTPProxy(customURL)
		if err != nil {
			return "", "", err
		}
		clearProxyEnv()
		// 显式自定义代理不应被宿主遗留的 controlplane/tailscale.com NO_PROXY 跳过。
		setHTTPAndHTTPSProxy(parsed.String(), "localhost,127.0.0.1,::1")
		bypassed, target := setupControlDialWithProbe(ctx, control, probe)
		if bypassed {
			return "bypass", target, nil
		}
		if target == "" {
			return "direct", "", nil
		}
		return "custom", target, nil
	case "", "system":
		if envTarget := controlProxyTarget(control); envTarget != "" {
			bypassed, target := setupControlDialWithProbe(ctx, control, probe)
			if bypassed {
				return "bypass", target, nil
			}
			if target == "" {
				return "direct", "", nil
			}
			return "env", target, nil
		}
		if strings.TrimSpace(systemProxy) != "" {
			parsed, err := normalizeHTTPProxy(systemProxy)
			if err != nil {
				return "direct", "", nil
			}
			noProxy := mergeLoopbackNoProxy(envNoProxy())
			// 先用临时配置核对是否命中控制面，避免 NO_PROXY 排除控制面时仍污染环境变量导致 DERP 误走代理。
			probeURL, parseErr := url.Parse(resolveEffectiveControlURL(control))
			if parseErr != nil {
				return "direct", "", nil
			}
			candidate := &httpproxy.Config{
				HTTPProxy:  parsed.String(),
				HTTPSProxy: parsed.String(),
				NoProxy:    noProxy,
			}
			if matched, matchErr := candidate.ProxyFunc()(probeURL); matchErr != nil || matched == nil {
				return "direct", "", nil
			}
			setHTTPAndHTTPSProxy(parsed.String(), noProxy)
			bypassed, target := setupControlDialWithProbe(ctx, control, probe)
			if bypassed {
				return "bypass", target, nil
			}
			if target == "" {
				clearProxyEnv()
				return "direct", "", nil
			}
			return "system", target, nil
		}
		return "direct", "", nil
	default:
		return "", "", fmt.Errorf("proxy:未知的 Tailscale 代理模式。")
	}
}

// 只有 Tailscale 会访问控制面。代理环境变量生效且代理自身不可达时，才判断是否可绕过代理。
func setupControlDialWithProbe(
	ctx context.Context,
	control string,
	probe func(context.Context, *http.Request, *url.URL) bool,
) (bool, string) {
	reqProbe, err := url.JoinPath(resolveEffectiveControlURL(control), "key")
	if err != nil {
		return false, ""
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqProbe, nil)
	if err != nil || req.URL.Hostname() == "" {
		return false, ""
	}
	req.URL.RawQuery = "v=148"
	config := httpproxy.FromEnvironment()
	proxy, err := config.ProxyFunc()(req.URL)
	if err != nil || proxy == nil {
		return false, ""
	}
	bypass, ok := resolveControlProxyBypass(ctx, req, proxy, config.NoProxy, probe)
	if !ok {
		return false, proxy.Host
	}
	_ = os.Setenv("NO_PROXY", bypass)
	_ = os.Setenv("no_proxy", bypass)
	return true, proxy.Host
}

func truncateRunes(value string, limit int) string {
	runes := []rune(value)
	if len(runes) <= limit {
		return value
	}
	return string(runes[:limit])
}

func derpRegionsFromMap(dm *tailcfg.DERPMap) []derpRegion {
	if dm == nil || len(dm.Regions) == 0 {
		return nil
	}
	regions := make([]derpRegion, 0, len(dm.Regions))
	for _, region := range dm.Regions {
		if region == nil || len(region.Nodes) == 0 || region.RegionID <= 0 {
			continue
		}
		regions = append(regions, derpRegion{
			ID:   int(region.RegionID),
			Code: truncateRunes(region.RegionCode, 32),
			Name: truncateRunes(region.RegionName, 128),
		})
	}
	sort.Slice(regions, func(i, j int) bool { return regions[i].ID < regions[j].ID })
	if len(regions) > 128 {
		regions = regions[:128]
	}
	return regions
}

func fetchDERPRegions(ctx context.Context, lc *local.Client) []derpRegion {
	probeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	dm, err := lc.CurrentDERPMap(probeCtx)
	if err != nil {
		return nil
	}
	return derpRegionsFromMap(dm)
}

// force-prefer-derp 为 Tailscale 调试接口；失败时静默保持自动选路，不阻塞节点运行。
func applyPreferredDERP(ctx context.Context, lc *local.Client, regionID int) bool {
	if regionID <= 0 {
		return true
	}
	probeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	return lc.DebugActionBody(probeCtx, "force-prefer-derp", strings.NewReader(strconv.Itoa(regionID))) == nil
}

func resolveControlProxyBypass(
	ctx context.Context,
	req *http.Request,
	proxy *url.URL,
	noProxy string,
	probe func(context.Context, *http.Request, *url.URL) bool,
) (string, bool) {
	// 可用代理须继续用于控制面与官方 DERP；只有代理不可达且直连可达时才写入绕过列表。
	if probe(ctx, req, proxy) {
		return "", false
	}
	if !probe(ctx, req, nil) {
		return "", false
	}
	bypass := req.URL.Hostname()
	if bypass == "controlplane.tailscale.com" {
		// 官方 DERP 也需要绕过启动终端遗留的不可达代理。
		bypass = "tailscale.com"
	}
	if noProxy != "" {
		bypass = noProxy + "," + bypass
	}
	return bypass, true
}

func probeControlKey(ctx context.Context, req *http.Request, proxy *url.URL) bool {
	transport := &http.Transport{Proxy: nil}
	if proxy != nil {
		transport.Proxy = http.ProxyURL(proxy)
	}
	client := &http.Client{
		Timeout: 5 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
		Transport: transport,
	}
	defer client.CloseIdleConnections()
	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	resp.Body.Close()
	return resp.StatusCode == http.StatusOK
}

func newBackendProxy(target *url.URL) *httputil.ReverseProxy {
	proxy := httputil.NewSingleHostReverseProxy(target)
	// 仅限制建连与空闲连接；业务等待随请求取消，不截断慢查询和订阅。
	proxy.Transport = &http.Transport{
		Proxy:               nil,
		DialContext:         (&net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		MaxIdleConns:        32,
		MaxIdleConnsPerHost: 8,
		IdleConnTimeout:     90 * time.Second,
	}
	proxy.ErrorHandler = func(w http.ResponseWriter, _ *http.Request, _ error) {
		http.Error(w, "backend unavailable", http.StatusBadGateway)
	}
	return proxy
}
