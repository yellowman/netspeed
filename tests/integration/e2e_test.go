//go:build integration

package integration

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/yellowman/netspeed/cmd/netspeed/client"
)

const maxTransferBytes int64 = 16 << 20

type daemonProcess struct {
	command *exec.Cmd
	wait    chan error
	logPath string
	baseURL string
}

func TestDaemonHTTPAndCLI(t *testing.T) {
	root := repositoryRoot(t)
	binaries := buildBinaries(t, root)
	daemon := startDaemon(t, root, binaries.daemon, false)

	verifyHTTPContract(t, daemon.baseURL)
	verifyCLIResult(t, binaries.client, daemon.baseURL, "download")
	verifyCLIResult(t, binaries.client, daemon.baseURL, "upload")
}

// Force fallback on loopback without teaching the clients a test-only mode.
// The UDP forwarder accepts only the allocation's port and the daemon's
// port. Filtering the SDP alone is insufficient: libjuice can discover a
// direct peer-reflexive pair even with a relay-only local description.
func withoutDirectCandidates(t *testing.T, base string) string {
	t.Helper()
	target, err := url.Parse(base)
	if err != nil {
		t.Fatal(err)
	}
	proxy := httputil.NewSingleHostReverseProxy(target)
	gate, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { gate.Close() })
	address := gate.LocalAddr().(*net.UDPAddr).AddrPort()
	candidate := regexp.MustCompile(`127[.]0[.]0[.]1 ([0-9]+) typ (relay|host)`)
	// Both peers see the same closed port during the first negotiation.
	// On fallback the relay and peer addresses become known from signaling.
	var relay, daemon atomic.Uint32
	rewrite := func(body io.ReadCloser, offer bool) (io.ReadCloser, int64, error) {
		defer body.Close()
		data, err := io.ReadAll(body)
		if err != nil {
			return nil, 0, err
		}
		data = candidate.ReplaceAllFunc(data, func(line []byte) []byte {
			parts := candidate.FindSubmatch(line)
			port, _ := strconv.ParseUint(string(parts[1]), 10, 16)
			if offer && string(parts[2]) == "relay" {
				relay.Store(uint32(port))
			}
			if !offer {
				daemon.Store(uint32(port))
			}
			return fmt.Appendf(nil, "127.0.0.1 %d typ %s", address.Port(), parts[2])
		})
		return io.NopCloser(bytes.NewReader(data)), int64(len(data)), nil
	}
	go func() {
		var b [65535]byte
		for {
			n, src, err := gate.ReadFromUDPAddrPort(b[:])
			if err != nil {
				return
			}
			a, d := uint16(relay.Load()), uint16(daemon.Load())
			if a == 0 || d == 0 || src.Addr() != address.Addr() {
				continue
			}
			var dest uint16
			switch src.Port() {
			case a:
				dest = d
			case d:
				dest = a
			default:
				continue
			}
			if _, err := gate.WriteToUDPAddrPort(b[:n], netip.AddrPortFrom(address.Addr(), dest)); err != nil {
				return
			}
		}
	}()
	proxy.ModifyResponse = func(r *http.Response) error {
		if r.Request.URL.Path == "/api/packet-test/offer" && r.StatusCode == http.StatusOK {
			var err error
			r.Body, r.ContentLength, err = rewrite(r.Body, false)
			if err != nil {
				return err
			}
			r.Header.Set("Content-Length", strconv.FormatInt(r.ContentLength, 10))
		}
		return nil
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/packet-test/offer" {
			var err error
			r.Body, r.ContentLength, err = rewrite(r.Body, true)
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
		}
		proxy.ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)
	return server.URL
}

