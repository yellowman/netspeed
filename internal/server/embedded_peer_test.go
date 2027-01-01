package server

import (
	"net"
	"testing"

	"github.com/yellowman/netspeed/internal/config"
)

func TestEmbeddedPeerIP(t *testing.T) {
	for _, tc := range []struct {
		listen, public, want string
	}{
		{"127.0.0.1:0", "", "127.0.0.1"},
		{"192.0.2.2:3478", "192.0.2.2", "192.0.2.2"},
		{"[2001:db8::1]:3478", "2001:db8::1", "2001:db8::1"},
		{"0.0.0.0:3478", "192.0.2.3", ""},
		{"10.1.1.2:3478", "192.0.2.3", ""},
	} {
		cfg := config.Default()
		cfg.EmbeddedTurnAddr, cfg.EmbeddedTurnPublicIP = tc.listen, tc.public
		if embeddedPeerIP(cfg) != nil {
			t.Fatal("unbound relay cannot set ICE address")
		}
		cfg.EmbeddedTurnPort = "3478"
		if got := embeddedPeerIP(cfg); !got.Equal(net.ParseIP(tc.want)) {
			t.Errorf("listen %s public %s got %v, want %s", tc.listen, tc.public, got, tc.want)
		}
		cfg.EmbeddedTurn = false
		if embeddedPeerIP(cfg) != nil {
			t.Fatal("external ICE must use normal candidate discovery")
		}
	}
}

func TestDirectPeerAddress(t *testing.T) {
	cfg := config.Default()
	cfg.EmbeddedTurnPort = "3478"
	cfg.TurnServers = []string{"stun:127.0.0.1:3478", "turn:127.0.0.1:3478"}
	for _, listen := range []string{":8080", "0.0.0.0:8080", "[::]:8080", "example.test:8080"} {
		cfg.ListenAddr = listen
		if got := packetPeerIP(cfg); got != nil {
			t.Errorf("wildcard or hostname %s pinned to %v", listen, got)
		}
	}
	cfg.ListenAddr = "192.0.2.2:8080"
	if got := packetPeerIP(cfg); !got.Equal(net.ParseIP("192.0.2.2")) {
		t.Errorf("wrong direct peer %v", got)
	}
	cfg.EmbeddedTurn = false
	cfg.TurnServers = nil
	if got := packetPeerIP(cfg); !got.Equal(net.ParseIP("192.0.2.2")) {
		t.Errorf("direct-only peer %v", got)
	}
}
