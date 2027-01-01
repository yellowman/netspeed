// Package client provides the speed test client implementation.
package client

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/pion/stun/v4"
	"github.com/pion/webrtc/v4"

	"github.com/yellowman/netspeed/cmd/netspeed/internal/relay"
	"github.com/yellowman/netspeed/internal/iceudp"
	"github.com/yellowman/netspeed/internal/measurement"
	"github.com/yellowman/netspeed/internal/protocol"
)

// TURN credentials from server.
type turnCredentials struct {
	TCPFallback string   `json:"tcpFallback"`
	Username    string   `json:"username"`
	Credential  string   `json:"credential"`
	TTLSec      int      `json:"ttlSec"`
	Servers     []string `json:"servers"`
}

// Signaling request/response.
type signalingRequest struct {
	Negotiated  bool   `json:"negotiated,omitempty"`
	SDP         string `json:"sdp"`
	Type        string `json:"type"`
	TestProfile string `json:"testProfile"`
}

type signalingResponse struct {
	Negotiated bool   `json:"negotiated,omitempty"`
	SDP        string `json:"sdp"`
	Type       string `json:"type"`
	TestID     string `json:"testId"`
}

type packetTestReportRequest struct {
	TransportProtocol string   `json:"transportProtocol"`
	TestID            string   `json:"testId"`
	Sent              int      `json:"sent"`
	Received          int      `json:"received"`
	LossPercent       *float64 `json:"lossPercent"`
	RTTMin            float64  `json:"rttMinMs"`
	RTTMedian         float64  `json:"rttMedianMs"`
	RTTP90            float64  `json:"rttP90Ms"`
	JitterMs          float64  `json:"jitterMs"`
}

type packetTestReportResponse struct {
	AckBufferedBytes     uint64 `json:"ackBufferedBytes"`
	OK                   bool   `json:"ok"`
	ProtocolVersion      int    `json:"protocolVersion"`
	FrameSizeBytes       int    `json:"frameSizeBytes"`
	ForwardReceived      int    `json:"forwardReceived"`
	AcknowledgementsSent int    `json:"acknowledgementsSent"`
	DuplicateFrames      int    `json:"duplicateFrames"`
	InvalidFrames        int    `json:"invalidFrames"`
	AckSendFailures      int    `json:"ackSendFailures"`
}

// fetchTURNCredentials gets TURN credentials from the server.
func (c *Client) fetchTURNCredentials(ctx context.Context) (*turnCredentials, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.cfg.ServerURL+"/api/turn/credentials", nil)
	if err != nil {
		return nil, err
	}
	c.setRequestHeaders(req)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("fetch TURN credentials: %w", err)
	}
	defer resp.Body.Close()
	if err := requireMeasurementStatus(resp, http.StatusOK); err != nil {
		return nil, fmt.Errorf("TURN credentials request: %w", err)
	}
	if contentType := strings.ToLower(resp.Header.Get("Content-Type")); !strings.HasPrefix(contentType, "application/json") {
		return nil, fmt.Errorf("TURN credentials returned unexpected content type %q", contentType)
	}

	var credentials turnCredentials
	if err := decodeLimitedJSON(resp.Body, maxMetaBodyBytes, &credentials); err != nil {
		return nil, fmt.Errorf("decode TURN credentials: %w", err)
	}
	return &credentials, nil
}

// exchangeOffer sends an SDP offer and receives the answer.
func (c *Client) exchangeOffer(ctx context.Context, offerSDP string, negotiated bool) (*signalingResponse, error) {
	body, err := json.Marshal(signalingRequest{
		Negotiated:  negotiated,
		SDP:         offerSDP,
		Type:        "offer",
		TestProfile: "loss-exact-v1",
	})
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(
		ctx,
		http.MethodPost,
		c.cfg.ServerURL+"/api/packet-test/offer",
		bytes.NewReader(body),
	)
	if err != nil {
		return nil, err
	}
	c.setRequestHeaders(req)
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("signaling request: %w", err)
	}
	defer resp.Body.Close()
	if err := requireMeasurementStatus(resp, http.StatusOK); err != nil {
		return nil, fmt.Errorf("signaling: %w", err)
	}

	var signaling signalingResponse
	if err := decodeLimitedJSON(resp.Body, maxMetaBodyBytes, &signaling); err != nil {
		return nil, fmt.Errorf("decode signaling response: %w", err)
	}
	return &signaling, nil
}

