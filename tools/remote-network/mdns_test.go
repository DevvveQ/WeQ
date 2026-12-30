package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
	"golang.org/x/net/ipv4"
)

func TestMDNSDiscoveryID(t *testing.T) {
	fp := strings.Repeat("a", 64)
	got := mdnsDiscoveryID(fp)
	sum := sha256.Sum256([]byte("weq-remote-mdns:" + fp))
	want := hex.EncodeToString(sum[:8])
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
	if mdnsDiscoveryID(strings.ToUpper(fp)) != want {
		t.Fatal("expected case-insensitive hex normalization")
	}
	for _, invalid := range []string{"", "abc", strings.Repeat("g", 64), strings.Repeat("a", 63)} {
		if mdnsDiscoveryID(invalid) != "" {
			t.Fatalf("expected invalid fingerprint %q to be rejected", invalid)
		}
	}
}

func TestMDNSPrivateIPv4Filtering(t *testing.T) {
	ips := mdnsPrivateIPv4s([]string{
		"https://192.168.1.20:7691",
		"https://100.64.0.10:7691",
		"https://127.0.0.1:7691",
		"https://10.0.0.5:7691",
		"https://192.168.1.20:7691",
		"http://192.168.1.30:7691",
		"https://8.8.8.8:7691",
		"https://172.16.4.8:7691",
	})
	want := [][4]byte{
		{192, 168, 1, 20},
		{172, 16, 4, 8},
		{10, 0, 0, 5},
	}
	if !slices.Equal(ips, want) {
		t.Fatalf("got %v, want %v", ips, want)
	}
}

func TestMDNSAnnouncementGoodbyeClearsCacheFlush(t *testing.T) {
	cfg, ok := newMDNSServiceConfig(strings.Repeat("d", 64), 7691)
	if !ok {
		t.Fatal("expected valid config")
	}
	ips := [][4]byte{{192, 168, 31, 42}}

	announceRaw, err := cfg.buildAnnouncement(ips, mdnsTTL)
	if err != nil {
		t.Fatal(err)
	}
	var announce dnsmessage.Message
	if err := announce.Unpack(announceRaw); err != nil {
		t.Fatal(err)
	}
	for _, rr := range announce.Answers {
		if rr.Header.TTL != mdnsTTL {
			t.Fatalf("expected TTL %d, got %d", mdnsTTL, rr.Header.TTL)
		}
		hasFlush := uint16(rr.Header.Class)&mdnsCacheFlushBit != 0
		if rr.Header.Type == dnsmessage.TypePTR && hasFlush {
			t.Fatal("PTR must not set cache-flush bit")
		}
		if rr.Header.Type != dnsmessage.TypePTR && !hasFlush {
			t.Fatalf("unique record %v must set cache-flush bit in announcement", rr.Header.Type)
		}
	}

	goodbyeRaw, err := cfg.buildAnnouncement(ips, 0)
	if err != nil {
		t.Fatal(err)
	}
	var goodbye dnsmessage.Message
	if err := goodbye.Unpack(goodbyeRaw); err != nil {
		t.Fatal(err)
	}
	if len(goodbye.Answers) == 0 {
		t.Fatal("expected goodbye answers")
	}
	for _, rr := range append(goodbye.Answers, goodbye.Additionals...) {
		if rr.Header.TTL != 0 {
			t.Fatalf("expected goodbye TTL 0, got %d", rr.Header.TTL)
		}
		if uint16(rr.Header.Class)&mdnsCacheFlushBit != 0 {
			t.Fatalf("goodbye record %v must NOT set cache-flush bit (class=0x%x)", rr.Header.Type, rr.Header.Class)
		}
	}
}

func TestMDNSMulticastInterfaceFlags(t *testing.T) {
	if !isMDNSMulticastInterface(net.FlagUp | net.FlagMulticast | net.FlagBroadcast) {
		t.Fatal("expected normal LAN interface to be eligible")
	}
	for _, flags := range []net.Flags{
		net.FlagMulticast,                                       // down
		net.FlagUp,                                              // no multicast
		net.FlagUp | net.FlagMulticast | net.FlagLoopback,       // loopback
		net.FlagUp | net.FlagMulticast | net.FlagPointToPoint,   // VPN / p2p tunnel
	} {
		if isMDNSMulticastInterface(flags) {
			t.Fatalf("expected flags %v to be rejected", flags)
		}
	}
}

