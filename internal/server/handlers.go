package server

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/yellowman/netspeed/internal/measurementclock"
	"github.com/yellowman/netspeed/internal/measurementhttp"
	"github.com/yellowman/netspeed/internal/protocol"
	"github.com/yellowman/netspeed/internal/webrtc"
	"github.com/yellowman/netspeed/internal/websocketping"
)

// calculateSpeedMbps calculates speed in megabits per second from bytes and duration.
// Returns 0 if duration is zero to avoid division by zero.
func calculateSpeedMbps(bytes int64, duration time.Duration) float64 {
	if duration == 0 {
		return 0
	}
	// Convert bytes to bits, then to megabits
	bits := float64(bytes) * 8
	megabits := bits / 1_000_000
	// Convert duration to seconds
	seconds := duration.Seconds()
	return megabits / seconds
}

// formatSpeed returns a human-readable speed string.
func formatSpeed(mbps float64) string {
	if mbps >= 1000 {
		return fmt.Sprintf("%.2f Gbps", mbps/1000)
	}
	return fmt.Sprintf("%.2f Mbps", mbps)
}

// handleMeta handles GET /meta - returns client metadata.
func (s *Server) handleMeta(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	clientMeta := s.metaProvider.MetaFor(r)
	clientMeta.MaxTransferBytes = s.cfg.MaxBytes
	clientMeta.MaxConcurrentTransfersPerClient = s.cfg.MaxConcurrentTransfersPerClient
	clientMeta.MeasurementProtocolVersion = protocol.MeasurementProtocolVersion
	clientMeta.UploadReceiptVersion = protocol.UploadReceiptVersion
	clientMeta.PacketLossFrameVersion = protocol.PacketLossFrameVersion
	clientMeta.PacketLossNegotiated = s.webrtcManager != nil
	clientMeta.MeasurementCapabilities = advertisedMeasurementCapabilities()
	clientMeta.TurnRelayConfigured = s.cfg.TurnSecret != "" && s.hasTURNServer()

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")

	if err := writeTURNCompatibilityJSON(w, clientMeta); err != nil {
		// Log error but response is likely already started
		return
	}
}

// handleDown handles GET /__down - download/latency payload endpoint.
func (s *Server) handleDown(w http.ResponseWriter, r *http.Request) {
	measurementhttp.SetResponseHeaders(w.Header(), "download")
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	query := r.URL.Query()
	options, err := measurementhttp.ParseDownloadQuery(query, s.cfg.MaxBytes)
	if err != nil {
		http.Error(w, err.Error(), measurementhttp.StatusCode(err, http.StatusBadRequest))
		return
	}
	measurement := "download"
	if options.Bytes == 0 {
		measurement = "latency"
	}
	s.serveDownload(w, r, query, options, measurement)
}

// handlePing handles GET or HEAD /__ping. It is a dedicated zero-payload
// latency path for clients that want a stable warm-connection probe without
// overloading /__down query semantics.
func (s *Server) handlePing(w http.ResponseWriter, r *http.Request) {
	measurementhttp.SetResponseHeaders(w.Header(), "latency")
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	s.serveDownload(w, r, r.URL.Query(), measurementhttp.DownloadOptions{
		Payload:    measurementhttp.PayloadRandom,
		Framing:    measurementhttp.FramingFixed,
		ChunkBytes: measurementhttp.DefaultChunkBytes,
	}, "latency")
}