func (c *Client) reportPacketTest(
	ctx context.Context,
	request packetTestReportRequest,
) (packetTestReportResponse, error) {
	body, err := json.Marshal(request)
	if err != nil {
		return packetTestReportResponse{}, err
	}
	req, err := http.NewRequestWithContext(
		ctx,
		http.MethodPost,
		c.cfg.ServerURL+"/api/packet-test/report",
		bytes.NewReader(body),
	)
	if err != nil {
		return packetTestReportResponse{}, err
	}
	c.setRequestHeaders(req)
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return packetTestReportResponse{}, fmt.Errorf("packet report request: %w", err)
	}
	defer resp.Body.Close()
	if err := requireMeasurementStatus(resp, http.StatusOK); err != nil {
		return packetTestReportResponse{}, fmt.Errorf("packet report: %w", err)
	}
	if contentType := strings.ToLower(resp.Header.Get("Content-Type")); !strings.HasPrefix(contentType, "application/json") {
		return packetTestReportResponse{}, fmt.Errorf("packet report returned unexpected content type %q", contentType)
	}

	var report packetTestReportResponse
	if err := decodeLimitedJSON(resp.Body, maxPacketReportBodyBytes, &report); err != nil {
		return packetTestReportResponse{}, fmt.Errorf("decode packet report: %w", err)
	}
	if !report.OK {
		return packetTestReportResponse{}, fmt.Errorf("server rejected packet report")
	}
	if report.ProtocolVersion < protocol.MeasurementProtocolVersion {
		return packetTestReportResponse{}, fmt.Errorf("packet report protocol %d; need %d",
			report.ProtocolVersion, protocol.MeasurementProtocolVersion)
	}
	if report.FrameSizeBytes != protocol.PacketFrameSize {
		return packetTestReportResponse{}, fmt.Errorf("packet report frame size %d; need %d",
			report.FrameSizeBytes, protocol.PacketFrameSize)
	}
	return report, nil
}

// Pion and libdatachannel account for different layers of buffering.
// Only apply backpressure if advancing replies show a real delay increase
// AND submissions have run ahead of the path's baseline bandwidth-delay
// product. Neither missing replies nor a high, steady RTT imply a queue.
const (
	probeInterval    = 10 * time.Millisecond
	queueHeadroom    = 32 * probeInterval
	feedbackLifetime = time.Second
	probeHighWater   = 48 * protocol.PacketFrameSize
	probeBufferLimit = 64 * protocol.PacketFrameSize
)

type probeFeedback struct {
	through          int
	advanced         time.Time
	baseline, latest time.Duration
}

func (f *probeFeedback) observe(seq int, sent, received time.Time) {
	if seq < f.through || received.Before(sent) {
		return
	}
	f.latest = received.Sub(sent)
	if f.through == 0 || f.latest < f.baseline {
		f.baseline = f.latest
	}
	f.through, f.advanced = seq+1, received
}

func (f *probeFeedback) deadline(sent int) time.Time {
	if f.latest < f.baseline+queueHeadroom ||
		time.Duration(sent-f.through)*probeInterval < f.baseline+queueHeadroom {
		return time.Time{}
	}
	// A silent peer cannot hold the train indefinitely.
	return f.advanced.Add(feedbackLifetime)
}