func TestMDNSHandlePTRQueryIncludesSRVTXTAndA(t *testing.T) {
	fp := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	cfg, ok := newMDNSServiceConfig(fp, 7691)
	if !ok {
		t.Fatal("expected valid config")
	}
	ips := [][4]byte{{192, 168, 31, 42}, {10, 0, 0, 9}}
	serviceName := dnsmessage.MustNewName(mdnsServiceType)
	query, err := (&dnsmessage.Message{
		Header: dnsmessage.Header{ID: 0},
		Questions: []dnsmessage.Question{{
			Name:  serviceName,
			Type:  dnsmessage.TypePTR,
			Class: dnsmessage.ClassINET,
		}},
	}).Pack()
	if err != nil {
		t.Fatal(err)
	}

	unicast, multicast := cfg.handleQuery(query, ips, false)
	if len(unicast) != 0 {
		t.Fatalf("expected no unicast reply for standard QM query, got %d bytes", len(unicast))
	}
	if len(multicast) == 0 {
		t.Fatal("expected multicast reply")
	}

	var resp dnsmessage.Message
	if err := resp.Unpack(multicast); err != nil {
		t.Fatal(err)
	}
	if !resp.Header.Response || !resp.Header.Authoritative {
		t.Fatalf("unexpected header: %+v", resp.Header)
	}
	if len(resp.Answers) != 1 || resp.Answers[0].Header.Type != dnsmessage.TypePTR {
		t.Fatalf("expected single PTR answer, got %+v", resp.Answers)
	}
	if resp.Answers[0].Header.Class != dnsmessage.ClassINET {
		t.Fatalf("PTR must not set cache-flush bit, got class 0x%x", resp.Answers[0].Header.Class)
	}
	ptr := resp.Answers[0].Body.(*dnsmessage.PTRResource)
	if ptr.PTR.String() != cfg.instanceName {
		t.Fatalf("got PTR %q, want %q", ptr.PTR.String(), cfg.instanceName)
	}

	var sawSRV, sawTXT bool
	var gotIPs [][4]byte
	for _, add := range resp.Additionals {
		if uint16(add.Header.Class)&mdnsCacheFlushBit == 0 {
			t.Fatalf("unique record %v missing cache-flush bit", add.Header.Type)
		}
		switch body := add.Body.(type) {
		case *dnsmessage.SRVResource:
			sawSRV = true
			if body.Port != 7691 || body.Target.String() != cfg.hostName {
				t.Fatalf("unexpected SRV: %+v", body)
			}
		case *dnsmessage.TXTResource:
			sawTXT = true
			wantTXT := []string{"v=1", "id=" + cfg.id}
			if !slices.Equal(body.TXT, wantTXT) {
				t.Fatalf("got TXT %v, want %v", body.TXT, wantTXT)
			}
		case *dnsmessage.AResource:
			gotIPs = append(gotIPs, body.A)
		}
	}
	if !sawSRV || !sawTXT || !slices.Equal(gotIPs, ips) {
		t.Fatalf("incomplete additionals: srv=%v txt=%v ips=%v", sawSRV, sawTXT, gotIPs)
	}
}

