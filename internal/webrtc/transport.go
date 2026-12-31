package webrtc

import (
	"net"

	"github.com/pion/ice/v4"
	"github.com/pion/transport/v5"
	"github.com/pion/transport/v5/stdnet"
	pion "github.com/pion/webrtc/v4"
)

// peerConnection is the lifecycle surface Manager needs from Pion. Keeping the
// surface small lets the session owner be tested deterministically without a
// live ICE stack.
type peerConnection interface {
	OnConnectionStateChange(func(pion.PeerConnectionState))
	OnICEConnectionStateChange(func(pion.ICEConnectionState))
	OnDataChannel(func(dataChannel))
	SetRemoteDescription(pion.SessionDescription) error
	CreateAnswer() (pion.SessionDescription, error)
	SetLocalDescription(pion.SessionDescription) error
	LocalDescription() *pion.SessionDescription
	GatheringComplete() <-chan struct{}
	Close() error
}

type dataChannel interface {
	Label() string
	OnOpen(func())
	OnClose(func())
	OnMessage(func(pion.DataChannelMessage))
	OnError(func(error))
	Send([]byte) error
	Close() error
}

type peerConnectionFactory interface {
	New(pion.Configuration) (peerConnection, error)
}

var (
	_ peerConnectionFactory = pionPeerConnectionFactory{}
	_ peerConnection        = (*pionPeerConnection)(nil)
	_ dataChannel           = (*pionDataChannel)(nil)
)

// Use standard sockets with just the already bound address. No interface
// enumeration is needed, even on systems that deny routing socket access.
type boundNetwork struct {
	stdnet.Net
	ip net.IP
}

func (n *boundNetwork) Interfaces() ([]*transport.Interface, error) {
	iface := transport.NewInterface(net.Interface{Name: "embedded-turn", Flags: net.FlagUp})
	iface.AddAddress(&net.IPAddr{IP: n.ip})
	return []*transport.Interface{iface}, nil
}

type pionPeerConnectionFactory struct{ localIP net.IP }

func (f pionPeerConnectionFactory) New(config pion.Configuration) (peerConnection, error) {
	var settings pion.SettingEngine
	if f.localIP != nil {
		settings.SetNet(&boundNetwork{ip: f.localIP})
		settings.SetIncludeLoopbackCandidate(f.localIP.IsLoopback())
		settings.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	}
	api := pion.NewAPI(pion.WithSettingEngine(settings))
	pc, err := api.NewPeerConnection(config)
	if err != nil {
		return nil, err
	}
	return &pionPeerConnection{pc: pc}, nil
}

type pionPeerConnection struct {
	pc *pion.PeerConnection
}

func (p *pionPeerConnection) OnConnectionStateChange(handler func(pion.PeerConnectionState)) {
	p.pc.OnConnectionStateChange(handler)
}

func (p *pionPeerConnection) OnICEConnectionStateChange(handler func(pion.ICEConnectionState)) {
	p.pc.OnICEConnectionStateChange(handler)
}

func (p *pionPeerConnection) OnDataChannel(handler func(dataChannel)) {
	p.pc.OnDataChannel(func(dc *pion.DataChannel) {
		handler(&pionDataChannel{dc: dc})
	})
}

func (p *pionPeerConnection) SetRemoteDescription(description pion.SessionDescription) error {
	return p.pc.SetRemoteDescription(description)
}

func (p *pionPeerConnection) CreateAnswer() (pion.SessionDescription, error) {
	return p.pc.CreateAnswer(nil)
}

func (p *pionPeerConnection) SetLocalDescription(description pion.SessionDescription) error {
	return p.pc.SetLocalDescription(description)
}

func (p *pionPeerConnection) LocalDescription() *pion.SessionDescription {
	return p.pc.LocalDescription()
}

func (p *pionPeerConnection) GatheringComplete() <-chan struct{} {
	return pion.GatheringCompletePromise(p.pc)
}

func (p *pionPeerConnection) Close() error {
	return p.pc.Close()
}

type pionDataChannel struct {
	dc *pion.DataChannel
}

func (d *pionDataChannel) Label() string {
	return d.dc.Label()
}

func (d *pionDataChannel) OnOpen(handler func()) {
	d.dc.OnOpen(handler)
}

func (d *pionDataChannel) OnClose(handler func()) {
	d.dc.OnClose(handler)
}

func (d *pionDataChannel) OnMessage(handler func(pion.DataChannelMessage)) {
	d.dc.OnMessage(handler)
}

func (d *pionDataChannel) OnError(handler func(error)) {
	d.dc.OnError(handler)
}

func (d *pionDataChannel) Send(payload []byte) error {
	return d.dc.Send(payload)
}

func (d *pionDataChannel) Close() error {
	return d.dc.Close()
}