// handleWebSocketPing upgrades GET /__ws and keeps one application-level echo
// channel open for unloaded and loaded latency samples. The upgrade itself is
// never included in a reported RTT. Clients that cannot upgrade fall back to
// the advertised warm HTTP endpoint.
func (s *Server) handleWebSocketPing(w http.ResponseWriter, r *http.Request) {
	if !s.webSocketOriginAllowed(r) {
		w.Header().Set("Cache-Control", measurementhttp.CacheControl)
		http.Error(w, "WebSocket origin is not allowed", http.StatusForbidden)
		return
	}

	session, admitted := s.beginWebSocketSession(w)
	if !admitted {
		return
	}
	defer s.finishWebSocket(session)
	release, admitted := s.beginTransfer(w, r)
	if !admitted {
		return
	}
	defer release()

	client := s.clientIP(r)
	err := websocketping.ServeWithPolicy(w, r, websocketping.Policy{
		OnConnect: func(connection net.Conn) { s.attachWebSocket(session, connection) },
		OnFrame: func() error {
			if allowed, _ := s.webSocketRateLimiter.Allow(client); !allowed {
				return fmt.Errorf("WebSocket message rate exceeded")
			}
			return nil
		},
		OnRead: func(bytes int64) error {
			if !s.bandwidthQuota.Charge(client, bytes).Allowed {
				return errBandwidthQuotaExceeded
			}
			return nil
		},
		ReserveWrite: func(bytes int64) (func(int64), error) {
			result, settle := s.bandwidthQuota.ReserveWrite(client, bytes)
			if !result.Allowed {
				return nil, errBandwidthQuotaExceeded
			}
			return settle, nil
		},
		OnPolicyClose: func(bytes int64) { s.bandwidthQuota.Charge(client, bytes) },
	})
	websocketping.LogServeError(s.clientIP(r), err)
}

func (s *Server) serveDownload(w http.ResponseWriter, r *http.Request, query url.Values, options measurementhttp.DownloadOptions, measurement string) {
	start := time.Now()
	measID := query.Get("measId")
	condition := query.Get("during")

	measurementhttp.SetResponseHeaders(w.Header(), measurement)
	clientMeta := s.metaProvider.MetaFor(r)
	clientIP := clientMeta.ClientIP
	release, admitted := s.beginTransfer(w, r)
	if !admitted {
		return
	}
	defer release()
	if !s.reserveBandwidth(w, clientIP, options.Bytes) {
		return
	}

	measurementhttp.SetDownloadHeaders(w.Header(), options)
	s.setMetaHeaders(w, clientMeta, start)
	s.setServerTiming(w, start)
	w.WriteHeader(http.StatusOK)
	// Commit streamed framing before the first payload write so net/http cannot
	// infer a small Content-Length when flush=false. Per-chunk flushing remains
	// selectable to balance live progress against high-rate syscall overhead.
	if options.Framing == measurementhttp.FramingChunked {
		if err := measurementhttp.Flush(w); err != nil {
			log.Printf("Download framing flush failed: client=%s measId=%s error=%v", clientIP, measID, err)
			return
		}
	}

	if options.Bytes == 0 {
		// A fixed-length ping is complete at the headers. Do not put a
		// potentially blocking log write on the measured round trip.
		if options.Framing == measurementhttp.FramingFixed {
			if err := measurementhttp.Flush(w); err != nil {
				log.Printf("Latency response write error: client=%s measId=%s error=%v", clientIP, measID, err)
				return
			}
		}
		release()
		latencyMS := float64(time.Since(start).Microseconds()) / 1000.0
		if condition != "" {
			logMeasurement(w, "Latency probe: client=%s measId=%s condition=%s latency=%.3fms",
				clientIP, measID, condition, latencyMS)
		} else {
			logMeasurement(w, "Latency probe: client=%s measId=%s latency=%.3fms",
				clientIP, measID, latencyMS)
		}
		return
	}

	written, err := measurementhttp.Stream(w, options)
	if written > 0 {
		s.metrics.downloadBytes.Add(uint64(written))
	}
	if err != nil {
		duration := time.Since(start)
		speedMbps := calculateSpeedMbps(written, duration)
		log.Printf("Download interrupted: client=%s measId=%s bytes=%d/%d payload=%s framing=%s duration=%s speed=%s error=%v",
			clientIP, measID, written, options.Bytes, options.Payload, options.Framing, duration, formatSpeed(speedMbps), err)
		return
	}

	duration := time.Since(start)
	speedMbps := calculateSpeedMbps(written, duration)
	logMeasurement(w, "Download: client=%s measId=%s bytes=%d payload=%s framing=%s chunkBytes=%d flush=%v duration=%s speed=%s",
		clientIP, measID, written, options.Payload, options.Framing, options.ChunkBytes, options.Flush, duration, formatSpeed(speedMbps))
}