func TestMDNSHandleLegacyUnicastAndQUQuery(t *testing.T) {
	fp := strings.Repeat("b", 64)
	cfg, ok := newMDNSServiceConfig(fp, 8443)
	if !ok {
		t.Fatal("expected valid config")
	}
	ips := [][4]byte{{192, 168, 50, 7}}
	serviceName := dnsmessage.MustNewName(mdnsServiceType)

	// Legacy one-shot query (non-5353 source port) echoes ID/questions with TTL <= 10 and no cache-flush bit.
	legacyQuery, err := (&dnsmessage.Message{
		Header: dnsmessage.Header{ID: 0x1234},
		Questions: []dnsmessage.Question{{
			Name:  serviceName,
			Type:  dnsmessage.TypePTR,
			Class: dnsmessage.ClassINET,
		}},
	}).Pack()
	if err != nil {
		t.Fatal(err)
	}
	unicast, multicast := cfg.handleQuery(legacyQuery, ips, true)
	if len(multicast) != 0 || len(unicast) == 0 {
		t.Fatalf("expected unicast-only reply for legacy query, got unicast=%d multicast=%d", len(unicast), len(multicast))
	}
	var resp dnsmessage.Message
	if err := resp.Unpack(unicast); err != nil {
		t.Fatal(err)
	}
	if resp.Header.ID != 0x1234 || len(resp.Questions) != 1 {
		t.Fatalf("legacy unicast must preserve ID and question: %+v", resp)
	}
	for _, rr := range append(resp.Answers, resp.Additionals...) {
		if rr.Header.TTL != 10 {
			t.Fatalf("expected legacy TTL 10, got %d", rr.Header.TTL)
		}
		if uint16(rr.Header.Class)&mdnsCacheFlushBit != 0 {
			t.Fatalf("legacy unicast must not set cache-flush bit")
		}
	}

	// QU bit query from port 5353 replies unicast with standard mDNS TTL and cache-flush on unique records.
	quQuery, err := (&dnsmessage.Message{
		Questions: []dnsmessage.Question{{
			Name:  dnsmessage.MustNewName(cfg.instanceName),
			Type:  dnsmessage.TypeALL,
			Class: dnsmessage.Class(uint16(dnsmessage.ClassINET) | mdnsUnicastBit),
		}},
	}).Pack()
	if err != nil {
		t.Fatal(err)
	}
	unicast, multicast = cfg.handleQuery(quQuery, ips, false)
	if len(multicast) != 0 || len(unicast) == 0 {
		t.Fatalf("expected unicast reply for QU query")
	}
}

func TestMDNSIgnoresUnrelatedQueriesAndResponses(t *testing.T) {
	cfg, _ := newMDNSServiceConfig(strings.Repeat("c", 64), 7691)
	ips := [][4]byte{{192, 168, 1, 2}}

	unrelated, _ := (&dnsmessage.Message{
		Questions: []dnsmessage.Question{{
			Name:  dnsmessage.MustNewName("_http._tcp.local."),
			Type:  dnsmessage.TypePTR,
			Class: dnsmessage.ClassINET,
		}},
	}).Pack()
	if u, m := cfg.handleQuery(unrelated, ips, false); len(u) != 0 || len(m) != 0 {
		t.Fatal("must ignore unrelated service query")
	}

	responsePkt, _ := cfg.buildAnnouncement(ips, mdnsTTL)
	if u, m := cfg.handleQuery(responsePkt, ips, false); len(u) != 0 || len(m) != 0 {
		t.Fatal("must ignore DNS responses")
	}
}

type mockMDNSIncoming struct {
	data []byte
	cm   *ipv4.ControlMessage
	src  *net.UDPAddr
}

type mockMDNSOutgoing struct {
	unicast bool
	ifIndex int
	ifName  string
	dst     *net.UDPAddr
	data    []byte
}

type mockMDNSTransport struct {
	in     chan mockMDNSIncoming
	closed chan struct{}
	once   sync.Once

	mu           sync.Mutex
	sent         []mockMDNSOutgoing
	joins        []int
	leaves       []int
	writeAfterCl int
	isClosed     bool
	notify       chan struct{}
}

func newMockMDNSTransport() *mockMDNSTransport {
	return &mockMDNSTransport{
		in:     make(chan mockMDNSIncoming, 32),
		closed: make(chan struct{}),
		notify: make(chan struct{}, 64),
	}
}

func (m *mockMDNSTransport) signal() {
	select {
	case m.notify <- struct{}{}:
	default:
	}
}

func (m *mockMDNSTransport) ReadFrom(b []byte) (int, *ipv4.ControlMessage, net.Addr, error) {
	select {
	case pkt := <-m.in:
		n := copy(b, pkt.data)
		return n, pkt.cm, pkt.src, nil
	case <-m.closed:
		return 0, nil, nil, net.ErrClosed
	}
}

func (m *mockMDNSTransport) WriteUnicast(b []byte, dst *net.UDPAddr) error {
	m.mu.Lock()
	if m.isClosed {
		m.writeAfterCl++
		m.mu.Unlock()
		return net.ErrClosed
	}
	m.sent = append(m.sent, mockMDNSOutgoing{
		unicast: true,
		dst:     dst,
		data:    slices.Clone(b),
	})
	m.mu.Unlock()
	m.signal()
	return nil
}