func TestDirectPacketLoss(t *testing.T) {
	if os.Getenv("NETSPEED_E2E_TURN") != "1" {
		t.Skip("set NETSPEED_E2E_TURN=1 to exercise live ICE")
	}
	root := repositoryRoot(t)
	binaries := buildBinaries(t, root)
	daemon := startDaemon(t, root, binaries.daemon, false)
	testGoPacketPath(t, binaries.client, daemon, daemon.baseURL, "direct-udp")
	t.Run("cancel after submission preserves local evidence", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 50*time.Second)
		defer cancel()
		c := client.New(client.Config{
			ServerURL: daemon.baseURL, Quick: true, DownloadOnly: true,
			OnProgress: func(stage string, current, total int, value float64) {
				if stage == "packet-loss" && current == 5 {
					cancel()
				}
			},
		})
		result, err := c.Run(ctx)
		if err != nil {
			t.Fatal(err)
		}
		p := result.PacketLoss
		if p == nil || !p.Unavailable || p.Completion != "interrupted" || p.Path != "direct-udp" ||
			p.Sent != 5 || p.Submitted != 5 || p.ForwardSent != 5 || p.Received > 5 ||
			p.FrameSizeBytes != 1200 || p.Pacing == nil || p.Pacing.SendDurationMs == 0 {
			t.Fatalf("lost evidence on cancel: %+v", p)
		}
	})
}

func TestEmbeddedTURNPacketLoss(t *testing.T) {
	if os.Getenv("NETSPEED_E2E_TURN") != "1" {
		t.Skip("set NETSPEED_E2E_TURN=1 to run the real Pion/TURN interoperability test")
	}
	root := repositoryRoot(t)
	binaries := buildBinaries(t, root)
	daemon := startDaemon(t, root, binaries.daemon, true)

	testGoPacketPath(t, binaries.client, daemon, withoutDirectCandidates(t, daemon.baseURL), "turn-udp")
}

type probePacing struct {
	SendDurationMs int `json:"sendDurationMs"`
	MaxSendGapMs   int `json:"maxSendGapMs"`
	WindowWaits    int `json:"windowWaits"`
	BufferWaits    int `json:"bufferWaits"`
}

func (p probePacing) check(t *testing.T, sent, received int) {
	t.Helper()
	if sent != 1000 || p.MaxSendGapMs <= 0 || p.MaxSendGapMs > p.SendDurationMs ||
		p.WindowWaits < 0 || p.WindowWaits >= sent || p.BufferWaits < 0 || p.BufferWaits >= sent {
		t.Fatalf("inconsistent pacing for %d submissions: %+v", sent, p)
	}
	t.Logf("received %d/%d, pacing %+v", received, sent, p)
}

func testGoPacketPath(t *testing.T, client string, daemon *daemonProcess, base, path string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 55*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, client,
		"--server", base,
		"--quick",
		"--download-only",
		"--json",
		"--timeout", "50s",
	)
	command.Env = cleanEnvironment()
	output, err := command.Output()
	if err != nil {
		var exitErr *exec.ExitError
		if ok := errorAs(err, &exitErr); ok {
			t.Fatalf("packet-loss CLI failed: %v\nstderr:\n%s\ndaemon log:\n%s", err, exitErr.Stderr, readLog(daemon.logPath))
		}
		t.Fatalf("packet-loss CLI failed: %v\ndaemon log:\n%s", err, readLog(daemon.logPath))
	}
	var result struct {
		PacketLoss *struct {
			Pacing               probePacing `json:"pacing"`
			Path                 string      `json:"path"`
			FallbackReason       string      `json:"fallbackReason"`
			Sent                 int         `json:"sent"`
			Received             int         `json:"received"`
			ForwardReceived      int         `json:"forwardReceived"`
			AcknowledgementsSent int         `json:"acknowledgementsSent"`
			FrameSizeBytes       int         `json:"frameSizeBytes"`
			Unavailable          bool        `json:"unavailable"`
		} `json:"packetLoss"`
	}
	if err := json.Unmarshal(output, &result); err != nil {
		t.Fatalf("decode packet-loss CLI JSON: %v\noutput:\n%s", err, output)
	}
	if result.PacketLoss == nil || result.PacketLoss.Unavailable {
		t.Fatalf("packet-loss result is unavailable: %s", output)
	}
	loss := result.PacketLoss
	loss.Pacing.check(t, loss.Sent, loss.Received)
	if loss.Path != path || (loss.FallbackReason != "") != (path == "turn-udp") {
		t.Fatalf("wanted %s, got %+v", path, loss)
	}
	if loss.FrameSizeBytes != 1200 || loss.Received <= 0 || loss.Received > loss.AcknowledgementsSent ||
		loss.AcknowledgementsSent > loss.ForwardReceived || loss.ForwardReceived > loss.Sent {
		t.Fatalf("unexpected packet-loss counters: %s", output)
	}
}

