package client

import (
	"context"
	"testing"
	"testing/synctest"
	"time"
)

func TestProgressCoalescesWhileTerminalIsBlocked(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var cfg Config
		var seen []int
		paused := make(chan struct{})
		stop := cfg.StreamProgress(func(_ string, current, total int, value float64) {
			seen = append(seen, current)
			<-paused
		})
		cfg.OnProgress("download", 1, 10000, 1)
		synctest.Wait()
		for i := 2; i <= 10000; i++ {
			cfg.OnProgress("download", i, 10000, float64(i))
		}
		close(paused)
		stop()
		if len(seen) != 2 || seen[0] != 1 || seen[1] != 10000 {
			t.Fatalf("readings %v", seen)
		}
	})
}

func TestWindowPreviewCountsOnlyVerifiedCompletions(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var readings []int64
		a := &windowAggregate{started: time.Now(), preview: func(_ time.Duration, n int64) { readings = append(readings, n) }}
		for i := 0; i < 250; i++ {
			time.Sleep(time.Millisecond)
			if i == 49 {
				a.failure(context.Canceled)
				continue
			}
			a.success(ThroughputSample{SizeBytes: 1000})
		}
		if len(readings) != 2 || readings[0] != 99000 || readings[1] != 199000 {
			t.Fatalf("readings %v", readings)
		}
		if n, requests, _ := a.snapshot(); n != 249000 || requests != 249 {
			t.Fatal(n, requests)
		}
	})
}
