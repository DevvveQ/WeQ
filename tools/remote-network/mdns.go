package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/dns/dnsmessage"
	"golang.org/x/net/ipv4"
)

const (
	mdnsServiceType   = "_weq-remote._tcp.local."
	mdnsMetaQueryName = "_services._dns-sd._udp.local."
	mdnsPort          = 5353
	mdnsTTL           = 120
	mdnsCacheFlushBit = 0x8000
	mdnsUnicastBit    = 0x8000
)

var mdnsGroupIPv4 = net.IPv4(224, 0, 0, 251)

// mdnsDiscoveryID 由电脑局域网证书 SHA-256 指纹派生的单向短标识（16 位小写十六进制）。
// 仅用于局域网 mDNS 线索匹配，不暴露明文证书指纹、主机名或设备凭据。
func mdnsDiscoveryID(fingerprint string) string {
	normalized := strings.ToLower(strings.TrimSpace(fingerprint))
	if len(normalized) != 64 {
		return ""
	}
	for _, r := range normalized {
		if !((r >= '0' && r <= '9') || (r >= 'a' && r <= 'f')) {
			return ""
		}
	}
	sum := sha256.Sum256([]byte("weq-remote-mdns:" + normalized))
	return hex.EncodeToString(sum[:8])
}

// privateIPv4Rank 对私网 IPv4 做回退优先级排序：优先 192.168.0.0/16，其次 172.16.0.0/12，最后 10.0.0.0/8。
// 在多网卡回退场景下避免 Docker/WSL/VMware 等 10.* 或 172.* 虚拟网段排在家庭/办公 Wi-Fi 192.168.* 前面。
func privateIPv4Rank(ip [4]byte) int {
	switch {
	case ip[0] == 192 && ip[1] == 168:
		return 0
	case ip[0] == 172 && ip[1] >= 16 && ip[1] <= 31:
		return 1
	case ip[0] == 10:
		return 2
	default:
		return 3
	}
}

func comparePrivateIPv4(a, b [4]byte) int {
	if ra, rb := privateIPv4Rank(a), privateIPv4Rank(b); ra != rb {
		if ra < rb {
			return -1
		}
		return 1
	}
	for i := range 4 {
		if a[i] < b[i] {
			return -1
		}
		if a[i] > b[i] {
			return 1
		}
	}
	return 0
}

func isAllowedMDNSSource(ip net.IP) bool {
	v4 := ip.To4()
	return v4 != nil && (v4.IsPrivate() || v4.IsLoopback())
}

func isMDNSMulticastInterface(flags net.Flags) bool {
	return flags&net.FlagUp != 0 &&
		flags&net.FlagMulticast != 0 &&
		flags&net.FlagLoopback == 0 &&
		flags&net.FlagPointToPoint == 0
}