func (m *mockMDNSTransport) WriteMulticast(ifi *net.Interface, b []byte, dst *net.UDPAddr) error {
	m.mu.Lock()
	if m.isClosed {
		m.writeAfterCl++
		m.mu.Unlock()
		return net.ErrClosed
	}
	out := mockMDNSOutgoing{
		dst:  dst,
		data: slices.Clone(b),
	}
	if ifi != nil {
		out.ifIndex = ifi.Index
		out.ifName = ifi.Name
	}
	m.sent = append(m.sent, out)
	m.mu.Unlock()
	m.signal()
	return nil
}

func (m *mockMDNSTransport) JoinGroup(ifi *net.Interface, _ net.Addr) error {
	m.mu.Lock()
	if ifi != nil {
		m.joins = append(m.joins, ifi.Index)
	}
	m.mu.Unlock()
	return nil
}

func (m *mockMDNSTransport) LeaveGroup(ifi *net.Interface, _ net.Addr) error {
	m.mu.Lock()
	if ifi != nil {
		m.leaves = append(m.leaves, ifi.Index)
	}
	m.mu.Unlock()
	return nil
}

func (m *mockMDNSTransport) Close() error {
	m.once.Do(func() {
		m.mu.Lock()
		m.isClosed = true
		m.mu.Unlock()
		close(m.closed)
	})
	return nil
}

func (m *mockMDNSTransport) waitSentCount(t *testing.T, want int) []mockMDNSOutgoing {
	t.Helper()
	deadline := time.After(2 * time.Second)
	for {
		m.mu.Lock()
		if len(m.sent) >= want {
			out := slices.Clone(m.sent)
			m.mu.Unlock()
			return out
		}
		m.mu.Unlock()
		select {
		case <-m.notify:
		case <-deadline:
			m.mu.Lock()
			got := len(m.sent)
			m.mu.Unlock()
			t.Fatalf("timed out waiting for %d sent packets, got %d", want, got)
		}
	}
}

func (m *mockMDNSTransport) drainSent() []mockMDNSOutgoing {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := slices.Clone(m.sent)
	m.sent = nil
	return out
}

func makeTestMulticastInterface(index int, name string, cidrs ...string) multicastInterface {
	var addrs []net.Addr
	for _, cidr := range cidrs {
		ip, ipNet, err := net.ParseCIDR(cidr)
		if err != nil {
			panic(err)
		}
		addrs = append(addrs, &net.IPNet{IP: ip, Mask: ipNet.Mask})
	}
	entry, ok := buildMulticastInterface(net.Interface{
		Index: index,
		Name:  name,
		Flags: net.FlagUp | net.FlagMulticast | net.FlagBroadcast,
	}, addrs)
	if !ok {
		panic("invalid test multicast interface")
	}
	return entry
}

func extractARecords(t *testing.T, raw []byte) (ips [][4]byte, ttls []uint32, anyFlush bool) {
	t.Helper()
	var msg dnsmessage.Message
	if err := msg.Unpack(raw); err != nil {
		t.Fatalf("failed to unpack mDNS packet: %v", err)
	}
	for _, rr := range append(msg.Answers, msg.Additionals...) {
		ttls = append(ttls, rr.Header.TTL)
		if uint16(rr.Header.Class)&mdnsCacheFlushBit != 0 {
			anyFlush = true
		}
		if a, ok := rr.Body.(*dnsmessage.AResource); ok {
			ips = append(ips, a.A)
		}
	}
	return ips, ttls, anyFlush
}

func makePTRQueryPacket(t *testing.T, qu bool) []byte {
	t.Helper()
	qclass := dnsmessage.ClassINET
	if qu {
		qclass = dnsmessage.Class(uint16(dnsmessage.ClassINET) | mdnsUnicastBit)
	}
	pkt, err := (&dnsmessage.Message{
		Questions: []dnsmessage.Question{{
			Name:  dnsmessage.MustNewName(mdnsServiceType),
			Type:  dnsmessage.TypePTR,
			Class: qclass,
		}},
	}).Pack()
	if err != nil {
		t.Fatal(err)
	}
	return pkt
}

