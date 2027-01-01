// Package iceudp creates UDP-only host peers for packet measurements.
package iceudp

import (
	"net"

	"github.com/pion/ice/v4"
	"github.com/pion/transport/v5"
	"github.com/pion/transport/v5/stdnet"
	pion "github.com/pion/webrtc/v4"
)

// Use standard sockets with just the already bound address. No interface
// enumeration is needed, even on systems that deny routing socket access.
type boundNetwork struct {
	stdnet.Net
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
	settings.SetNetworkTypes([]pion.NetworkType{pion.NetworkTypeUDP4, pion.NetworkTypeUDP6})
	if ip != nil {
		settings.SetNet(&boundNetwork{ip: ip})
		settings.SetIncludeLoopbackCandidate(ip.IsLoopback())
		settings.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	}
	return pion.NewAPI(pion.WithSettingEngine(settings)).NewPeerConnection(config)
}