// handleUp handles POST /__up - upload sink endpoint.
func (s *Server) handleUp(w http.ResponseWriter, r *http.Request) {
	requestStart := time.Now()
	measurementhttp.SetResponseHeaders(w.Header(), "upload")
	w.Header().Set("X-Netspeed-Payload", "discarded")
	w.Header().Set("X-Netspeed-Content-Encoding", "identity")
	if r.ContentLength >= 0 {
		w.Header().Set("X-Netspeed-Framing", "fixed")
	} else {
		w.Header().Set("X-Netspeed-Framing", "chunked")
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	query := r.URL.Query()
	expectedBytes, expectedPresent, err := measurementhttp.ParseUploadQuery(query, s.cfg.MaxBytes)
	if err != nil {
		http.Error(w, err.Error(), measurementhttp.StatusCode(err, http.StatusBadRequest))
		return
	}
	if err := measurementhttp.ValidateIdentityContentEncoding(r); err != nil {
		http.Error(w, err.Error(), measurementhttp.StatusCode(err, http.StatusUnsupportedMediaType))
		return
	}
	if expectedPresent {
		w.Header().Set("X-Netspeed-Expected-Bytes", strconv.FormatInt(expectedBytes, 10))
	}
	if r.ContentLength > s.cfg.MaxBytes {
		http.Error(w, protocol.ErrUploadTooLarge.Error(), http.StatusRequestEntityTooLarge)
		return
	}
	if expectedPresent && r.ContentLength >= 0 && r.ContentLength != expectedBytes {
		http.Error(w, "Content-Length does not match bytes parameter", http.StatusBadRequest)
		return
	}

	measID := query.Get("measId")
	clientIP := s.clientIP(r)
	release, admitted := s.beginTransfer(w, r)
	if !admitted {
		return
	}
	defer release()

	bodyReader := io.Reader(r.Body)
	quotaReserved := false
	if r.ContentLength >= 0 && r.ContentLength <= s.cfg.MaxBytes {
		if !s.reserveBandwidth(w, clientIP, r.ContentLength) {
			return
		}
		quotaReserved = true
	}
	if !quotaReserved {
		bodyReader = &quotaChargingReader{reader: r.Body, quota: s.bandwidthQuota, key: clientIP}
	}

	window := s.uploadWindows.join(clientIP, query.Get("uploadWindow"))
	verified := false
	if window != nil {
		defer func() { s.uploadWindows.leave(window, verified) }()
	}
	var timing *receiverTiming
	var tcpStart *tcpSample
	if query.Get("uploadTiming") == "1" {
		timing = &receiverTiming{}
		tcpStart = sampleTCP(r)
	}
	reader := &uploadReader{request: r, body: bodyReader, window: window, timing: timing}
	if window != nil || timing != nil {
		bodyReader = reader
	}
	reader.start = measurementclock.Now()
	n, err := protocol.ReadUpload(bodyReader, r.ContentLength, s.cfg.MaxBytes)
	readDuration := measurementclock.Since(reader.start)
	if timing != nil {
		timing.finish(r, tcpStart)
		if window != nil {
			offset := reader.start.Sub(window.start).Microseconds()
			timing.WindowOffsetUs = &offset
		}
	}
	if readDuration <= 0 {
		readDuration = time.Nanosecond
	}
	if n > 0 {
		s.metrics.uploadBytes.Add(uint64(n))
	}
	if err != nil {
		switch {
		case errors.Is(err, errBandwidthQuotaExceeded):
			s.metrics.bandwidthQuotaRejected.Add(1)
			var quotaErr *bandwidthQuotaError
			if errors.As(err, &quotaErr) {
				setRetryAfter(w, quotaErr.retryAfter)
			}
			log.Printf("Upload quota rejected: client=%s measId=%s bytes=%d", clientIP, measID, n)
			http.Error(w, errBandwidthQuotaExceeded.Error(), http.StatusTooManyRequests)
		case errors.Is(err, protocol.ErrUploadTooLarge):
			log.Printf("Upload rejected: client=%s measId=%s bytes=%d maxBytes=%d",
				clientIP, measID, n, s.cfg.MaxBytes)
			http.Error(w, protocol.ErrUploadTooLarge.Error(), http.StatusRequestEntityTooLarge)
		case errors.Is(err, protocol.ErrUploadLengthMismatch):
			log.Printf("Upload length mismatch: client=%s measId=%s bytes=%d contentLength=%d",
				clientIP, measID, n, r.ContentLength)
			http.Error(w, protocol.ErrUploadLengthMismatch.Error(), http.StatusBadRequest)
		default:
			log.Printf("Upload read error: client=%s measId=%s bytes=%d error=%v", clientIP, measID, n, err)
			http.Error(w, "failed to read complete upload", http.StatusBadRequest)
		}
		return
	}
	if expectedPresent && n != expectedBytes {
		log.Printf("Upload bytes discriminator mismatch: client=%s measId=%s bytes=%d expected=%d", clientIP, measID, n, expectedBytes)
		http.Error(w, "upload body does not match bytes parameter", http.StatusBadRequest)
		return
	}

	receipt := protocol.UploadReceipt{
		OK:               true,
		AcceptedBytes:    n,
		ServerDurationNS: readDuration.Nanoseconds(),
	}

	if window != nil && !window.invalid.Load() {
		receipt.WindowReadBytes = window.read.Load()
	}
	data, err := json.Marshal(struct {
		protocol.UploadReceipt
		Receiver *receiverTiming `json:"receiver,omitempty"`
	}{receipt, timing})
	if err != nil {
		s.metrics.internalFailures.Add(1)
		http.Error(w, "cannot encode upload receipt", http.StatusInternalServerError)
		return
	}
	data = append(data, '\n')
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Netspeed-Accepted-Bytes", strconv.FormatInt(n, 10))
	w.Header().Set("X-Netspeed-Upload-Duration-Ns", strconv.FormatInt(readDuration.Nanoseconds(), 10))
	s.setServerTiming(w, requestStart)
	w.WriteHeader(http.StatusOK)
	if _, err = w.Write(data); err == nil {
		err = measurementhttp.Flush(w)
	}
	release()
	verified = err == nil
	if err != nil {
		s.metrics.internalFailures.Add(1)
		log.Printf("Upload receipt write error: client=%s measId=%s error=%v", clientIP, measID, err)
		return
	}
	speedMbps := calculateSpeedMbps(n, readDuration)
	logMeasurement(w, "Upload: client=%s measId=%s bytes=%d readDuration=%s speed=%s",
		clientIP, measID, n, readDuration, formatSpeed(speedMbps))
}

// handleLocations handles GET /locations - returns list of test locations.
func (s *Server) handleLocations(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	locs := s.locations.All()

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("Pragma", "no-cache")
	addVary(w.Header(), "Authorization")

	if err := writeTURNCompatibilityJSON(w, locs); err != nil {
		return
	}
}

// handleTrace handles GET /cdn-cgi/trace - optional diagnostic endpoint.
func (s *Server) handleTrace(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	clientMeta := s.metaProvider.MetaFor(r)
	tlsVersion := getTLSVersion(r)
	httpVersion := getHTTPVersion(r)

	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusOK)

	fmt.Fprintf(w, "ip=%s\n", clientMeta.ClientIP)
	fmt.Fprintf(w, "tls=%s\n", tlsVersion)
	fmt.Fprintf(w, "http=%s\n", httpVersion)
	fmt.Fprintf(w, "colo=%s\n", clientMeta.Colo)
	fmt.Fprintf(w, "loc=%s\n", clientMeta.Country)
	fmt.Fprintf(w, "city=%s\n", clientMeta.City)
	fmt.Fprintf(w, "region=%s\n", clientMeta.Region)
	fmt.Fprintf(w, "asn=%d\n", clientMeta.ASN)
	fmt.Fprintf(w, "asorg=%s\n", clientMeta.ASOrg)
}