// BufferedAmount may include data already echoed by the application.
// Recheck on the transport's low-water event, even without any replies.
// Install that handler before sampling the queue so a drain cannot race us.
func waitForSendBuffer(ctx context.Context, progress, failed <-chan struct{}, buffered func() uint64, pacing *ProbePacing, limit time.Duration) string {
	amount := buffered()
	if amount >= probeBufferLimit {
		return "backlog"
	}
	if amount < probeHighWater {
		return ""
	}
	pacing.BufferWaits++
	timer := time.NewTimer(limit)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return "interrupted"
		case <-failed:
			return "interrupted"
		case <-progress:
			if buffered() < probeHighWater {
				return ""
			}
		case <-timer.C:
			if buffered() < probeHighWater {
				return ""
			}
			return "backlog"
		}
	}
}

// A successful Send is only admission to SCTP. An echo proves delivery
// even if a transport acknowledgement is still outstanding. With missing
// echoes, allow a quiet interval after progress, subject to a hard limit.
func waitForReplies(ctx context.Context, progress, failed <-chan struct{}, complete func() bool, quiet, limit time.Duration) string {
	idle, hard := time.NewTimer(quiet), time.NewTimer(limit)
	defer idle.Stop()
	defer hard.Stop()
	for !complete() {
		select {
		case <-ctx.Done():
			return "interrupted"
		case <-failed:
			return "interrupted"
		case <-progress:
			idle.Reset(quiet)
		case <-idle.C:
			return "quiet"
		case <-hard.C:
			return "deadline"
		}
	}
	return "acknowledged"
}

func boundedCount(value, maximum int) int {
	if value < 0 {
		return 0
	}
	if value > maximum {
		return maximum
	}
	return value
}

func calculateLossPercent(sent, received int) float64 {
	if sent <= 0 {
		return 0
	}
	received = boundedCount(received, sent)
	return float64(sent-received) / float64(sent) * 100
}

func validatePacketReport(report packetTestReportResponse, probesSent, acknowledgementsReceived int) error {
	if probesSent <= 0 {
		return fmt.Errorf("packet report has no submitted probes")
	}
	if report.ForwardReceived < 0 || report.ForwardReceived > probesSent {
		return fmt.Errorf("forwardReceived %d is outside 0..%d", report.ForwardReceived, probesSent)
	}
	if report.AcknowledgementsSent < 0 || report.AcknowledgementsSent > report.ForwardReceived {
		return fmt.Errorf("acknowledgementsSent %d is outside 0..%d", report.AcknowledgementsSent, report.ForwardReceived)
	}
	if report.AckSendFailures < 0 || report.AckSendFailures > report.ForwardReceived {
		return fmt.Errorf("ackSendFailures %d is outside 0..%d", report.AckSendFailures, report.ForwardReceived)
	}
	if report.AcknowledgementsSent+report.AckSendFailures != report.ForwardReceived {
		return fmt.Errorf("daemon acknowledgement accounting is inconsistent: sent=%d failures=%d forwardReceived=%d",
			report.AcknowledgementsSent, report.AckSendFailures, report.ForwardReceived)
	}
	if acknowledgementsReceived < 0 || acknowledgementsReceived > report.AcknowledgementsSent {
		return fmt.Errorf("client received %d acknowledgements but daemon sent %d",
			acknowledgementsReceived, report.AcknowledgementsSent)
	}
	if report.DuplicateFrames < 0 || report.InvalidFrames < 0 {
		return fmt.Errorf("daemon returned negative packet counters")
	}
	return nil
}

// Separate reliable relays so a TCP hop can never be scored as UDP.
func turnPaths(creds *turnCredentials) (udp, tcp []string) {
	urls := make([]string, 0, len(creds.Servers)+1)
	urls = append(urls, creds.Servers...)
	for _, raw := range append(urls, creds.TCPFallback) {
		raw = strings.TrimSpace(raw)
		u, err := stun.ParseURI(raw)
		if err != nil || (u.Scheme != stun.SchemeTypeTURN && u.Scheme != stun.SchemeTypeTURNS) {
			continue
		}
		if u.Proto == stun.ProtoTypeUDP && u.Scheme == stun.SchemeTypeTURN {
			udp = append(udp, raw)
		} else {
			tcp = append(tcp, raw)
		}
	}
	return
}

