package server

import (
	"encoding/hex"
	"io"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/yellowman/netspeed/internal/measurementclock"
)

// The random identifier is fresh per window, including on repeat tests behind
// the same NAT. Keep the counter across gaps between one POST and the next.
// No request bodies, sockets or per-request histories live in the registry.
const maxUploadWindows = 4096
const uploadWindowIdle = 10 * time.Second

type uploadWindows struct {
	mu      sync.Mutex
	entries map[windowKey]*uploadWindow
}

type windowKey struct {
	client string
	id     [16]byte
}

type uploadWindow struct {
	read    atomic.Int64
	invalid atomic.Bool
	start   time.Time
	// Protected by uploadWindows.mu
	active int
	last   time.Time
}

func (ws *uploadWindows) join(client, id string) *uploadWindow {
	key := windowKey{client: client}
	if len(id) != 2*len(key.id) {
		return nil
	}
	if _, err := hex.Decode(key.id[:], []byte(id)); err != nil {
		return nil
	}
	ws.mu.Lock()
	defer ws.mu.Unlock()
	w := ws.entries[key]
	if w == nil {
		if len(ws.entries) >= maxUploadWindows {
			return nil
		}
		if ws.entries == nil {
			ws.entries = make(map[windowKey]*uploadWindow)
		}
		w = &uploadWindow{start: measurementclock.Now()}
		ws.entries[key] = w
		time.AfterFunc(uploadWindowIdle, func() { ws.expire(key) })
	}
	w.active++
	return w
}

func (ws *uploadWindows) expire(key windowKey) {
	ws.mu.Lock()
	defer ws.mu.Unlock()
	w := ws.entries[key]
	if w.active != 0 || time.Since(w.last) < uploadWindowIdle {
		time.AfterFunc(uploadWindowIdle, func() { ws.expire(key) })
		return
	}
	delete(ws.entries, key)
}

func (ws *uploadWindows) leave(w *uploadWindow, verified bool) {
	if !verified {
		w.invalid.Store(true)
	}
	ws.mu.Lock()
	w.active--
	w.last = time.Now()
	ws.mu.Unlock()
}

// Positions on the receiver's monotonic clock. The longest gap includes
// time between calls to Read, which can indicate local scheduling delays.
type receiverTiming struct {
	WindowOffsetUs *int64      `json:"windowOffsetUs,omitempty"`
	Reads          int         `json:"reads"`
	FirstByteUs    int64       `json:"firstByteUs"`
	LastByteUs     int64       `json:"lastByteUs"`
	MaxGapUs       int64       `json:"maxGapUs"`
	GapStartUs     int64       `json:"gapStartUs"`
	GapAfterBytes  int64       `json:"gapAfterBytes"`
	GapInReadUs    int64       `json:"gapInReadUs"`
	Progress       []readPoint `json:"progress,omitempty"`
	Truncated      bool        `json:"truncated,omitempty"`
	TCP            tcpEvidence `json:"tcp"`
}

type readPoint struct {
	ElapsedUs int64 `json:"elapsedUs"`
	Bytes     int64 `json:"bytes"`
}

type uploadReader struct {
	request *http.Request
	body    io.Reader
	window  *uploadWindow
	start   time.Time
	total   int64
	timing  *receiverTiming
}

func (r *uploadReader) Read(p []byte) (int, error) {
	var before time.Time
	if r.timing != nil {
		before = measurementclock.Now()
	}
	n, err := r.body.Read(p)
	if n > 0 {
		if r.window != nil {
			r.window.read.Add(int64(n))
		}
		if r.timing != nil {
			after := measurementclock.Since(r.start).Microseconds()
			gap := after - r.timing.LastByteUs
			if gap >= 50000 && gap > r.timing.MaxGapUs {
				// Only sample on a new longest stall, never on every read.
				r.timing.TCP.AtGapEnd = nil
				if sample := sampleTCP(r.request); sample != nil {
					r.timing.TCP.AtGapEnd = &sample.gauges
				}
			}
			r.timing.observe(before.Sub(r.start).Microseconds(), after, r.total, n)
			r.total += int64(n)
		}
	}
	return n, err
}

func (t *receiverTiming) observe(before, after, total int64, n int) {
	if t.Reads == 0 {
		t.FirstByteUs = after
	}
	t.Reads++
	if gap := after - t.LastByteUs; gap > t.MaxGapUs {
		t.MaxGapUs = gap
		t.GapStartUs = t.LastByteUs
		t.GapAfterBytes = total
		t.GapInReadUs = after - before
	}
	t.LastByteUs = after
	// Event-driven checkpoints. A stalled read produces a visible hole.
	var prev int64
	if k := len(t.Progress); k > 0 {
		prev = t.Progress[k-1].ElapsedUs
	}
	if after-prev >= 50000 {
		if len(t.Progress) < 48 {
			t.Progress = append(t.Progress, readPoint{after, total + int64(n)})
		} else {
			t.Truncated = true
		}
	}
}
