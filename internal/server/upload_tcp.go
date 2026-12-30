package server

import (
	"context"
	"crypto/tls"
	"net"
	"net/http"
	"runtime"
)

type uploadConnKey struct{}

// Preserve the socket for optional TCP_INFO snapshots without hijacking HTTP.
func withUploadConn(ctx context.Context, conn net.Conn) context.Context {
	if tlsConn, ok := conn.(*tls.Conn); ok {
		conn = tlsConn.NetConn()
	}
	if tcp, ok := conn.(*net.TCPConn); ok {
		return context.WithValue(ctx, uploadConnKey{}, tcp)
	}
	return ctx
}

func uploadConn(r *http.Request) *net.TCPConn {
	tcp, _ := r.Context().Value(uploadConnKey{}).(*net.TCPConn)
	return tcp
}

func sampleTCP(r *http.Request) *tcpSample {
	conn := uploadConn(r)
	if conn == nil {
		return nil
	}
	raw, err := conn.SyscallConn()
	if err != nil {
		return nil
	}
	var sample *tcpSample
	if err := raw.Control(func(fd uintptr) { sample = socketTCP(fd) }); err != nil {
		return nil
	}
	return sample
}

// TCP counters are socket deltas over the read interval. Do not expose
// connection lifetime totals from reused or multiplexed connections.
type tcpEvidence struct {
	AtGapEnd  *tcpGauges   `json:"atGapEnd,omitempty"`
	OS        string       `json:"os"`
	Protocol  string       `json:"httpProtocol"`
	Available bool         `json:"available"`
	Start     *tcpGauges   `json:"start,omitempty"`
	End       *tcpGauges   `json:"end,omitempty"`
	Delta     *tcpCounters `json:"delta,omitempty"`
}

type tcpGauges struct {
	RTTUs        uint32 `json:"rttUs"`
	RTTVarUs     uint32 `json:"rttVarUs"`
	RTOUs        uint32 `json:"rtoUs"`
	ReceiveSpace uint32 `json:"receiveSpaceBytes"`
	ReceiveQueue *int   `json:"receiveQueueBytes,omitempty"`
}

type tcpCounters struct {
	BytesReceived     *uint64 `json:"bytesReceived,omitempty"`
	DataSegmentsIn    *uint32 `json:"dataSegmentsIn,omitempty"`
	OutOfOrderPackets uint32  `json:"outOfOrderPackets"`
	ServerRetransmits uint32  `json:"serverRetransmits"`
}

type tcpSample struct {
	gauges   tcpGauges
	counters *tcpCounters
}

func (t *receiverTiming) finish(r *http.Request, before *tcpSample) {
	t.TCP.OS = runtime.GOOS
	t.TCP.Protocol = r.Proto
	if before == nil {
		return
	}
	after := sampleTCP(r)
	if after == nil {
		return
	}
	t.TCP.Available = true
	t.TCP.Start = &before.gauges
	t.TCP.End = &after.gauges
	a, b := before.counters, after.counters
	if a == nil || b == nil {
		return
	}
	t.TCP.Delta = &tcpCounters{
		OutOfOrderPackets: b.OutOfOrderPackets - a.OutOfOrderPackets,
		ServerRetransmits: b.ServerRetransmits - a.ServerRetransmits,
	}
	if a.BytesReceived != nil && b.BytesReceived != nil {
		bytes := *b.BytesReceived - *a.BytesReceived
		segments := *b.DataSegmentsIn - *a.DataSegmentsIn
		t.TCP.Delta.BytesReceived = &bytes
		t.TCP.Delta.DataSegmentsIn = &segments
	}
}