// TurnCredentialsResponse is the response for /api/turn/credentials.
type TurnCredentialsResponse struct {
	Username   string   `json:"username"`
	Credential string   `json:"credential"`
	TTLSec     int64    `json:"ttlSec"`
	Servers    []string `json:"servers"`
	// Keep the browser TCP fallback out of the UDP clients' server list.
	TCPFallback string `json:"tcpFallback,omitempty"`
	Realm       string `json:"realm"`
}

func (s *Server) hasTURNServer() bool {
	for _, raw := range s.cfg.TurnServers {
		lower := strings.ToLower(strings.TrimSpace(raw))
		if strings.HasPrefix(lower, "turn:") || strings.HasPrefix(lower, "turns:") {
			return true
		}
	}
	return false
}

// handleTurnCredentials handles GET /api/turn/credentials.
func (s *Server) handleTurnCredentials(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	clientKey := s.clientIP(r)
	if allowed, retryAfter := s.turnCredentialLimiter.Allow(clientKey); !allowed {
		s.metrics.turnCredentialRateRejected.Add(1)
		rejectRateLimited(w, retryAfter, "TURN credential request rate exceeded")
		return
	}
	if len(s.cfg.TurnServers) == 0 {
		http.Error(w, "ICE servers not configured", http.StatusServiceUnavailable)
		return
	}
	hasTURN := s.hasTURNServer()
	if hasTURN && s.cfg.TurnSecret == "" {
		http.Error(w, "TURN credentials are not configured", http.StatusServiceUnavailable)
		return
	}

	ttl := int64(600)
	if ttlStr := r.URL.Query().Get("ttl"); ttlStr != "" {
		if parsed, err := strconv.ParseInt(ttlStr, 10, 64); err == nil && parsed > 0 {
			ttl = parsed
		}
	}
	if ttl < 60 {
		ttl = 60
	}
	if ttl > s.cfg.MaxTurnTTL {
		ttl = s.cfg.MaxTurnTTL
	}

	response := TurnCredentialsResponse{
		Servers:     append([]string(nil), s.cfg.TurnServers...),
		TCPFallback: s.cfg.EmbeddedTurnTCPURL,
		Realm:       s.cfg.TurnRealm,
	}
	if hasTURN {
		tokenBytes := make([]byte, 16)
		if _, err := rand.Read(tokenBytes); err != nil {
			s.metrics.internalFailures.Add(1)
			http.Error(w, "failed to generate TURN credential", http.StatusInternalServerError)
			return
		}
		expiry := time.Now().Unix() + ttl
		response.Username = fmt.Sprintf("%d:%s", expiry, hex.EncodeToString(tokenBytes))
		mac := hmac.New(sha1.New, []byte(s.cfg.TurnSecret))
		_, _ = mac.Write([]byte(response.Username))
		response.Credential = base64.StdEncoding.EncodeToString(mac.Sum(nil))
		response.TTLSec = ttl
	}

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if err := writeTURNCompatibilityJSON(w, response); err != nil {
		s.metrics.internalFailures.Add(1)
		log.Printf("TURN credential response write error: client=%s error=%v", clientKey, err)
		return
	}
	s.metrics.turnCredentialsIssued.Add(1)
}