func TestMDNSPerInterfaceScopingAndQueries(t *testing.T) {
	cfg, ok := newMDNSServiceConfig(strings.Repeat("e", 64), 7691)
	if !ok {
		t.Fatal("expected valid config")
	}
	en0 := makeTestMulticastInterface(4, "en0", "192.168.1.20/24")
	docker0 := makeTestMulticastInterface(9, "docker0", "172.17.0.1/16")
	vmnet8 := makeTestMulticastInterface(12, "vmnet8", "10.20.30.1/24")

	tr := newMockMDNSTransport()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	r := newMDNSResponder(
		ctx,
		cfg,
		tr,
		[]string{"https://10.20.30.1:7691", "https://172.17.0.1:7691", "https://192.168.1.20:7691"},
		func() ([]multicastInterface, error) {
			return []multicastInterface{docker0, vmnet8, en0}, nil
		},
	)

	// 初始宣告必须逐接口发送，且每个接口的 A 记录只包含该接口自己的私网 IPv4。
	initial := tr.waitSentCount(t, 3)
	byIf := make(map[int][][4]byte)
	for _, pkt := range initial[:3] {
		if pkt.unicast {
			t.Fatal("expected multicast announcement")
		}
		ips, _, _ := extractARecords(t, pkt.data)
		byIf[pkt.ifIndex] = ips
	}
	if !slices.Equal(byIf[4], [][4]byte{{192, 168, 1, 20}}) {
		t.Fatalf("en0 announcement leaked foreign IPs: %v", byIf[4])
	}
	if !slices.Equal(byIf[9], [][4]byte{{172, 17, 0, 1}}) {
		t.Fatalf("docker0 announcement leaked foreign IPs: %v", byIf[9])
	}
	if !slices.Equal(byIf[12], [][4]byte{{10, 20, 30, 1}}) {
		t.Fatalf("vmnet8 announcement leaked foreign IPs: %v", byIf[12])
	}
	tr.drainSent()

	// 1. 通过 cm.IfIndex 收到 en0 上的 QM 查询：组播应答仅发往 en0，且仅含 192.168.1.20。
	qmQuery := makePTRQueryPacket(t, false)
	tr.in <- mockMDNSIncoming{
		data: qmQuery,
		cm:   &ipv4.ControlMessage{IfIndex: 4},
		src:  &net.UDPAddr{IP: net.IPv4(192, 168, 1, 55), Port: mdnsPort},
	}
	replies := tr.waitSentCount(t, 1)
	if replies[0].unicast || replies[0].ifIndex != 4 {
		t.Fatalf("expected multicast reply only on en0 (4), got %+v", replies[0])
	}
	if ips, _, _ := extractARecords(t, replies[0].data); !slices.Equal(ips, [][4]byte{{192, 168, 1, 20}}) {
		t.Fatalf("en0 QM reply leaked IPs: %v", ips)
	}
	tr.drainSent()

	// 2. 通过 cm.IfIndex 收到 docker0 上的 legacy unicast 查询：单播应答仅含 172.17.0.1。
	tr.in <- mockMDNSIncoming{
		data: qmQuery,
		cm:   &ipv4.ControlMessage{IfIndex: 9},
		src:  &net.UDPAddr{IP: net.IPv4(172, 17, 0, 8), Port: 54321},
	}
	replies = tr.waitSentCount(t, 1)
	if !replies[0].unicast || !replies[0].dst.IP.Equal(net.IPv4(172, 17, 0, 8)) {
		t.Fatalf("expected unicast reply to docker0 peer, got %+v", replies[0])
	}
	if ips, _, _ := extractARecords(t, replies[0].data); !slices.Equal(ips, [][4]byte{{172, 17, 0, 1}}) {
		t.Fatalf("docker0 unicast reply leaked IPs: %v", ips)
	}
	tr.drainSent()

	// 3. Windows 场景（cm == nil）：按源 IP 子网匹配到 en0，仅返回 192.168.1.20。
	quQuery := makePTRQueryPacket(t, true)
	tr.in <- mockMDNSIncoming{
		data: quQuery,
		cm:   nil,
		src:  &net.UDPAddr{IP: net.IPv4(192, 168, 1, 99), Port: mdnsPort},
	}
	replies = tr.waitSentCount(t, 1)
	if !replies[0].unicast {
		t.Fatalf("expected unicast reply for QU query")
	}
	if ips, _, _ := extractARecords(t, replies[0].data); !slices.Equal(ips, [][4]byte{{192, 168, 1, 20}}) {
		t.Fatalf("Windows subnet-matched reply leaked IPs: %v", ips)
	}
	tr.drainSent()

	// 4. 回退场景（环回源地址，cm == nil）：单播按非虚拟 192.168.* 优先排序。
	tr.in <- mockMDNSIncoming{
		data: quQuery,
		cm:   nil,
		src:  &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: mdnsPort},
	}
	replies = tr.waitSentCount(t, 1)
	wantFallback := [][4]byte{{192, 168, 1, 20}, {172, 17, 0, 1}, {10, 20, 30, 1}}
	if ips, _, _ := extractARecords(t, replies[0].data); !slices.Equal(ips, wantFallback) {
		t.Fatalf("fallback unicast order got %v, want %v", ips, wantFallback)
	}
	tr.drainSent()

	// 5. 关闭时逐接口发送 TTL=0 且不带 cache-flush 位的 goodbye 报文。
	r.Close()
	goodbyes := tr.drainSent()
	if len(goodbyes) != 3 {
		t.Fatalf("expected 3 per-interface goodbye packets, got %d", len(goodbyes))
	}
	seenGoodbye := make(map[int][][4]byte)
	for _, pkt := range goodbyes {
		ips, ttls, anyFlush := extractARecords(t, pkt.data)
		for _, ttl := range ttls {
			if ttl != 0 {
				t.Fatalf("expected goodbye TTL 0, got %d", ttl)
			}
		}
		if anyFlush {
			t.Fatal("goodbye packet must not set cache-flush bit")
		}
		seenGoodbye[pkt.ifIndex] = ips
	}
	if !slices.Equal(seenGoodbye[4], [][4]byte{{192, 168, 1, 20}}) ||
		!slices.Equal(seenGoodbye[9], [][4]byte{{172, 17, 0, 1}}) ||
		!slices.Equal(seenGoodbye[12], [][4]byte{{10, 20, 30, 1}}) {
		t.Fatalf("unexpected goodbye per-interface IPs: %+v", seenGoodbye)
	}
}

