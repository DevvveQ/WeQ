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
	slices.SortFunc(ips, func(a, b [4]byte) int {
		for i := range 4 {
			if a[i] < b[i] {
				return -1
			}
			if a[i] > b[i] {
				return 1
			}
		}
		return 0
	})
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

type mdnsResponder struct {
	cfg     mdnsServiceConfig
	rawConn net.PacketConn
	pconn   *ipv4.PacketConn

	mu     sync.RWMutex
	sendMu sync.Mutex
	ips    [][4]byte
	joined map[int]string
	closed bool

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

	r := &mdnsResponder{
		cfg:     cfg,
		rawConn: rawConn,
		pconn:   pconn,
		ips:     mdnsPrivateIPv4s(addresses),
		joined:  make(map[int]string),
		done:    make(chan struct{}),
	}
	r.refreshMulticastInterfaces()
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
	prev := r.ips
	changed := !slices.Equal(prev, next)
	r.ips = next
	r.mu.Unlock()
	r.refreshMulticastInterfaces()
	if !changed {
		return
	}
	if len(next) == 0 && len(prev) > 0 {
		if pkt, err := r.cfg.buildAnnouncement(prev, 0); err == nil {
			r.sendMulticast(pkt)
		}
		return
	}
	r.announceCurrent()
}

func (r *mdnsResponder) shutdown() {
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return
	}
	r.closed = true
	ips := slices.Clone(r.ips)
	r.mu.Unlock()

	if len(ips) > 0 {
		if pkt, err := r.cfg.buildAnnouncement(ips, 0); err == nil {
			r.sendMulticast(pkt)
		}
	}
	_ = r.rawConn.Close()
}

func (r *mdnsResponder) Close() {
	if r == nil {
		return
	}
	r.shutdown()
	<-r.done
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
	for {
		n, _, src, err := r.pconn.ReadFrom(buf)
		if err != nil {
			if errors.Is(err, net.ErrClosed) || ctx.Err() != nil {
				return
			}
			continue
		}
		udpSrc, ok := src.(*net.UDPAddr)
		if !ok {
			continue
		}
		r.mu.RLock()
		ips := slices.Clone(r.ips)
		closed := r.closed
		r.mu.RUnlock()
		if closed || len(ips) == 0 {
			continue
		}
		unicast, multicast := r.cfg.handleQuery(buf[:n], ips, udpSrc.Port != mdnsPort)
		if len(unicast) > 0 {
			_, _ = r.rawConn.WriteTo(unicast, udpSrc)
		}
		if len(multicast) > 0 {
			r.sendMulticast(multicast)
		}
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
	r.mu.RLock()
	if r.closed {
		r.mu.RUnlock()
		return
	}
	ips := slices.Clone(r.ips)
	r.mu.RUnlock()
	if len(ips) == 0 {
		return
	}
	if pkt, err := r.cfg.buildAnnouncement(ips, mdnsTTL); err == nil {
		r.sendMulticast(pkt)
	}
}

func (r *mdnsResponder) refreshMulticastInterfaces() {
	ifaces, err := multicastIPv4Interfaces()
	if err != nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return
	}
	active := make(map[int]bool, len(ifaces))
	group := &net.UDPAddr{IP: mdnsGroupIPv4}
	for _, entry := range ifaces {
		idx := entry.iface.Index
		active[idx] = true
		prevSig, exists := r.joined[idx]
		if exists && prevSig == entry.signature {
			continue
		}
		if exists {
			_ = r.pconn.LeaveGroup(&entry.iface, group)
		}
		if err := r.pconn.JoinGroup(&entry.iface, group); err == nil {
			r.joined[idx] = entry.signature
		} else {
			delete(r.joined, idx)
		}
	}
	for idx := range r.joined {
		if !active[idx] {
			delete(r.joined, idx)
		}
	}
}

func (r *mdnsResponder) sendMulticast(pkt []byte) {
	r.sendMu.Lock()
	defer r.sendMu.Unlock()
	dst := &net.UDPAddr{IP: mdnsGroupIPv4, Port: mdnsPort}
	ifaces, err := multicastIPv4Interfaces()
	if err != nil || len(ifaces) == 0 {
		_, _ = r.rawConn.WriteTo(pkt, dst)
		return
	}
	for i := range ifaces {
		_ = r.pconn.SetMulticastInterface(&ifaces[i].iface)
		_, _ = r.pconn.WriteTo(pkt, nil, dst)
	}
}

type multicastInterface struct {
	iface     net.Interface
	signature string
}

func multicastIPv4Interfaces() ([]multicastInterface, error) {
	all, err := net.Interfaces()
	if err != nil {
		return nil, err
	}
	var out []multicastInterface
	for _, iface := range all {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagMulticast == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		var privateIPs []string
		for _, addr := range addrs {
			ip, _, err := net.ParseCIDR(addr.String())
			if err != nil {
				continue
			}
			if v4 := ip.To4(); v4 != nil && v4.IsPrivate() {
				privateIPs = append(privateIPs, v4.String())
			}
		}
		if len(privateIPs) > 0 {
			slices.Sort(privateIPs)
			out = append(out, multicastInterface{
				iface:     iface,
				signature: strings.Join(privateIPs, ","),
			})
		}
	}
	return out, nil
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
	return cfg.buildResponse(0, nil, ips, ttl, true, false, true, true, true, true)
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