func isLikelyVirtualInterface(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	if lower == "" {
		return false
	}
	for _, prefix := range []string{
		"docker", "br-", "veth", "virbr", "vmnet", "vboxnet",
		"vethernet", "wsl", "tailscale", "utun", "tun", "tap",
		"wg", "zt", "cni", "flannel", "podman", "bridge",
		"anpi", "awdl", "llw", "hyper-v",
	} {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	for _, sub := range []string{"vmware", "virtualbox", "hyper-v", "vethernet", "wsl", "docker"} {
		if strings.Contains(lower, sub) {
			return true
		}
	}
	return false
}

// mdnsPrivateIPv4s 从候选局域网 URL 列表中提取去重排序后的私网 IPv4（不含 CGNAT 与环回）。
func mdnsPrivateIPv4s(addresses []string) [][4]byte {
	seen := make(map[[4]byte]bool)
	var ips [][4]byte
	for _, raw := range addresses {
		parsed, err := url.Parse(raw)
		if err != nil || parsed.Scheme != "https" {
			continue
		}
		ip := net.ParseIP(parsed.Hostname()).To4()
		if ip == nil || !ip.IsPrivate() {
			continue
		}
		var key [4]byte
		copy(key[:], ip)
		if seen[key] {
			continue
		}
		seen[key] = true
		ips = append(ips, key)
	}
	slices.SortFunc(ips, comparePrivateIPv4)
	return ips
}

type mdnsServiceConfig struct {
	id           string
	instanceName string
	hostName     string
	port         uint16
}

func newMDNSServiceConfig(fingerprint string, port int) (mdnsServiceConfig, bool) {
	id := mdnsDiscoveryID(fingerprint)
	if id == "" || port <= 0 || port > 65535 {
		return mdnsServiceConfig{}, false
	}
	short := id[:8]
	return mdnsServiceConfig{
		id:           id,
		instanceName: "weq-" + short + "." + mdnsServiceType,
		hostName:     "weq-" + short + ".local.",
		port:         uint16(port),
	}, true
}

type mdnsTransport interface {
	ReadFrom(b []byte) (n int, cm *ipv4.ControlMessage, src net.Addr, err error)
	WriteUnicast(b []byte, dst *net.UDPAddr) error
	WriteMulticast(ifi *net.Interface, b []byte, dst *net.UDPAddr) error
	JoinGroup(ifi *net.Interface, group net.Addr) error
	LeaveGroup(ifi *net.Interface, group net.Addr) error
	Close() error
}

type udpMDNSTransport struct {
	rawConn net.PacketConn
	pconn   *ipv4.PacketConn
	sendMu  sync.Mutex
}

func (t *udpMDNSTransport) ReadFrom(b []byte) (int, *ipv4.ControlMessage, net.Addr, error) {
	return t.pconn.ReadFrom(b)
}

func (t *udpMDNSTransport) WriteUnicast(b []byte, dst *net.UDPAddr) error {
	_, err := t.rawConn.WriteTo(b, dst)
	return err
}

func (t *udpMDNSTransport) WriteMulticast(ifi *net.Interface, b []byte, dst *net.UDPAddr) error {
	t.sendMu.Lock()
	defer t.sendMu.Unlock()
	if ifi == nil {
		_, err := t.rawConn.WriteTo(b, dst)
		return err
	}
	if err := t.pconn.SetMulticastInterface(ifi); err != nil {
		return err
	}
	_, err := t.pconn.WriteTo(b, nil, dst)
	return err
}

func (t *udpMDNSTransport) JoinGroup(ifi *net.Interface, group net.Addr) error {
	return t.pconn.JoinGroup(ifi, group)
}

func (t *udpMDNSTransport) LeaveGroup(ifi *net.Interface, group net.Addr) error {
	return t.pconn.LeaveGroup(ifi, group)
}

func (t *udpMDNSTransport) Close() error {
	return t.rawConn.Close()
}

type mdnsResponder struct {
	cfg        mdnsServiceConfig
	transport  mdnsTransport
	listIfaces func() ([]multicastInterface, error)

	mu           sync.RWMutex
	txMu         sync.Mutex
	shutdownOnce sync.Once
	ips          [][4]byte
	joined       map[int]multicastInterface
	closed       bool

	done chan struct{}
}

func startMDNSResponder(ctx context.Context, fingerprint string, port int, addresses []string) *mdnsResponder {
	cfg, ok := newMDNSServiceConfig(fingerprint, port)
	if !ok {
		return nil
	}
	lc := net.ListenConfig{Control: setMDNSSocketOptions}
	rawConn, err := lc.ListenPacket(ctx, "udp4", "0.0.0.0:5353")
	if err != nil {
		return nil
	}
	pconn := ipv4.NewPacketConn(rawConn)
	_ = pconn.SetMulticastTTL(255)
	_ = pconn.SetMulticastLoopback(true)
	_ = pconn.SetControlMessage(ipv4.FlagInterface, true)

	return newMDNSResponder(ctx, cfg, &udpMDNSTransport{
		rawConn: rawConn,
		pconn:   pconn,
	}, addresses, multicastIPv4Interfaces)
}

func newMDNSResponder(
	ctx context.Context,
	cfg mdnsServiceConfig,
	transport mdnsTransport,
	addresses []string,
	listIfaces func() ([]multicastInterface, error),
) *mdnsResponder {
	if listIfaces == nil {
		listIfaces = multicastIPv4Interfaces
	}
	r := &mdnsResponder{
		cfg:        cfg,
		transport:  transport,
		listIfaces: listIfaces,
		ips:        mdnsPrivateIPv4s(addresses),
		joined:     make(map[int]multicastInterface),
		done:       make(chan struct{}),
	}
	r.refreshMulticastInterfaces(false)
	go r.serve(ctx)
	go r.announceBurst(ctx)
	return r
}

func (r *mdnsResponder) UpdateAddresses(addresses []string) {
	if r == nil {
		return
	}
	next := mdnsPrivateIPv4s(addresses)
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return
	}
	prevIPs := r.ips
	prevEntries := r.snapshotJoinedLocked()
	ipChanged := !slices.Equal(prevIPs, next)
	r.ips = next
	r.mu.Unlock()

	joinedChanged := r.refreshMulticastInterfaces(false)
	if !ipChanged && !joinedChanged {
		return
	}

	r.mu.RLock()
	hasActive := len(r.joined) > 0
	r.mu.RUnlock()

	if !hasActive && len(next) == 0 && (len(prevEntries) > 0 || len(prevIPs) > 0) {
		r.txMu.Lock()
		if !r.isClosed() {
			r.sendPerInterfaceAnnouncementLocked(prevEntries, prevIPs, 0)
		}
		r.txMu.Unlock()
		return
	}
	r.announceCurrent()
}