func TestMDNSRejectsNonPrivateSources(t *testing.T) {
	cfg, _ := newMDNSServiceConfig(strings.Repeat("f", 64), 7691)
	en0 := makeTestMulticastInterface(4, "en0", "192.168.1.20/24")
	tr := newMockMDNSTransport()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	r := newMDNSResponder(
		ctx,
		cfg,
		tr,
		[]string{"https://192.168.1.20:7691"},
		func() ([]multicastInterface, error) {
			return []multicastInterface{en0}, nil
		},
	)
	defer r.Close()

	tr.waitSentCount(t, 1)
	tr.drainSent()

	quQuery := makePTRQueryPacket(t, true)
	// 公网、CGNAT、链路本地源地址均应被直接丢弃，不返回任何应答。
	for _, blockedIP := range []net.IP{
		net.IPv4(8, 8, 8, 8),
		net.IPv4(100, 64, 0, 10),
		net.IPv4(169, 254, 1, 5),
	} {
		tr.in <- mockMDNSIncoming{
			data: quQuery,
			cm:   &ipv4.ControlMessage{IfIndex: 4},
			src:  &net.UDPAddr{IP: blockedIP, Port: mdnsPort},
		}
	}
	// 发送一条合法私网查询作为屏障：当它收到应答时，前面的非法查询都已被 serve 消费完毕。
	tr.in <- mockMDNSIncoming{
		data: quQuery,
		cm:   &ipv4.ControlMessage{IfIndex: 4},
		src:  &net.UDPAddr{IP: net.IPv4(192, 168, 1, 77), Port: mdnsPort},
	}

	replies := tr.waitSentCount(t, 1)
	if len(replies) != 1 || !replies[0].dst.IP.Equal(net.IPv4(192, 168, 1, 77)) {
		t.Fatalf("expected only private source to receive reply, got %+v", replies)
	}
}