func (c *Client) cancelPacketTest(ctx context.Context, id string) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
	defer cancel()
	body, _ := json.Marshal(map[string]string{"testId": id})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.cfg.ServerURL+"/api/packet-test/cancel", bytes.NewReader(body))
	if err != nil {
		return
	}
	c.setRequestHeaders(req)
	req.Header.Set("Content-Type", "application/json")
	if resp, err := c.httpClient.Do(req); err == nil {
		resp.Body.Close()
	}
}

func selectedPath(pc *webrtc.PeerConnection, relayed bool) bool {
	pair, err := pc.SCTP().Transport().ICETransport().GetSelectedCandidatePair()
	return err == nil && pair != nil && pair.Local != nil && pair.Remote != nil &&
		pair.Local.Protocol == webrtc.ICEProtocolUDP && pair.Remote.Protocol == webrtc.ICEProtocolUDP &&
		(pair.Local.Typ == webrtc.ICECandidateTypeRelay) == relayed && pair.Remote.Typ != webrtc.ICECandidateTypeRelay
}

// runPacketLossTestWebRTC runs the exact-size WebRTC packet loss test.
func (c *Client) runPacketLossTestWebRTC(ctx context.Context) (*PacketLossResult, error) {
	if c.packetLossFrameVersion < protocol.PacketLossFrameVersion {
		return &PacketLossResult{
			Unavailable: true,
			Reason: fmt.Sprintf("server packet-loss frame version %d; need %d",
				c.packetLossFrameVersion, protocol.PacketLossFrameVersion),
		}, nil
	}

	var localIP net.IP
	if server, err := url.Parse(c.cfg.ServerURL); err == nil {
		if strings.EqualFold(server.Hostname(), "localhost") {
			localIP = net.IPv4(127, 0, 0, 1)
		} else if ip := net.ParseIP(server.Hostname()); ip.IsLoopback() {
			localIP = ip
		}
	}
	pc, err := iceudp.New(localIP, webrtc.Configuration{})
	if err == nil {
		var result *PacketLossResult
		result, err = c.packetAttempt(ctx, pc, "direct-udp")
		if result != nil {
			return result, nil
		}
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	reason := fmt.Sprintf("direct UDP: %v", err)
	if c.turnRelayConfigured != nil && !*c.turnRelayConfigured {
		return &PacketLossResult{Unavailable: true, Reason: reason + "; no TURN fallback configured"}, nil
	}
	credentials, err := c.fetchTURNCredentials(ctx)
	if err != nil {
		return nil, fmt.Errorf("%s; TURN unavailable: %w", reason, err)
	}
	udp, tcp := turnPaths(credentials)
	if len(udp)+len(tcp) == 0 {
		return nil, fmt.Errorf("%s; no TURN fallback configured", reason)
	}
	for _, path := range []struct {
		name string
		urls []string
	}{{"turn-udp", udp}, {"turn-tcp", tcp}} {
		if len(path.urls) == 0 {
			continue
		}
		peer, err := relay.NewPeerConnection(webrtc.ICEServer{URLs: path.urls, Username: credentials.Username, Credential: credentials.Credential})
		if err == nil {
			var result *PacketLossResult
			result, err = c.packetAttempt(ctx, peer, path.name)
			if result != nil {
				result.FallbackReason = reason
				return result, nil
			}
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		reason += fmt.Sprintf("; %s: %v", path.name, err)
	}
	return &PacketLossResult{Unavailable: true, Reason: reason}, nil
}

// A nil result means setup failed. Never switch paths after sending a probe.
func (c *Client) packetAttempt(ctx context.Context, peerConnection *webrtc.PeerConnection, path string) (*PacketLossResult, error) {
	defer peerConnection.Close()
	relayed := path != "direct-udp"
	timeout := 3 * time.Second
	if relayed {
		timeout = 6 * time.Second
	}
	negotiated := !relayed && c.packetLossNegotiated
	dataChannel, err := iceudp.PacketChannel(peerConnection, negotiated)
	if err != nil {
		return nil, fmt.Errorf("create packet-loss data channel: %w", err)
	}

	sendTimes := make(map[uint32]time.Time)
	receiveTimes := make(map[uint32]time.Time)
	acknowledgements := make(map[uint32]protocol.PacketFrame)
	var packetMu sync.Mutex
	var feedback probeFeedback
	progress := make(chan struct{}, 1)
	notify := func() {
		select {
		case progress <- struct{}{}:
		default:
		}
	}
	dataChannel.SetBufferedAmountLowThreshold(probeHighWater - 1)
	dataChannel.OnBufferedAmountLow(notify)
	dataChannel.OnMessage(func(message webrtc.DataChannelMessage) {
		receivedAt := time.Now()
		frame, err := protocol.DecodePacketFrame(message.Data)
		if err != nil || !frame.Acknowledgement {
			return
		}
		packetMu.Lock()
		if _, submitted := sendTimes[frame.Sequence]; !submitted {
			packetMu.Unlock()
			return
		}
		if _, duplicate := acknowledgements[frame.Sequence]; duplicate {
			packetMu.Unlock()
			return
		}
		acknowledgements[frame.Sequence] = frame
		receiveTimes[frame.Sequence] = receivedAt
		feedback.observe(int(frame.Sequence), sendTimes[frame.Sequence], receivedAt)
		packetMu.Unlock()
		notify()
	})

	// Register lifecycle callbacks before negotiation. A fast local/relay path
	// can open the data channel immediately after SetRemoteDescription; adding
	// OnOpen afterward risks missing the only notification and timing out a
	// healthy packet test.
	opened := make(chan struct{})
	var openOnce sync.Once
	dataChannel.OnOpen(func() { openOnce.Do(func() { close(opened) }) })
	iceFailed := make(chan struct{})
	var failureOnce sync.Once
	dataChannel.OnClose(func() { failureOnce.Do(func() { close(iceFailed) }) })
	peerConnection.OnICEConnectionStateChange(func(state webrtc.ICEConnectionState) {
		if state == webrtc.ICEConnectionStateFailed || state == webrtc.ICEConnectionStateDisconnected {
			failureOnce.Do(func() { close(iceFailed) })
		}
	})

	offer, err := peerConnection.CreateOffer(nil)
	if err != nil {
		return nil, fmt.Errorf("create offer: %w", err)
	}
	gathered := webrtc.GatheringCompletePromise(peerConnection)
	if err := peerConnection.SetLocalDescription(offer); err != nil {
		return nil, fmt.Errorf("set local description: %w", err)
	}
	select {
	case <-gathered:
	case <-time.After(timeout):
		return nil, errors.New("ICE gathering timeout")
	case <-ctx.Done():
		return nil, ctx.Err()
	}

	local := peerConnection.LocalDescription()
	if local == nil || !strings.Contains(local.SDP, "a=candidate:") || (relayed && !strings.Contains(local.SDP, " typ relay")) {
		return nil, errors.New("no ICE candidate")
	}
	signaling, err := c.exchangeOffer(ctx, local.SDP, negotiated)
	if err != nil {
		return &PacketLossResult{Unavailable: true, Reason: fmt.Sprintf("signaling failed: %v", err)}, nil
	}
	if signaling.TestID == "" {
		return nil, errors.New("missing packet test ID")
	}
	reported := false
	defer func() {
		if !reported {
			c.cancelPacketTest(ctx, signaling.TestID)
		}
	}()
	if signaling.Negotiated != negotiated {
		return &PacketLossResult{Unavailable: true, Reason: "server did not confirm packet channel mode"}, nil
	}
	if err := peerConnection.SetRemoteDescription(webrtc.SessionDescription{
		Type: webrtc.SDPTypeAnswer,
		SDP:  signaling.SDP,
	}); err != nil {
		return nil, fmt.Errorf("set remote description: %w", err)
	}

	select {
	case <-opened:
	case <-iceFailed:
		return nil, errors.New("ICE connection failed")
	case <-time.After(timeout):
		return nil, errors.New("ICE connection timeout")
	case <-ctx.Done():
		return nil, ctx.Err()
	}

	if !selectedPath(peerConnection, relayed) {
		return nil, errors.New("unexpected selected ICE path")
	}
	tcp := path == "turn-tcp"
	packetCount, limit := 1000, 6*time.Second
	result := &PacketLossResult{Path: path, TestID: signaling.TestID, DeliveryTransport: "udp", Unavailable: true}
	if tcp {
		packetCount, limit = 8, 1500*time.Millisecond
		result.DeliveryTransport = "tcp"
		result.Connectivity = "unverified"
	}
	result.Pacing = &ProbePacing{}
	var first, last time.Time
	actualSent := 0
	timer := time.NewTimer(0)
	defer timer.Stop()
sendLoop:
	for actualSent < packetCount {
		if actualSent > 0 {
			// Charge the time spent inside Send against the interval.
			timer.Reset(time.Until(last.Add(probeInterval)))
			select {
			case <-ctx.Done():
				break sendLoop
			case <-iceFailed:
				break sendLoop
			case <-timer.C:
			}
		}
		waited := false
		for actualSent >= int(queueHeadroom/probeInterval) {
			packetMu.Lock()
			until := feedback.deadline(actualSent)
			packetMu.Unlock()
			left := time.Until(until)
			if left <= 0 {
				break
			}
			if !waited {
				result.Pacing.WindowWaits++
				waited = true
			}
			timer.Reset(left)
			select {
			case <-ctx.Done():
				break sendLoop
			case <-iceFailed:
				break sendLoop
			case <-progress:
			case <-timer.C:
			}
		}
		if cause := waitForSendBuffer(ctx, progress, iceFailed, dataChannel.BufferedAmount, result.Pacing, 3*time.Second); cause != "" {
			result.Completion = cause
			break
		}
		sentAt := time.Now()
		sequenceNumber := uint32(actualSent)
		packetMu.Lock()
		sendTimes[sequenceNumber] = sentAt
		packetMu.Unlock()
		if err := dataChannel.Send(protocol.EncodeProbeFrame(sequenceNumber, sentAt.UnixMilli())); err != nil {
			packetMu.Lock()
			delete(sendTimes, sequenceNumber)
			packetMu.Unlock()
			result.SendFailures++
			result.Completion = "send-failed"
			break
		}
		if actualSent == 0 {
			first = sentAt
		} else {
			result.Pacing.MaxSendGapMs = max(result.Pacing.MaxSendGapMs, sentAt.Sub(last).Milliseconds())
		}
		last = sentAt
		result.Pacing.SendDurationMs = last.Sub(first).Milliseconds()
		actualSent++
		if c.cfg.OnProgress != nil {
			c.cfg.OnProgress("packet-loss", actualSent, packetCount, 0)
		}
	}
	dataChannel.SetBufferedAmountLowThreshold(0)
	if actualSent == packetCount {
		result.Completion = waitForReplies(ctx, progress, iceFailed, func() bool {
			packetMu.Lock()
			defer packetMu.Unlock()
			return len(acknowledgements) == actualSent
		}, 3*time.Second, limit)
	} else if result.Completion == "" {
		result.Completion = "interrupted"
	}
	// Context expiry after a submission cannot erase local evidence or
	// trigger another path. Daemon counters and loss remain unavailable.
	result.FrameSizeBytes = protocol.PacketFrameSize
	result.BufferedBytes = dataChannel.BufferedAmount()
	packetMu.Lock()
	ackCount := len(acknowledgements)
	result.Sent, result.Submitted, result.ForwardSent = actualSent, actualSent, actualSent
	result.Received, result.AcknowledgementsReceived = ackCount, ackCount
	if err := ctx.Err(); err != nil {
		packetMu.Unlock()
		result.Completion = "interrupted"
		result.Reason = err.Error()
		return result, nil
	}
	if actualSent != packetCount || result.Completion == "interrupted" {
		packetMu.Unlock()
		result.Reason = "Packet test incomplete: " + result.Completion
		return result, nil
	}
	if ackCount == actualSent {
		result.Completion = "acknowledged"
	} else if result.BufferedBytes > 0 {
		result.Completion = "backlog"
	}
	roundTrips := make([]float64, 0, ackCount)
	for sequence := range acknowledgements {
		sentAt, sentOK := sendTimes[sequence]
		receivedAt, receivedOK := receiveTimes[sequence]
		if sentOK && receivedOK {
			rttMilliseconds := float64(receivedAt.Sub(sentAt).Microseconds()) / 1000
			if rttMilliseconds > 0 && rttMilliseconds < 30_000 {
				roundTrips = append(roundTrips, rttMilliseconds)
			}
		}
	}
	packetMu.Unlock()

	transactionLoss := calculateLossPercent(actualSent, ackCount)
	rttStats := RTTStats{}
	jitter := 0.0
	if len(roundTrips) > 0 {
		rttStats = RTTStats{
			Min:    measurement.Percentile(roundTrips, 0),
			Median: measurement.Percentile(roundTrips, 50),
			P90:    measurement.Percentile(roundTrips, 90),
		}
		jitter = measurement.Jitter(roundTrips)
	}

	if !selectedPath(peerConnection, relayed) {
		result.Reason = "ICE path changed during measurement"
		return result, nil
	}
	var loss *float64
	if !tcp {
		loss = &transactionLoss
	}
	report, err := c.reportPacketTest(ctx, packetTestReportRequest{
		TestID: signaling.TestID, TransportProtocol: path, Sent: actualSent, Received: ackCount,
		LossPercent: loss, RTTMin: rttStats.Min, RTTMedian: rttStats.Median, RTTP90: rttStats.P90, JitterMs: jitter,
	})
	if err != nil {
		result.Reason = fmt.Sprintf("server packet counters unavailable: %v", err)
		return result, nil
	}
	reported = true
	if err := validatePacketReport(report, actualSent, ackCount); err != nil {
		result.Reason = fmt.Sprintf("invalid daemon packet counters: %v", err)
		return result, nil
	}
	result.ForwardReceived, result.AcknowledgementsSent = report.ForwardReceived, report.AcknowledgementsSent
	result.FrameSizeBytes, result.AckBufferedBytes = report.FrameSizeBytes, report.AckBufferedBytes
	result.DuplicateFrames, result.InvalidFrames = report.DuplicateFrames, report.InvalidFrames
	result.AckSendFailures = report.AckSendFailures
	result.RTTStatsMs, result.JitterMs = rttStats, jitter
	if report.AckSendFailures > 0 {
		result.Completion = "ack-send-failed"
	} else if report.AckBufferedBytes > 0 && ackCount < report.AcknowledgementsSent {
		result.Completion = "backlog"
	}
	if tcp {
		if ackCount > 0 {
			result.Connectivity = "verified"
		}
		result.Reason = fmt.Sprintf("TURN/TCP connectivity %s (%d/%d replies). TCP can mask packet loss.", result.Connectivity, ackCount, actualSent)
	} else if result.Completion != "acknowledged" && result.Completion != "quiet" {
		result.Reason = "Packet test incomplete: " + result.Completion
	} else {
		result.Unavailable = false
		result.LossPercent, result.TransactionLossPercent = transactionLoss, transactionLoss
		forward := calculateLossPercent(actualSent, report.ForwardReceived)
		result.ForwardLossPercent = &forward
		if report.AcknowledgementsSent > 0 {
			reverse := calculateLossPercent(report.AcknowledgementsSent, ackCount)
			result.ReverseAcknowledgementLossPercent = &reverse
		}
	}
	return result, nil
}