// Refresh 周期性刷新组播成员关系并重发宣告，修复休眠唤醒或 Wi-Fi 切换后的 IGMP 成员丢失。
func (r *mdnsResponder) Refresh() {
	if r == nil || r.isClosed() {
		return
	}
	r.refreshMulticastInterfaces(true)
	r.announceCurrent()
}

func (r *mdnsResponder) isClosed() bool {
	r.mu.RLock()
	closed := r.closed
	r.mu.RUnlock()
	return closed
}

func (r *mdnsResponder) snapshotJoinedLocked() []multicastInterface {
	if len(r.joined) == 0 {
		return nil
	}
	entries := make([]multicastInterface, 0, len(r.joined))
	for _, entry := range r.joined {
		entries = append(entries, entry)
	}
	slices.SortFunc(entries, func(a, b multicastInterface) int {
		if a.iface.Index < b.iface.Index {
			return -1
		}
		if a.iface.Index > b.iface.Index {
			return 1
		}
		return 0
	})
	return entries
}

func (r *mdnsResponder) shutdown() {
	r.shutdownOnce.Do(func() {
		r.mu.Lock()
		r.closed = true
		entries := r.snapshotJoinedLocked()
		fallbackIPs := slices.Clone(r.ips)
		r.mu.Unlock()

		r.txMu.Lock()
		r.sendPerInterfaceAnnouncementLocked(entries, fallbackIPs, 0)
		_ = r.transport.Close()
		r.txMu.Unlock()
	})
}

func (r *mdnsResponder) Close() {
	if r == nil {
		return
	}
	r.shutdown()
	<-r.done
}

func (r *mdnsResponder) resolveQueryTarget(cm *ipv4.ControlMessage, srcIP net.IP) (matched *multicastInterface, entries []multicastInterface, fallbackIPs [][4]byte, closed bool) {
	r.mu.RLock()
	if r.closed {
		r.mu.RUnlock()
		return nil, nil, nil, true
	}
	if cm != nil && cm.IfIndex > 0 {
		if entry, ok := r.joined[cm.IfIndex]; ok {
			copyEntry := entry
			r.mu.RUnlock()
			return &copyEntry, nil, nil, false
		}
	}
	entries = r.snapshotJoinedLocked()
	fallbackIPs = slices.Clone(r.ips)
	r.mu.RUnlock()

	// 若新上线私网接口收到查询且尚未被定时轮询纳入，立即刷新一次以按该接口精确应答。
	if cm != nil && cm.IfIndex > 0 && srcIP != nil && srcIP.IsPrivate() {
		r.refreshMulticastInterfaces(false)
		r.mu.RLock()
		if r.closed {
			r.mu.RUnlock()
			return nil, nil, nil, true
		}
		if entry, ok := r.joined[cm.IfIndex]; ok {
			copyEntry := entry
			r.mu.RUnlock()
			return &copyEntry, nil, nil, false
		}
		entries = r.snapshotJoinedLocked()
		fallbackIPs = slices.Clone(r.ips)
		r.mu.RUnlock()
	}

	// Windows 等平台不支持 ipv4.FlagInterface（cm == nil），按源 IP 子网匹配入口网卡。
	if cm == nil || cm.IfIndex == 0 {
		if entry, ok := matchInterfaceBySourceIP(entries, srcIP); ok {
			return &entry, nil, nil, false
		}
	}
	return nil, entries, fallbackIPs, false
}

