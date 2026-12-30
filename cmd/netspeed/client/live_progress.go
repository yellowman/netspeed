package client

import (
	"sync"
	"time"
)

// liveMbps uses active transfer time, excluding pauses between windows.
// Count the current cumulative bytes once and prorate the oldest window
// needed to cover two seconds. A zero signals progress without a rate.
func liveMbps(previous []ThroughputSample, elapsed time.Duration, bytes int64) float64 {
	const horizon = 2 * time.Second
	total := float64(bytes)
	for i := len(previous) - 1; i >= 0 && elapsed < horizon; i-- {
		sample := &previous[i]
		take := min(sample.Duration, horizon-elapsed)
		total += float64(sample.SizeBytes) * float64(take) / float64(sample.Duration)
		elapsed += take
	}
	if elapsed < time.Second {
		return 0
	}
	return total * 8 / elapsed.Seconds() / 1e6
}

type reading struct {
	stage          string
	current, total int
	value          float64
}

// StreamProgress installs a CLI progress sink. The display can lag or block
// without ever holding a worker up on terminal I/O. Only the newest pending
// reading matters. Call stop after Run to flush it and join the writer.
func (cfg *Config) StreamProgress(render func(string, int, int, float64)) (stop func()) {
	var mu sync.Mutex
	var latest reading
	wake := make(chan struct{}, 1)
	done := make(chan struct{})
	cfg.OnProgress = func(stage string, current, total int, value float64) {
		if stage == "packet-loss" && current != total && current%max(1, total/100) != 0 {
			return
		}
		mu.Lock()
		latest = reading{stage, current, total, value}
		select {
		case wake <- struct{}{}:
		default:
		}
		mu.Unlock()
	}
	cfg.liveWindows = true
	go func() {
		defer close(done)
		for range wake {
			mu.Lock()
			r := latest
			latest = reading{}
			mu.Unlock()
			if r.stage != "" {
				render(r.stage, r.current, r.total, r.value)
			}
		}
	}()
	return func() { close(wake); <-done }
}