func TestCClientEmbeddedTURNPacketLoss(t *testing.T) {
	if os.Getenv("NETSPEED_E2E_TURN") != "1" {
		t.Skip("set NETSPEED_E2E_TURN=1 to run the real C/libdatachannel TURN test")
	}
	cClient := os.Getenv("NETSPEED_C_CLIENT")
	if cClient == "" {
		t.Fatal("NETSPEED_C_CLIENT must point to a WEBRTC=yes C client build")
	}
	if _, err := os.Stat(cClient); err != nil {
		t.Fatalf("C client is unavailable: %v", err)
	}

	root := repositoryRoot(t)
	binaries := buildBinaries(t, root)
	daemon := startDaemon(t, root, binaries.daemon, true)

	ctx, cancel := context.WithTimeout(context.Background(), 55*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, cClient,
		"--server", withoutDirectCandidates(t, daemon.baseURL),
		"--quick",
		"--download-only",
		"--json",
		"--timeout", "50s",
	)
	command.Env = cleanEnvironment()
	output, err := command.Output()
	if err != nil {
		var exitErr *exec.ExitError
		if errorAs(err, &exitErr) {
			t.Fatalf("C packet-loss client failed: %v\nstderr:\n%s\ndaemon log:\n%s", err, exitErr.Stderr, readLog(daemon.logPath))
		}
		t.Fatalf("C packet-loss client failed: %v\ndaemon log:\n%s", err, readLog(daemon.logPath))
	}
	var result struct {
		Meta struct {
			MeasurementProtocolVersion int `json:"measurementProtocolVersion"`
			PacketLossFrameVersion     int `json:"packetLossFrameVersion"`
		} `json:"meta"`
		PacketLoss *struct {
			Pacing                            probePacing `json:"pacing"`
			Path                              string      `json:"path"`
			FallbackReason                    string      `json:"fallbackReason"`
			Sent                              int         `json:"sent"`
			Received                          int         `json:"received"`
			ForwardSent                       int         `json:"forwardSent"`
			ForwardReceived                   int         `json:"forwardReceived"`
			ForwardLossPercent                *float64    `json:"forwardLossPercent"`
			AcknowledgementsSent              int         `json:"acknowledgementsSent"`
			AcknowledgementsReceived          int         `json:"acknowledgementsReceived"`
			ReverseAcknowledgementLossPercent *float64    `json:"reverseAcknowledgementLossPercent"`
			FrameSizeBytes                    int         `json:"frameSizeBytes"`
			Unavailable                       bool        `json:"unavailable"`
		} `json:"packetLoss"`
	}
	if err := json.Unmarshal(output, &result); err != nil {
		t.Fatalf("decode C packet-loss JSON: %v\noutput:\n%s", err, output)
	}
	if result.Meta.MeasurementProtocolVersion != 2 || result.Meta.PacketLossFrameVersion != 1 {
		t.Fatalf("C client negotiated the wrong protocol: %s", output)
	}
	packet := result.PacketLoss
	if packet == nil || packet.Unavailable {
		t.Fatalf("C packet-loss result is unavailable: %s", output)
	}
	packet.Pacing.check(t, packet.Sent, packet.Received)
	if packet.Path != "turn-udp" || packet.FallbackReason == "" {
		t.Fatalf("expected C relay fallback, got %+v", packet)
	}
	if packet.Sent <= 0 || packet.ForwardSent != packet.Sent || packet.FrameSizeBytes != 1200 {
		t.Fatalf("unexpected C packet counters: %s", output)
	}
	if packet.Received > packet.AcknowledgementsSent ||
		packet.AcknowledgementsReceived != packet.Received ||
		packet.ForwardReceived > packet.ForwardSent ||
		packet.AcknowledgementsSent > packet.ForwardReceived ||
		packet.ForwardLossPercent == nil {
		t.Fatalf("inconsistent directional C packet counters: %s", output)
	}
	if packet.AcknowledgementsSent > 0 && packet.ReverseAcknowledgementLossPercent == nil {
		t.Fatalf("missing reverse acknowledgement loss: %s", output)
	}
	t.Run("CloudflareLoopback", func(t *testing.T) {
		testCloudflareLoopback(t, cClient, daemon.baseURL)
	})
}

