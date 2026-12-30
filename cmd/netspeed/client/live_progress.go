package client

import "sync"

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
