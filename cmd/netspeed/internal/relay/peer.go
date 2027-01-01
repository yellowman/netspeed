// Package relay sets up relay-only WebRTC peers for both Go client modes.
package relay

import (
	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"

	"github.com/yellowman/netspeed/internal/iceudp"
)

// NewPeerConnection uses ordinary sockets and lets the kernel route to the
// TURN server. Relay-only clients have no host candidates to enumerate or
// advertise, so they need neither an interface inventory nor multicast DNS.
func NewPeerConnection(server webrtc.ICEServer) (*webrtc.PeerConnection, error) {
	var settings webrtc.SettingEngine
	settings.SetNet(&iceudp.Network{})
	settings.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	api := webrtc.NewAPI(webrtc.WithSettingEngine(settings))
	return api.NewPeerConnection(webrtc.Configuration{
		ICEServers:         []webrtc.ICEServer{server},
		ICETransportPolicy: webrtc.ICETransportPolicyRelay,
	})
}