func (r *mdnsResponder) serve(ctx context.Context) {
	defer close(r.done)
	go func() {
		select {
		case <-ctx.Done():
			r.shutdown()
		case <-r.done:
		}
	}()

	buf := make([]byte, 4096)
	dst := &net.UDPAddr{IP: mdnsGroupIPv4, Port: mdnsPort}
	for {
		n, cm, src, err := r.transport.ReadFrom(buf)
		if err != nil {
			if errors.Is(err, net.ErrClosed) || ctx.Err() != nil {
				return
			}
			continue
		}
		udpSrc, ok := src.(*net.UDPAddr)
		if !ok || !isAllowedMDNSSource(udpSrc.IP) {
			continue
		}
		matched, entries, fallbackIPs, closed := r.resolveQueryTarget(cm, udpSrc.IP)
		if closed {
			continue
		}
		legacyUnicast := udpSrc.Port != mdnsPort
		if matched != nil {
			if len(matched.ips) == 0 {
				continue
			}
			unicast, multicast := r.cfg.handleQuery(buf[:n], matched.ips, legacyUnicast)
			if len(unicast) == 0 && len(multicast) == 0 {
				continue
			}
			r.txMu.Lock()
			if !r.isClosed() {
				if len(unicast) > 0 {
					_ = r.transport.WriteUnicast(unicast, udpSrc)
				}
				if len(multicast) > 0 {
					_ = r.transport.WriteMulticast(&matched.iface, multicast, dst)
				}
			}
			r.txMu.Unlock()
			continue
		}

		// 回退路径（例如环回查询或控制消息/子网均未命中）：单播按非虚拟 192.168.* 优先排序；组播仍逐接口隔离发送。
		replyIPs := fallbackPrivateIPv4s(entries, fallbackIPs)
		if len(replyIPs) == 0 {
			continue
		}
		unicast, multicast := r.cfg.handleQuery(buf[:n], replyIPs, legacyUnicast)
		if len(unicast) == 0 && len(multicast) == 0 {
			continue
		}
		r.txMu.Lock()
		if !r.isClosed() {
			if len(unicast) > 0 {
				_ = r.transport.WriteUnicast(unicast, udpSrc)
			}
			if len(multicast) > 0 {
				if len(entries) > 0 {
					for i := range entries {
						if len(entries[i].ips) == 0 {
							continue
						}
						if _, perIface := r.cfg.handleQuery(buf[:n], entries[i].ips, false); len(perIface) > 0 {
							_ = r.transport.WriteMulticast(&entries[i].iface, perIface, dst)
						}
					}
				} else {
					_ = r.transport.WriteMulticast(nil, multicast, dst)
				}
			}
		}
		r.txMu.Unlock()
	}
}

func (r *mdnsResponder) announceBurst(ctx context.Context) {
	r.announceCurrent()
	timer := time.NewTimer(1 * time.Second)
	defer timer.Stop()
	select {
	case <-ctx.Done():
	case <-r.done:
	case <-timer.C:
		r.announceCurrent()
	}
}

func (r *mdnsResponder) announceCurrent() {
	r.txMu.Lock()
	defer r.txMu.Unlock()
	r.mu.RLock()
	if r.closed {
		r.mu.RUnlock()
		return
	}
	entries := r.snapshotJoinedLocked()
	fallbackIPs := slices.Clone(r.ips)
	r.mu.RUnlock()
	r.sendPerInterfaceAnnouncementLocked(entries, fallbackIPs, mdnsTTL)
}