// PacketTestOfferRequest is the request body for /api/packet-test/offer.
type PacketTestOfferRequest struct {
	Negotiated  bool   `json:"negotiated,omitempty"`
	SDP         string `json:"sdp"`
	Type        string `json:"type"`
	TestProfile string `json:"testProfile,omitempty"`
}

// PacketTestOfferResponse is the response for /api/packet-test/offer.
type PacketTestOfferResponse struct {
	Negotiated bool   `json:"negotiated,omitempty"`
	SDP        string `json:"sdp"`
	Type       string `json:"type"`
	TestID     string `json:"testId"`
}

// handlePacketTestOffer handles POST /api/packet-test/offer.
// This endpoint performs WebRTC signaling for packet loss testing.
func (s *Server) handlePacketTestOffer(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if s.webrtcManager == nil {
		http.Error(w, "WebRTC not available", http.StatusServiceUnavailable)
		return
	}

	clientKey := s.clientIP(r)
	if allowed, retryAfter := s.offerRateLimiter.Allow(clientKey); !allowed {
		s.metrics.webrtcOfferRateRejected.Add(1)
		rejectRateLimited(w, retryAfter, "WebRTC offer rate exceeded")
		return
	}

	var request PacketTestOfferRequest
	if !s.decodeControlJSON(w, r, s.cfg.MaxOfferBodyBytes, &request) {
		return
	}
	if request.Type != "offer" {
		http.Error(w, "type must be 'offer'", http.StatusBadRequest)
		return
	}
	if request.SDP == "" {
		http.Error(w, "sdp is required", http.StatusBadRequest)
		return
	}

	answerSDP, testID, err := s.webrtcManager.HandleOfferForClient(r.Context(), request.SDP, request.TestProfile, clientKey, request.Negotiated)
	if err != nil {
		switch {
		case errors.Is(err, webrtc.ErrClientSessionCapacity):
			s.metrics.webrtcCapacityRejected.Add(1)
			rejectRateLimited(w, time.Second, err.Error())
		case errors.Is(err, webrtc.ErrSessionCapacity), errors.Is(err, webrtc.ErrManagerClosed):
			s.metrics.webrtcCapacityRejected.Add(1)
			w.Header().Set("Retry-After", "1")
			http.Error(w, err.Error(), http.StatusServiceUnavailable)
		default:
			s.metrics.internalFailures.Add(1)
			log.Printf("Packet-test offer failed: client=%s error=%v", clientKey, err)
			http.Error(w, "failed to process offer", http.StatusInternalServerError)
		}
		return
	}

	s.metrics.webrtcOffers.Add(1)
	response := PacketTestOfferResponse{Negotiated: request.Negotiated, SDP: answerSDP, Type: "answer", TestID: testID}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if err := writeTURNCompatibilityJSON(w, response); err != nil {
		s.metrics.internalFailures.Add(1)
		log.Printf("Packet-test offer response write error: client=%s testId=%s error=%v", clientKey, testID, err)
	}
}

