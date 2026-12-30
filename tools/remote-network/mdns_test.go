package main

import (
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"strings"
	"testing"

	"golang.org/x/net/dns/dnsmessage"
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
		{10, 0, 0, 5},
		{172, 16, 4, 8},
		{192, 168, 1, 20},
	}
	if !slices.Equal(ips, want) {
		t.Fatalf("got %v, want %v", ips, want)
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