func (r *mdnsResponder) sendPerInterfaceAnnouncementLocked(entries []multicastInterface, fallbackIPs [][4]byte, ttl uint32) {
	dst := &net.UDPAddr{IP: mdnsGroupIPv4, Port: mdnsPort}
	if len(entries) > 0 {
		for i := range entries {
			if len(entries[i].ips) == 0 {
				continue
			}
			if pkt, err := r.cfg.buildAnnouncement(entries[i].ips, ttl); err == nil {
				_ = r.transport.WriteMulticast(&entries[i].iface, pkt, dst)
			}
		}
		return
	}
	if len(fallbackIPs) == 0 {
		return
	}
	if pkt, err := r.cfg.buildAnnouncement(fallbackIPs, ttl); err == nil {
		_ = r.transport.WriteMulticast(nil, pkt, dst)
	}
}

func (r *mdnsResponder) refreshMulticastInterfaces(forceRejoin bool) bool {
	ifaces, err := r.listIfaces()
	if err != nil {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return false
	}
	active := make(map[int]bool, len(ifaces))
	group := &net.UDPAddr{IP: mdnsGroupIPv4}
	changed := false
	for _, entry := range ifaces {
		idx := entry.iface.Index
		active[idx] = true
		prev, exists := r.joined[idx]
		if exists && prev.signature == entry.signature && !forceRejoin {
			r.joined[idx] = entry
			continue
		}
		if exists {
			_ = r.transport.LeaveGroup(&prev.iface, group)
		}
		if err := r.transport.JoinGroup(&entry.iface, group); err == nil {
			if !exists || prev.signature != entry.signature {
				changed = true
			}
			r.joined[idx] = entry
		} else {
			if exists {
				changed = true
			}
			delete(r.joined, idx)
		}
	}
	for idx, prev := range r.joined {
		if !active[idx] {
			_ = r.transport.LeaveGroup(&prev.iface, group)
			delete(r.joined, idx)
			changed = true
		}
	}
	return changed
}

type multicastInterface struct {
	iface     net.Interface
	ips       [][4]byte
	subnets   []*net.IPNet
	signature string
}

func buildMulticastInterface(iface net.Interface, addrs []net.Addr) (multicastInterface, bool) {
	seen := make(map[[4]byte]bool)
	var ips [][4]byte
	var subnets []*net.IPNet
	for _, addr := range addrs {
		ip, ipNet, err := net.ParseCIDR(addr.String())
		if err != nil {
			continue
		}
		v4 := ip.To4()
		if v4 == nil || !v4.IsPrivate() {
			continue
		}
		var key [4]byte
		copy(key[:], v4)
		if !seen[key] {
			seen[key] = true
			ips = append(ips, key)
		}
		if ipNet != nil {
			subnets = append(subnets, ipNet)
		}
	}
	if len(ips) == 0 {
		return multicastInterface{}, false
	}
	slices.SortFunc(ips, comparePrivateIPv4)
	parts := make([]string, len(ips))
	for i, ip := range ips {
		parts[i] = net.IP(ip[:]).String()
	}
	return multicastInterface{
		iface:     iface,
		ips:       ips,
		subnets:   subnets,
		signature: strings.Join(parts, ","),
	}, true
}