// Release a failed negotiation before a fallback offer uses the same
// per-client slot. A cancel is idempotent and never creates a measurement.
func (s *Server) handlePacketTestCancel(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST")
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		TestID string `json:"testId"`
	}
	if !s.decodeControlJSON(w, r, s.cfg.MaxReportBodyBytes, &req) {
		return
	}
	if req.TestID == "" {
		http.Error(w, "testId is required", http.StatusBadRequest)
		return
	}
	s.webrtcManager.CompletePacketLossSession(req.TestID, s.clientIP(r))
	w.WriteHeader(http.StatusNoContent)
}

// PacketTestReportRequest is the request body for /api/packet-test/report.
type PacketTestReportRequest struct {
	TestID            string  `json:"testId"`
	Sent              int     `json:"sent"`
	Received          int     `json:"received"`
	LossPercent       float64 `json:"lossPercent"`
	RTTMin            float64 `json:"rttMinMs"`
	RTTMedian         float64 `json:"rttMedianMs"`
	RTTP90            float64 `json:"rttP90Ms"`
	JitterMs          float64 `json:"jitterMs"`
	TurnServer        string  `json:"turnServer,omitempty"`
	TransportProtocol string  `json:"transportProtocol,omitempty"`
}

// PacketTestReportResponse contains authoritative server-side counters. These
// counters let clients distinguish forward-path probe loss from reverse-path
// acknowledgement loss and round-trip transaction loss.
type PacketTestReportResponse struct {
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

func validatePacketTestReport(report PacketTestReportRequest) error {
	if report.Sent < 1 || report.Sent > 100_000 {
		return fmt.Errorf("sent must be between 1 and 100000")
	}
	if report.Received < 0 || report.Received > report.Sent {
		return fmt.Errorf("received must be between 0 and sent")
	}
	if report.LossPercent < 0 || report.LossPercent > 100 {
		return fmt.Errorf("lossPercent must be between 0 and 100")
	}
	expectedLoss := float64(report.Sent-report.Received) * 100 / float64(report.Sent)
	// A reliable relay hop can only diagnose connectivity. It has no loss score.
	if report.TransportProtocol != "turn-tcp" && math.Abs(report.LossPercent-expectedLoss) > 0.1 {
		return fmt.Errorf("lossPercent does not match sent and received counts")
	}
	for name, value := range map[string]float64{
		"rttMinMs":    report.RTTMin,
		"rttMedianMs": report.RTTMedian,
		"rttP90Ms":    report.RTTP90,
		"jitterMs":    report.JitterMs,
	} {
		if value < 0 || value > 60_000 {
			return fmt.Errorf("%s must be between 0 and 60000", name)
		}
	}
	if report.Received == 0 {
		if report.RTTMin != 0 || report.RTTMedian != 0 || report.RTTP90 != 0 || report.JitterMs != 0 {
			return fmt.Errorf("RTT and jitter must be zero when no acknowledgements were received")
		}
		return nil
	}
	if report.RTTMin > report.RTTMedian || report.RTTMedian > report.RTTP90 {
		return fmt.Errorf("RTT values must satisfy min <= median <= p90")
	}
	if math.Abs(report.JitterMs-(report.RTTP90-report.RTTMedian)) > 0.1 {
		return fmt.Errorf("jitterMs must equal rttP90Ms minus rttMedianMs")
	}
	return nil
}

// handlePacketTestReport handles POST /api/packet-test/report.
// This endpoint receives packet loss test results from the client.
func (s *Server) handlePacketTestReport(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req PacketTestReportRequest
	if !s.decodeControlJSON(w, r, s.cfg.MaxReportBodyBytes, &req) {
		return
	}
	if req.TestID == "" {
		http.Error(w, "testId is required", http.StatusBadRequest)
		return
	}
	if s.webrtcManager == nil {
		http.Error(w, "WebRTC not available", http.StatusServiceUnavailable)
		return
	}

	if err := validatePacketTestReport(req); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	clientIP := s.clientIP(r)
	snapshot, ok := s.webrtcManager.CompletePacketLossSession(req.TestID, clientIP)
	if !ok {
		http.Error(w, "packet test session not found", http.StatusNotFound)
		return
	}

	if snapshot.ForwardReceived > req.Sent || req.Received > snapshot.AcknowledgementsSent {
		http.Error(w, "packet report counters inconsistent with session", http.StatusBadRequest)
		return
	}
	log.Printf("Packet test report: testId=%s client=%s transport=%q submitted=%d transactionReceived=%d forwardReceived=%d acksSubmitted=%d invalid=%d duplicates=%d ackSendFailures=%d rtt=[%.2f/%.2f/%.2f]ms jitter=%.2fms",
		req.TestID, clientIP, req.TransportProtocol, req.Sent, req.Received,
		snapshot.ForwardReceived, snapshot.AcknowledgementsSent, snapshot.InvalidFrames,
		snapshot.DuplicateFrames, snapshot.AckSendFailures,
		req.RTTMin, req.RTTMedian, req.RTTP90, req.JitterMs)

	response := PacketTestReportResponse{
		OK:                   true,
		ProtocolVersion:      protocol.MeasurementProtocolVersion,
		FrameSizeBytes:       snapshot.FrameSizeBytes,
		ForwardReceived:      snapshot.ForwardReceived,
		AcknowledgementsSent: snapshot.AcknowledgementsSent,
		DuplicateFrames:      snapshot.DuplicateFrames,
		InvalidFrames:        snapshot.InvalidFrames,
		AckSendFailures:      snapshot.AckSendFailures,
		AckBufferedBytes:     snapshot.AckBufferedBytes,
	}

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	if err := writeTURNCompatibilityJSON(w, response); err != nil {
		s.metrics.internalFailures.Add(1)
		log.Printf("Packet test report response write error: testId=%s error=%v", req.TestID, err)
	}
}
