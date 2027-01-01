package iceudp

import (
	"errors"
	"net"
	"syscall"
	"testing"

	"golang.org/x/sys/unix"
)

func receiveQueue(t *testing.T, conn syscall.Conn) int {
	t.Helper()
	raw, err := conn.SyscallConn()
	if err != nil {
		t.Fatal(err)
	}
	var size int
	var sockErr error
	if err := raw.Control(func(fd uintptr) {
		size, sockErr = unix.GetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_RCVBUF)
	}); err != nil {
		t.Fatal(err)
	}
	if sockErr != nil {
		t.Fatal(sockErr)
	}
	return size
}

func TestReceiveQueue(t *testing.T) {
	// Compare against a real socket on this kernel. Linux can clamp and
	// internally double the SO_RCVBUF request.
	addr := &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)}
	ref, err := net.ListenUDP("udp4", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer ref.Close()
	if err := ref.SetReadBuffer(1 << 20); err != nil {
		t.Skipf("cannot configure receive queue on this host: %v", err)
	}
	want := receiveQueue(t, ref)
	for _, tc := range []struct {
		name string
		ip   net.IP
	}{{"bound", addr.IP}, {"discovery", nil}} {
		t.Run(tc.name, func(t *testing.T) {
			network, err := hostNetwork(tc.ip)
			if err != nil {
				if tc.ip == nil && errors.Is(err, syscall.EPERM) {
					t.Skipf("interface inventory denied by host: %v", err)
				}
				t.Fatal(err)
			}
			interfaces, err := network.Interfaces()
			if err != nil || len(interfaces) == 0 {
				t.Fatalf("missing ICE interface inventory: %v", err)
			}
			udp, err := network.ListenUDP("udp4", addr)
			if err != nil {
				t.Fatal(err)
			}
			defer udp.Close()
			packet, err := network.ListenPacket("udp4", addr.String())
			if err != nil {
				t.Fatal(err)
			}
			defer packet.Close()
			for name, socket := range map[string]any{"ListenUDP": udp, "ListenPacket": packet} {
				if got := receiveQueue(t, socket.(syscall.Conn)); got != want {
					t.Errorf("%s receive buffer = %d, want %d", name, got, want)
				}
			}
		})
	}
}