func multicastIPv4Interfaces() ([]multicastInterface, error) {
	all, err := net.Interfaces()
	if err != nil {
		return nil, err
	}
	var out []multicastInterface
	for _, iface := range all {
		if !isMDNSMulticastInterface(iface.Flags) {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		if entry, ok := buildMulticastInterface(iface, addrs); ok {
			out = append(out, entry)
		}
	}
	return out, nil
}

func matchInterfaceBySourceIP(entries []multicastInterface, srcIP net.IP) (multicastInterface, bool) {
	v4 := srcIP.To4()
	if v4 == nil || !v4.IsPrivate() {
		return multicastInterface{}, false
	}
	found := false
	var best multicastInterface
	bestOnes := -1
	for _, entry := range entries {
		matchedOnes := -1
		for _, subnet := range entry.subnets {
			if subnet != nil && subnet.Contains(v4) {
				ones, _ := subnet.Mask.Size()
				if ones > matchedOnes {
					matchedOnes = ones
				}
			}
		}
		if matchedOnes < 0 {
			continue
		}
		if !found || compareMatchedInterface(entry, matchedOnes, best, bestOnes) < 0 {
			found = true
			best = entry
			bestOnes = matchedOnes
		}
	}
	return best, found
}

func compareMatchedInterface(a multicastInterface, aOnes int, b multicastInterface, bOnes int) int {
	if aOnes != bOnes {
		if aOnes > bOnes {
			return -1
		}
		return 1
	}
	return compareFallbackInterface(a, b)
}

func compareFallbackInterface(a, b multicastInterface) int {
	av, bv := isLikelyVirtualInterface(a.iface.Name), isLikelyVirtualInterface(b.iface.Name)
	if av != bv {
		if !av {
			return -1
		}
		return 1
	}
	if len(a.ips) > 0 && len(b.ips) > 0 {
		if cmp := comparePrivateIPv4(a.ips[0], b.ips[0]); cmp != 0 {
			return cmp
		}
	}
	if a.iface.Index < b.iface.Index {
		return -1
	}
	if a.iface.Index > b.iface.Index {
		return 1
	}
	return 0
}

func fallbackPrivateIPv4s(entries []multicastInterface, fallback [][4]byte) [][4]byte {
	if len(entries) == 0 {
		return slices.Clone(fallback)
	}
	ordered := slices.Clone(entries)
	slices.SortFunc(ordered, compareFallbackInterface)
	seen := make(map[[4]byte]bool)
	var out [][4]byte
	for _, entry := range ordered {
		for _, ip := range entry.ips {
			if seen[ip] {
				continue
			}
			seen[ip] = true
			out = append(out, ip)
		}
	}
	return out
}

func (cfg mdnsServiceConfig) handleQuery(raw []byte, ips [][4]byte, legacyUnicast bool) (unicast []byte, multicast []byte) {
	if len(ips) == 0 {
		return nil, nil
	}
	var msg dnsmessage.Message
	if err := msg.Unpack(raw); err != nil || msg.Header.Response || len(msg.Questions) == 0 {
		return nil, nil
	}

	var wantMeta, wantPTR, wantSRV, wantTXT, wantA bool
	var wantUnicast, wantMulticast bool
	var matchedQuestions []dnsmessage.Question

	for _, q := range msg.Questions {
		qclass := uint16(q.Class) &^ mdnsUnicastBit
		if qclass != uint16(dnsmessage.ClassINET) && qclass != uint16(dnsmessage.ClassANY) {
			continue
		}
		name := strings.ToLower(q.Name.String())
		matched := false
		switch name {
		case mdnsMetaQueryName:
			if q.Type == dnsmessage.TypePTR || q.Type == dnsmessage.TypeALL {
				wantMeta = true
				matched = true
			}
		case mdnsServiceType:
			if q.Type == dnsmessage.TypePTR || q.Type == dnsmessage.TypeALL {
				wantPTR = true
				matched = true
			}
		case cfg.instanceName:
			switch q.Type {
			case dnsmessage.TypeSRV:
				wantSRV = true
				matched = true
			case dnsmessage.TypeTXT:
				wantTXT = true
				matched = true
			case dnsmessage.TypeALL:
				wantSRV = true
				wantTXT = true
				matched = true
			}
		case cfg.hostName:
			if q.Type == dnsmessage.TypeA || q.Type == dnsmessage.TypeALL {
				wantA = true
				matched = true
			}
		}
		if !matched {
			continue
		}
		matchedQuestions = append(matchedQuestions, q)
		if legacyUnicast || (uint16(q.Class)&mdnsUnicastBit != 0) {
			wantUnicast = true
		} else {
			wantMulticast = true
		}
	}

	if !wantMeta && !wantPTR && !wantSRV && !wantTXT && !wantA {
		return nil, nil
	}

	if wantUnicast {
		var questions []dnsmessage.Question
		id := uint16(0)
		ttl := uint32(mdnsTTL)
		if legacyUnicast {
			id = msg.Header.ID
			questions = matchedQuestions
			// RFC 6762 §6.7: legacy one-shot unicast 响应 TTL 不超过 10 秒。
			ttl = 10
		}
		if pkt, err := cfg.buildResponse(id, questions, ips, ttl, !legacyUnicast, wantMeta, wantPTR, wantSRV, wantTXT, wantA); err == nil {
			unicast = pkt
		}
	}
	if wantMulticast {
		if pkt, err := cfg.buildResponse(0, nil, ips, mdnsTTL, true, wantMeta, wantPTR, wantSRV, wantTXT, wantA); err == nil {
			multicast = pkt
		}
	}
	return unicast, multicast
}

func (cfg mdnsServiceConfig) buildAnnouncement(ips [][4]byte, ttl uint32) ([]byte, error) {
	// RFC 6762 §10.1/§10.2: TTL=0 的 goodbye 报文不得设置 cache-flush 位。
	return cfg.buildResponse(0, nil, ips, ttl, ttl > 0, false, true, true, true, true)
}

func (cfg mdnsServiceConfig) buildResponse(
	id uint16,
	questions []dnsmessage.Question,
	ips [][4]byte,
	ttl uint32,
	cacheFlush bool,
	includeMeta, includePTR, includeSRV, includeTXT, includeA bool,
) ([]byte, error) {
	metaName, err := dnsmessage.NewName(mdnsMetaQueryName)
	if err != nil {
		return nil, err
	}
	serviceName, err := dnsmessage.NewName(mdnsServiceType)
	if err != nil {
		return nil, err
	}
	instanceName, err := dnsmessage.NewName(cfg.instanceName)
	if err != nil {
		return nil, err
	}
	hostName, err := dnsmessage.NewName(cfg.hostName)
	if err != nil {
		return nil, err
	}

	uniqueClass := dnsmessage.ClassINET
	if cacheFlush {
		uniqueClass = dnsmessage.Class(uint16(dnsmessage.ClassINET) | mdnsCacheFlushBit)
	}

	var answers []dnsmessage.Resource
	var additionals []dnsmessage.Resource

	if includeMeta {
		answers = append(answers, dnsmessage.Resource{
			Header: dnsmessage.ResourceHeader{
				Name:  metaName,
				Type:  dnsmessage.TypePTR,
				Class: dnsmessage.ClassINET,
				TTL:   ttl,
			},
			Body: &dnsmessage.PTRResource{PTR: serviceName},
		})
	}
	if includePTR {
		answers = append(answers, dnsmessage.Resource{
			Header: dnsmessage.ResourceHeader{
				Name:  serviceName,
				Type:  dnsmessage.TypePTR,
				Class: dnsmessage.ClassINET,
				TTL:   ttl,
			},
			Body: &dnsmessage.PTRResource{PTR: instanceName},
		})
	}

	srvRecord := dnsmessage.Resource{
		Header: dnsmessage.ResourceHeader{
			Name:  instanceName,
			Type:  dnsmessage.TypeSRV,
			Class: uniqueClass,
			TTL:   ttl,
		},
		Body: &dnsmessage.SRVResource{
			Priority: 0,
			Weight:   0,
			Port:     cfg.port,
			Target:   hostName,
		},
	}
	txtRecord := dnsmessage.Resource{
		Header: dnsmessage.ResourceHeader{
			Name:  instanceName,
			Type:  dnsmessage.TypeTXT,
			Class: uniqueClass,
			TTL:   ttl,
		},
		Body: &dnsmessage.TXTResource{
			TXT: []string{"v=1", "id=" + cfg.id},
		},
	}
	aRecords := make([]dnsmessage.Resource, 0, len(ips))
	for _, ip := range ips {
		aRecords = append(aRecords, dnsmessage.Resource{
			Header: dnsmessage.ResourceHeader{
				Name:  hostName,
				Type:  dnsmessage.TypeA,
				Class: uniqueClass,
				TTL:   ttl,
			},
			Body: &dnsmessage.AResource{A: ip},
		})
	}

	if includeSRV {
		answers = append(answers, srvRecord)
	} else if includePTR {
		additionals = append(additionals, srvRecord)
	}
	if includeTXT {
		answers = append(answers, txtRecord)
	} else if includePTR {
		additionals = append(additionals, txtRecord)
	}
	if includeA {
		answers = append(answers, aRecords...)
	} else if includePTR || includeSRV {
		additionals = append(additionals, aRecords...)
	}

	resp := dnsmessage.Message{
		Header: dnsmessage.Header{
			ID:            id,
			Response:      true,
			Authoritative: true,
		},
		Questions:   questions,
		Answers:     answers,
		Additionals: additionals,
	}
	return resp.Pack()
}
