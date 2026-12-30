package turn

import (
	"errors"
	"net"
	"testing"
	"time"
)

func TestTCPListenerLimitsAndShutdown(t *testing.T) {
	ln, err := newTCPListener("127.0.0.1:0", newByteTokenBucket(1), 2, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	deadline := time.Now().Add(5 * time.Second)
	if err = ln.Listener.(*net.TCPListener).SetDeadline(deadline); err != nil {
		t.Fatal(err)
	}
	dial := func() net.Conn {
		t.Helper()
		c, err := net.DialTimeout("tcp", ln.Addr().String(), time.Second)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = c.Close() })
		if err = c.SetDeadline(deadline); err != nil {
			t.Fatal(err)
		}
		return c
	}
	assertClosed := func(c net.Conn) {
		t.Helper()
		var b [1]byte
		_, err := c.Read(b[:])
		var ne net.Error
		if err == nil || (errors.As(err, &ne) && ne.Timeout()) {
			t.Fatalf("expected closed connection, read: %v", err)
		}
	}
	dial()
	first, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	extra := dial()
	next := make(chan net.Conn, 1)
	go func() {
		c, _ := ln.Accept()
		next <- c
	}()
	assertClosed(extra)
	if err := first.Close(); err != nil {
		t.Fatal(err)
	}
	replacement := dial()
	if c := <-next; c == nil || ln.slots.Active() != 1 {
		t.Fatal("replacement connection did not acquire the released slot")
	}
	if err := ln.Close(); err != nil {
		t.Fatal(err)
	}
	assertClosed(replacement)
	if ln.slots.Active() != 0 {
		t.Fatal("TCP slot left after shutdown")
	}
}

func TestTurnStreamSharesByteBudget(t *testing.T) {
	for _, direction := range []string{"read", "write"} {
		t.Run(direction, func(t *testing.T) {
			now := time.Unix(100, 0)
			budget := newByteTokenBucketWithClock(1, func() time.Time { return now })
			ln, err := newTCPListener("127.0.0.1:0", budget, 1, 1)
			if err != nil {
				t.Fatal(err)
			}
			defer ln.Close()
			client, err := net.DialTimeout("tcp", ln.Addr().String(), time.Second)
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			c, err := ln.Accept()
			if err != nil {
				t.Fatal(err)
			}
			if !budget.allow(125000) {
				t.Fatal("failed to consume budget")
			}
			if direction == "read" {
				if _, err = client.Write([]byte{1}); err != nil {
					t.Fatal(err)
				}
				_, err = c.Read(make([]byte, 1))
			} else {
				_, err = c.Write([]byte{1})
			}
			if !errors.Is(err, errRelayRateLimited) || ln.slots.Active() != 0 {
				t.Fatalf("stream did not close at shared limit: %v", err)
			}
		})
	}
}

func TestTurnTCPBindFailureReleasesUDP(t *testing.T) {
	busy, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer busy.Close()
	addr := busy.Addr().String()
	server, err := New(Config{ListenAddr: addr, MaxMbps: 1, EnableTCP: true, MaxTCPConnections: 1, MaxTCPPerClient: 1})
	if err == nil {
		_ = server.Close()
		t.Fatal("unexpected success with TCP port in use")
	}
	udpOnly, err := net.ListenPacket("udp", addr)
	if err != nil {
		t.Fatalf("UDP socket was not released: %v", err)
	}
	_ = udpOnly.Close()
}