func TestMDNSRefreshLeavesRemovedInterfacesAndRejoins(t *testing.T) {
	cfg, _ := newMDNSServiceConfig(strings.Repeat("1", 64), 7691)
	en0 := makeTestMulticastInterface(4, "en0", "192.168.1.20/24")
	docker0 := makeTestMulticastInterface(9, "docker0", "172.17.0.1/16")

	var mu sync.Mutex
	current := []multicastInterface{en0, docker0}
	tr := newMockMDNSTransport()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	r := newMDNSResponder(
		ctx,
		cfg,
		tr,
		[]string{"https://192.168.1.20:7691", "https://172.17.0.1:7691"},
		func() ([]multicastInterface, error) {
			mu.Lock()
			defer mu.Unlock()
			return slices.Clone(current), nil
		},
	)
	defer r.Close()

	tr.waitSentCount(t, 2)
	tr.drainSent()

	// 移除 docker0 后更新地址，必须先 LeaveGroup 再从 joined 移除。
	mu.Lock()
	current = []multicastInterface{en0}
	mu.Unlock()
	r.UpdateAddresses([]string{"https://192.168.1.20:7691"})

	tr.mu.Lock()
	leavesAfterRemove := slices.Clone(tr.leaves)
	tr.leaves = nil
	tr.joins = nil
	tr.mu.Unlock()
	if !slices.Contains(leavesAfterRemove, 9) {
		t.Fatalf("expected LeaveGroup for removed docker0 (9), got leaves=%v", leavesAfterRemove)
	}

	// 周期 Refresh（模拟休眠唤醒）：即使 IP 未变也应 LeaveGroup + JoinGroup 并重发宣告。
	tr.drainSent()
	r.Refresh()
	tr.mu.Lock()
	leavesAfterRefresh := slices.Clone(tr.leaves)
	joinsAfterRefresh := slices.Clone(tr.joins)
	tr.mu.Unlock()
	if !slices.Contains(leavesAfterRefresh, 4) || !slices.Contains(joinsAfterRefresh, 4) {
		t.Fatalf("expected Refresh to rejoin en0 (4), leaves=%v joins=%v", leavesAfterRefresh, joinsAfterRefresh)
	}
	if sent := tr.waitSentCount(t, 1); sent[0].ifIndex != 4 {
		t.Fatalf("expected Refresh announcement on en0, got %+v", sent[0])
	}
}

func TestMDNSResponderLifecycleConcurrency(t *testing.T) {
	cfg, _ := newMDNSServiceConfig(strings.Repeat("2", 64), 7691)
	en0 := makeTestMulticastInterface(4, "en0", "192.168.1.20/24")
	tr := newMockMDNSTransport()
	ctx, cancel := context.WithCancel(context.Background())

	r := newMDNSResponder(
		ctx,
		cfg,
		tr,
		[]string{"https://192.168.1.20:7691"},
		func() ([]multicastInterface, error) {
			return []multicastInterface{en0}, nil
		},
	)

	query := makePTRQueryPacket(t, false)
	var wg sync.WaitGroup
	wg.Add(4)
	go func() {
		defer wg.Done()
		for range 10 {
			r.UpdateAddresses([]string{"https://192.168.1.20:7691"})
			r.UpdateAddresses([]string{"https://192.168.1.21:7691"})
		}
	}()
	go func() {
		defer wg.Done()
		for range 5 {
			r.Refresh()
		}
	}()
	go func() {
		defer wg.Done()
		for range 10 {
			select {
			case tr.in <- mockMDNSIncoming{
				data: query,
				cm:   &ipv4.ControlMessage{IfIndex: 4},
				src:  &net.UDPAddr{IP: net.IPv4(192, 168, 1, 50), Port: mdnsPort},
			}:
			default:
			}
		}
	}()
	go func() {
		defer wg.Done()
		time.Sleep(10 * time.Millisecond)
		cancel()
		r.Close()
		r.Close()
	}()
	wg.Wait()
	r.Close()

	tr.mu.Lock()
	writeAfterClose := tr.writeAfterCl
	sent := slices.Clone(tr.sent)
	tr.mu.Unlock()
	if writeAfterClose != 0 {
		t.Fatalf("expected zero writes after close, got %d", writeAfterClose)
	}
	if len(sent) == 0 {
		t.Fatal("expected at least goodbye packet")
	}
	last := sent[len(sent)-1]
	_, ttls, anyFlush := extractARecords(t, last.data)
	for _, ttl := range ttls {
		if ttl != 0 {
			t.Fatalf("expected final packet to be goodbye TTL=0, got TTL=%d", ttl)
		}
	}
	if anyFlush {
		t.Fatal("expected final goodbye packet without cache-flush bit")
	}
}
