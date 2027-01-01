// Package iceudp creates UDP-only host peers for packet measurements.
package iceudp

import (
	"net"

	"github.com/pion/ice/v4"
	"github.com/pion/transport/v5"
	"github.com/pion/transport/v5/stdnet"
	pion "github.com/pion/webrtc/v4"
)

// Network keeps ordinary UDP sockets but reserves receive queue space
// for bursts of SCTP fragments and control packets. The OS may clamp
// the request or reject it. Either way the socket remains usable.
type Network struct{ stdnet.Net }

const receiveBuffer = 1 << 20

func (n *Network) ListenUDP(network string, addr *net.UDPAddr) (transport.UDPConn, error) {
	conn, err := n.Net.ListenUDP(network, addr)
	if err == nil {
		_ = conn.SetReadBuffer(receiveBuffer)
	}
	return conn, err
}

func (n *Network) ListenPacket(network, address string) (net.PacketConn, error) {
	conn, err := n.Net.ListenPacket(network, address)
	if udp, ok := conn.(*net.UDPConn); ok {
		_ = udp.SetReadBuffer(receiveBuffer)
	}
	return conn, err
}

// Use standard sockets with just the already bound address. No interface
// enumeration is needed, even on systems that deny routing socket access.
type boundNetwork struct {
	Network
	ip net.IP
}

func (n *boundNetwork) Interfaces() ([]*transport.Interface, error) {
	iface := transport.NewInterface(net.Interface{Name: "packet-test", Flags: net.FlagUp})
	iface.AddAddress(&net.IPAddr{IP: n.ip})
	return []*transport.Interface{iface}, nil
}

// New uses the bound address when known. Otherwise ICE gathers host addresses.
func New(ip net.IP, config pion.Configuration) (*pion.PeerConnection, error) {
	var settings pion.SettingEngine
	// Trade the SCTP INIT exchange for SDP parameters when both peers
	// support SNAP. Ordinary SCTP remains available for all other peers.
	settings.EnableSctpSnap(true)
	settings.SetNetworkTypes([]pion.NetworkType{pion.NetworkTypeUDP4, pion.NetworkTypeUDP6})
	if ip != nil {
		settings.SetNet(&boundNetwork{ip: ip})
		settings.SetIncludeLoopbackCandidate(ip.IsLoopback())
		settings.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	}
	return pion.NewAPI(pion.WithSettingEngine(settings)).NewPeerConnection(config)
}

// PacketChannel uses one unordered stream with no retransmissions. When
// the signaling exchange reserves stream 0, neither endpoint needs DCEP.
func PacketChannel(pc *pion.PeerConnection, negotiated bool) (*pion.DataChannel, error) {
	ordered, zero := false, uint16(0)
	options := pion.DataChannelInit{Ordered: &ordered, MaxRetransmits: &zero}
	if negotiated {
		id := uint16(0)
		options.Negotiated, options.ID = &negotiated, &id
	}
	return pc.CreateDataChannel("packet-loss", &options)
}
