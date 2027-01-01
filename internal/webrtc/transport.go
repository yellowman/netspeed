package webrtc

import (
	"net"

	pion "github.com/pion/webrtc/v4"
	"github.com/yellowman/netspeed/internal/iceudp"
)

// peerConnection is the lifecycle surface Manager needs from Pion. Keeping the
// surface small lets the session owner be tested deterministically without a
// live ICE stack.
type peerConnection interface {
	OnConnectionStateChange(func(pion.PeerConnectionState))
	OnICEConnectionStateChange(func(pion.ICEConnectionState))
	OnDataChannel(func(dataChannel))
	CreatePacketChannel() (dataChannel, error)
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
	BufferedAmount() uint64
	Send([]byte) error
	Close() error
}

type peerConnectionFactory interface {
	New(pion.Configuration, bool) (peerConnection, error)
}

var (
	_ peerConnectionFactory = pionPeerConnectionFactory{}
	_ peerConnection        = (*pionPeerConnection)(nil)
	_ dataChannel           = (*pionDataChannel)(nil)
)

type pionPeerConnectionFactory struct{ localIP net.IP }

func (f pionPeerConnectionFactory) New(config pion.Configuration, negotiated bool) (peerConnection, error) {
	pc, err := iceudp.NewAnswerer(f.localIP, config, negotiated)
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

func (p *pionPeerConnection) CreatePacketChannel() (dataChannel, error) {
	dc, err := iceudp.PacketChannel(p.pc, true)
	if err != nil {
		return nil, err
	}
	return &pionDataChannel{dc: dc}, nil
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

func (d *pionDataChannel) BufferedAmount() uint64 { return d.dc.BufferedAmount() }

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
