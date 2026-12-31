package main

import (
	"testing"

	"github.com/yellowman/netspeed/internal/config"
)

func TestEmbeddedTURNFollowsHTTPBind(t *testing.T) {
	for _, tc := range []struct {
		listen, addr, advertised string
	}{
		{"192.0.2.2:8080", "192.0.2.2:3478", "192.0.2.2"},
		{"10.1.2.3:80", "10.1.2.3:3478", "10.1.2.3"},
		{"[2001:db8::2]:443", "[2001:db8::2]:3478", "2001:db8::2"},
		{"[::1]:80", "[::1]:3478", "::1"},
		{":8080", "127.0.0.1:3478", ""},
		{"0.0.0.0:8080", "127.0.0.1:3478", ""},
		{"[::]:8080", "127.0.0.1:3478", ""},
		{"host.example:80", "127.0.0.1:3478", ""},
		{"224.0.0.1:80", "127.0.0.1:3478", ""},
	} {
		t.Run(tc.listen, func(t *testing.T) {
			cfg := config.Default()
			cfg.ListenAddr = tc.listen
			useHTTPAddressForTURN(cfg)
			if cfg.EmbeddedTurnAddr != tc.addr || cfg.EmbeddedTurnPublicIP != tc.advertised {
				t.Fatalf("TURN bind %q, advertised %q", cfg.EmbeddedTurnAddr, cfg.EmbeddedTurnPublicIP)
			}
			if err := cfg.Validate(); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestDisabledTURNDoesNotFollowHTTPBind(t *testing.T) {
	cfg := config.Default()
	cfg.ListenAddr = "192.0.2.2:8080"
	cfg.EmbeddedTurn, cfg.EmbeddedTurnTCP = false, false
	useHTTPAddressForTURN(cfg)
	if cfg.EmbeddedTurnAddr != "127.0.0.1:3478" || cfg.EmbeddedTurnPublicIP != "" {
		t.Fatal("disabled relay inferred a public bind")
	}
}