// The Cloudflare SDK permits the credentials API and relay address to be
// configured separately. Exercise this with real UDP allocations, offline.
func testCloudflareLoopback(t *testing.T, binary, base string) {
	res, err := http.Get(base + "/api/turn/credentials")
	if err != nil {
		t.Fatal(err)
	}
	var creds struct {
		Username, Credential string
		Servers              []string
	}
	decodeResponse(t, res, http.StatusOK, &creds)
	var relay string
	for _, url := range creds.Servers {
		if strings.HasPrefix(url, "turn:") && !strings.Contains(url, "transport=tcp") {
			relay = url
			break
		}
	}
	if relay == "" {
		t.Fatal("missing embedded UDP relay")
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/credentials", func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]string{
			"username": creds.Username, "credential": creds.Credential,
		})
	})
	mux.HandleFunc("/__down", func(w http.ResponseWriter, r *http.Request) {
		size, err := strconv.ParseInt(r.URL.Query().Get("bytes"), 10, 64)
		if err != nil || size < 0 || size > 32<<20 {
			http.Error(w, "invalid size", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
		io.CopyN(w, zeroReader{}, size)
	})
	service := httptest.NewServer(mux)
	defer service.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary, "--provider", "cloudflare",
		"--quick", "--json", "--download-only", "--turn-url", relay,
		"--turn-credentials-url", service.URL+"/credentials", service.URL)
	cmd.Env = append(cleanEnvironment(), "NETSPEED_TURN_USERNAME=", "NETSPEED_TURN_CREDENTIAL=")
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("C Cloudflare loopback: %v: %s", err, out)
	}
	var result struct {
		PacketLoss struct {
			Available           bool
			Topology, Transport string
			Sent, Received      int
		}
	}
	if err := json.Unmarshal(out, &result); err != nil {
		t.Fatal(err)
	}
	p := result.PacketLoss
	if !p.Available || p.Topology != "turn-loopback" || p.Transport != "webrtc-datachannel-turn-udp" ||
		p.Sent != 1000 || p.Received <= 0 || p.Received > p.Sent {
		t.Fatalf("invalid C Cloudflare loopback: %s", out)
	}
}

type builtBinaries struct {
	client string
	daemon string
}

func buildBinaries(t *testing.T, root string) builtBinaries {
	t.Helper()
	directory := t.TempDir()
	suffix := ""
	if runtime.GOOS == "windows" {
		suffix = ".exe"
	}
	binaries := builtBinaries{
		client: filepath.Join(directory, "netspeed"+suffix),
		daemon: filepath.Join(directory, "netspeedd"+suffix),
	}
	buildProgram(t, root, "./cmd/netspeed", binaries.client)
	buildProgram(t, root, "./cmd/netspeedd", binaries.daemon)
	return binaries
}

func buildProgram(t *testing.T, root, packagePath, output string) {
	t.Helper()
	command := exec.Command("go", "build", "-mod=readonly", "-trimpath", "-buildvcs=false", "-o", output, packagePath)
	command.Dir = root
	command.Env = cleanEnvironment()
	combined, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("build %s: %v\n%s", packagePath, err, combined)
	}
}

func startDaemon(t *testing.T, root, binary string, embeddedTURN bool) *daemonProcess {
	t.Helper()
	address := reserveAddress(t)
	logFile, err := os.CreateTemp(t.TempDir(), "netspeedd-*.log")
	if err != nil {
		t.Fatal(err)
	}
	args := []string{
		"--listen", address,
		"--web-dir", filepath.Join(root, "web"),
		"--cors=false",
		"--max-bytes", fmt.Sprint(maxTransferBytes),
		"--max-transfers", "64",
		"--max-client-transfers", "16",
		"--client-quota-bytes", "0",
	}
	if embeddedTURN {
		args = append(args,
			"--embedded-turn-addr", "127.0.0.1:0",
			"--embedded-turn-max-mbps", "1000",
			"--max-client-webrtc-sessions", "1",
		)
	} else {
		args = append(args, "--embedded-turn=false")
	}
	command := exec.Command(binary, args...)
	command.Dir = root
	command.Env = cleanEnvironment()
	command.Stdout = logFile
	command.Stderr = logFile
	if err := command.Start(); err != nil {
		_ = logFile.Close()
		t.Fatalf("start daemon: %v", err)
	}
	wait := make(chan error, 1)
	go func() {
		wait <- command.Wait()
		_ = logFile.Close()
	}()
	process := &daemonProcess{
		command: command,
		wait:    wait,
		logPath: logFile.Name(),
		baseURL: "http://" + address,
	}
	t.Cleanup(func() { stopDaemon(t, process) })
	waitForHealth(t, process)
	return process
}

