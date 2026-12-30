package server

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/yellowman/netspeed/internal/protocol"
)

const testWindowID = "0123456789abcdef0123456789abcdef"

type observedReceipt struct {
	protocol.UploadReceipt
	Receiver *receiverTiming `json:"receiver"`
}

func readReceipt(t *testing.T, rec *httptest.ResponseRecorder) observedReceipt {
	t.Helper()
	var got observedReceipt
	if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &got) != nil || !got.OK {
		t.Fatalf("HTTP %d: %s", rec.Code, rec.Body)
	}
	return got
}

// Reproduce one receipt arriving while all three other workers are midway
// through their bodies. The next request on the same client starts afresh.
func TestPartialUploadProgress(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := measurementTestServer(1024)
		url := "/__up?bytes=8&uploadTiming=1&uploadWindow=" + testWindowID
		var recs [3]*httptest.ResponseRecorder
		var writers [3]*io.PipeWriter
		for i := range recs {
			reader, writer := io.Pipe()
			writers[i] = writer
			rec := httptest.NewRecorder()
			recs[i] = rec
			req := httptest.NewRequest("POST", url, reader)
			go s.handleUp(rec, req)
			if _, err := io.WriteString(writer, "abcd"); err != nil {
				t.Fatal(err)
			}
		}
		synctest.Wait()
		post := func(path, addr string) observedReceipt {
			req := httptest.NewRequest("POST", path, strings.NewReader("12345678"))
			if addr != "" {
				req.RemoteAddr = addr
			}
			rec := httptest.NewRecorder()
			s.handleUp(rec, req)
			return readReceipt(t, rec)
		}
		first := post(url, "")
		if first.AcceptedBytes != 8 || first.WindowReadBytes != 20 {
			t.Fatalf("first receipt %+v", first)
		}
		for _, got := range []observedReceipt{
			post(strings.Replace(url, testWindowID, strings.Repeat("1", 32), 1), ""),
			post(url, "192.0.2.55:1234"),
		} {
			if got.WindowReadBytes != 8 {
				t.Fatal("mixed independent uploads", got)
			}
		}
		time.Sleep(1300 * time.Millisecond)
		for i, w := range writers {
			if _, err := io.WriteString(w, "efgh"); err != nil {
				t.Fatal(err)
			}
			w.Close()
			synctest.Wait()
			got := readReceipt(t, recs[i])
			if got.AcceptedBytes != 8 || got.WindowReadBytes != int64(24+4*i) {
				t.Fatal(got)
			}
			r := got.Receiver
			if r == nil || r.WindowOffsetUs == nil || r.Reads != 2 || r.TCP.Available {
				t.Fatalf("bad receiver timing %+v", r)
			}
			// Windows uses QPC, which does not advance with synctest's clock.
			if runtime.GOOS != "windows" && (r.GapAfterBytes != 4 || r.MaxGapUs != 1300000 || r.GapInReadUs != 1300000) {
				t.Fatalf("bad stall diagnostics %+v", r)
			}
		}
		if got := post("/__up?bytes=8", ""); got.WindowReadBytes != 0 || got.Receiver != nil {
			t.Fatal("legacy receipt changed", got)
		}
		time.Sleep(2*uploadWindowIdle + time.Second)
		synctest.Wait()
		if len(s.uploadWindows.entries) != 0 {
			t.Fatal("expired window retained")
		}
	})
}

func TestFailedUploadDisablesPartialProgress(t *testing.T) {
	s := measurementTestServer(1024)
	url := "/__up?uploadWindow=" + testWindowID
	rec := httptest.NewRecorder()
	req := httptest.NewRequest("POST", url, strings.NewReader("incomplete"))
	req.ContentLength = 500
	s.handleUp(rec, req)
	if rec.Code == 200 {
		t.Fatal("accepted truncated body")
	}
	rec = httptest.NewRecorder()
	s.handleUp(rec, httptest.NewRequest("POST", url, strings.NewReader("next")))
	if got := readReceipt(t, rec); got.WindowReadBytes != 0 || got.AcceptedBytes != 4 {
		t.Fatal(got)
	}
}

func TestReceiverGap(t *testing.T) {
	var r receiverTiming
	r.observe(0, 1000, 0, 4)
	r.observe(1100, 1301000, 4, 4)
	r.observe(1302000, 1303000, 8, 4)
	if r.MaxGapUs != 1300000 || r.GapAfterBytes != 4 || r.GapInReadUs != 1299900 || r.GapStartUs != 1000 || r.FirstByteUs != 1000 || r.LastByteUs != 1303000 {
		t.Fatal(r)
	}
}

func TestReceiverCheckpointsBounded(t *testing.T) {
	var r receiverTiming
	for i := int64(1); i <= 60; i++ {
		r.observe(i*100000-1000, i*100000, i-1, 1)
	}
	if r.MaxGapUs != 100000 || r.GapInReadUs != 1000 || len(r.Progress) != 48 || !r.Truncated || r.LastByteUs != 6000000 || r.Reads != 60 {
		t.Fatal(r)
	}
}

func TestUploadSocketStats(t *testing.T) {
	for _, tls := range []bool{false, true} {
		s := measurementTestServer(1 << 20)
		ts := httptest.NewUnstartedServer(http.HandlerFunc(s.handleUp))
		ts.Config.ConnContext = withUploadConn
		if tls {
			ts.EnableHTTP2 = true
			ts.StartTLS()
		} else {
			ts.Start()
		}
		defer ts.Close()
		res, err := ts.Client().Post(ts.URL+"/__up?uploadTiming=1", "application/octet-stream", strings.NewReader(strings.Repeat("a", 128<<10)))
		if err != nil {
			t.Fatal(err)
		}
		var got observedReceipt
		err = json.NewDecoder(res.Body).Decode(&got)
		res.Body.Close()
		if err != nil || got.Receiver == nil || got.Receiver.TCP.Protocol != res.Proto || got.AcceptedBytes != 128<<10 {
			t.Fatalf("bad socket receipt %+v %v", got, err)
		}
		tcp := got.Receiver.TCP
		if tcp.OS == "linux" && (!tcp.Available || tcp.Start == nil || tcp.End == nil || tcp.Delta == nil || tcp.Delta.BytesReceived == nil) {
			t.Fatalf("missing TCP_INFO on %s: %+v", res.Proto, tcp)
		}
	}
}