func stopDaemon(t *testing.T, process *daemonProcess) {
	t.Helper()
	select {
	case <-process.wait:
		return
	default:
	}
	_ = process.command.Process.Signal(os.Interrupt)
	select {
	case err := <-process.wait:
		if err != nil {
			t.Logf("daemon shutdown: %v\n%s", err, readLog(process.logPath))
		}
	case <-time.After(10 * time.Second):
		_ = process.command.Process.Kill()
		<-process.wait
		t.Errorf("daemon did not stop after interrupt\n%s", readLog(process.logPath))
	}
}

func waitForHealth(t *testing.T, process *daemonProcess) {
	t.Helper()
	client := &http.Client{Timeout: 500 * time.Millisecond}
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		response, err := client.Get(process.baseURL + "/health")
		if err == nil {
			_ = response.Body.Close()
			if response.StatusCode == http.StatusOK {
				return
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("daemon failed health check\n%s", readLog(process.logPath))
}

func verifyHTTPContract(t *testing.T, baseURL string) {
	t.Helper()
	client := &http.Client{Timeout: 20 * time.Second}

	response, err := client.Get(baseURL + "/meta")
	if err != nil {
		t.Fatal(err)
	}
	var meta struct {
		MaxTransferBytes           int64 `json:"maxTransferBytes"`
		MeasurementProtocolVersion int   `json:"measurementProtocolVersion"`
		UploadReceiptVersion       int   `json:"uploadReceiptVersion"`
	}
	decodeResponse(t, response, http.StatusOK, &meta)
	if meta.MaxTransferBytes != maxTransferBytes || meta.MeasurementProtocolVersion != 2 || meta.UploadReceiptVersion != 1 {
		t.Fatalf("unexpected metadata: %+v", meta)
	}

	const transferBytes = 128 * 1024
	response, err = client.Get(fmt.Sprintf("%s/__down?bytes=%d&measId=e2e-download", baseURL, transferBytes))
	if err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(response.Body)
		_ = response.Body.Close()
		t.Fatalf("download status %d: %s", response.StatusCode, body)
	}
	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()
	if err != nil || len(body) != transferBytes {
		t.Fatalf("download bytes=%d error=%v", len(body), err)
	}
	if response.Header.Get("Cache-Control") != "no-store, no-transform" {
		t.Fatalf("unexpected download cache policy: %q", response.Header.Get("Cache-Control"))
	}

	payload := bytes.Repeat([]byte{0xa5}, transferBytes)
	response, err = client.Post(baseURL+"/__up?measId=e2e-upload", "application/octet-stream", bytes.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	var receipt struct {
		OK               bool  `json:"ok"`
		AcceptedBytes    int64 `json:"acceptedBytes"`
		ServerDurationNS int64 `json:"serverDurationNs"`
	}
	decodeResponse(t, response, http.StatusOK, &receipt)
	if !receipt.OK || receipt.AcceptedBytes != transferBytes || receipt.ServerDurationNS <= 0 {
		t.Fatalf("invalid upload receipt: %+v", receipt)
	}

	request, err := http.NewRequest(http.MethodPost, baseURL+"/__up?measId=e2e-oversize", io.LimitReader(zeroReader{}, maxTransferBytes+1))
	if err != nil {
		t.Fatal(err)
	}
	request.ContentLength = maxTransferBytes + 1
	request.Header.Set("Content-Type", "application/octet-stream")
	response, err = client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusRequestEntityTooLarge {
		body, _ := io.ReadAll(response.Body)
		t.Fatalf("oversized upload status=%d body=%q", response.StatusCode, body)
	}
}

func verifyCLIResult(t *testing.T, binary, baseURL, direction string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	args := []string{
		"--server", baseURL,
		"--quick",
		"--no-packet-loss",
		"--json",
		"--timeout", "40s",
	}
	if direction == "download" {
		args = append(args, "--download-only")
	} else {
		args = append(args, "--upload-only")
	}
	command := exec.CommandContext(ctx, binary, args...)
	command.Env = cleanEnvironment()
	stdout, err := command.Output()
	if err != nil {
		var exitErr *exec.ExitError
		if errorAs(err, &exitErr) {
			t.Fatalf("%s CLI failed: %v\nstderr:\n%s", direction, err, exitErr.Stderr)
		}
		t.Fatalf("%s CLI failed: %v", direction, err)
	}
	var result struct {
		Meta struct {
			MeasurementProtocolVersion int `json:"measurementProtocolVersion"`
		} `json:"meta"`
		Summary struct {
			DownloadMbps      float64 `json:"downloadMbps"`
			UploadMbps        float64 `json:"uploadMbps"`
			LatencyUnloadedMs float64 `json:"latencyUnloadedMs"`
			LatencyDownloadMs float64 `json:"latencyDownloadMs"`
			LatencyUploadMs   float64 `json:"latencyUploadMs"`
		} `json:"summary"`
		ThroughputSamples []json.RawMessage `json:"throughputSamples"`
		PacketLoss        json.RawMessage   `json:"packetLoss"`
	}
	if err := json.Unmarshal(stdout, &result); err != nil {
		t.Fatalf("decode %s CLI JSON: %v\n%s", direction, err, stdout)
	}
	if result.Meta.MeasurementProtocolVersion != 2 || result.Summary.LatencyUnloadedMs <= 0 || len(result.ThroughputSamples) == 0 {
		t.Fatalf("incomplete %s result: %s", direction, stdout)
	}
	if direction == "download" {
		if result.Summary.DownloadMbps <= 0 || result.Summary.LatencyDownloadMs <= 0 || result.Summary.UploadMbps != 0 {
			t.Fatalf("invalid download-only summary: %s", stdout)
		}
	} else if result.Summary.UploadMbps <= 0 || result.Summary.LatencyUploadMs <= 0 || result.Summary.DownloadMbps != 0 {
		t.Fatalf("invalid upload-only summary: %s", stdout)
	}
	if strings.TrimSpace(string(result.PacketLoss)) != "null" {
		t.Fatalf("packet loss should be null when skipped: %s", result.PacketLoss)
	}
}

func decodeResponse(t *testing.T, response *http.Response, wantStatus int, destination any) {
	t.Helper()
	defer response.Body.Close()
	if response.StatusCode != wantStatus {
		body, _ := io.ReadAll(response.Body)
		t.Fatalf("status=%d want=%d body=%q", response.StatusCode, wantStatus, body)
	}
	if err := json.NewDecoder(response.Body).Decode(destination); err != nil {
		t.Fatalf("decode response: %v", err)
	}
}

type zeroReader struct{}

func (zeroReader) Read(buffer []byte) (int, error) {
	clear(buffer)
	return len(buffer), nil
}

func reserveAddress(t *testing.T) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := listener.Addr().String()
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	return address
}

func repositoryRoot(t *testing.T) string {
	t.Helper()
	_, filename, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot locate integration test source")
	}
	root, err := filepath.Abs(filepath.Join(filepath.Dir(filename), "..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	return root
}

func cleanEnvironment() []string {
	result := make([]string, 0, len(os.Environ())+1)
	for _, value := range os.Environ() {
		name, _, _ := strings.Cut(value, "=")
		if strings.HasPrefix(name, "NETSPEEDD_") || name == "NETSPEED_TOKEN" || name == "GOFLAGS" {
			continue
		}
		result = append(result, value)
	}
	return append(result, "GOTOOLCHAIN=local")
}

func readLog(path string) string {
	contents, err := os.ReadFile(path)
	if err != nil {
		return err.Error()
	}
	const maximum = 64 * 1024
	if len(contents) > maximum {
		contents = contents[len(contents)-maximum:]
	}
	return string(contents)
}

func errorAs(err error, target any) bool {
	return errors.As(err, target)
}
