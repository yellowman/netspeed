package client

import (
	"context"
	"math"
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
			a.success(ThroughputSample{SizeBytes: 1000}, time.Now())
		}
		if len(readings) != 2 || readings[0] != 99000 || readings[1] != 199000 {
			t.Fatalf("readings %v", readings)
		}
		if n, requests, _ := a.snapshot(); n != 249000 || requests != 249 {
			t.Fatal(n, requests)
		}
	})
}

func TestLiveThroughput(t *testing.T) {
	windows := []ThroughputSample{
		{SizeBytes: 150_000_000, Duration: 1500 * time.Millisecond}, // 800 Mbps
		{SizeBytes: 80_000_000, Duration: 1600 * time.Millisecond},  // 400 Mbps
	}
	for _, tc := range []struct {
		count     int
		ms, bytes int64
		want      float64
	}{
		{0, 999, 100_000_000, 0},
		{0, 1000, 100_000_000, 800},
		{1, 100, 5_000_000, 775},
		{1, 1000, 50_000_000, 600},
		{2, 0, 0, 480},
		{2, 200, 10_000_000, 440},
		{2, 2500, 125_000_000, 400},
	} {
		got := liveMbps(windows[:tc.count], time.Duration(tc.ms)*time.Millisecond, tc.bytes)
		if math.Abs(got-tc.want) > 1e-6 || math.IsNaN(got) {
			t.Errorf("after %d windows at %dms: got %f Mbps, want %f", tc.count, tc.ms, got, tc.want)
		}
	}
}

func TestUploadPreviewUsesReceiverCounterOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var readings []int64
		a := windowAggregate{started: time.Now(), concurrentUploads: 4, preview: func(_ time.Duration, n int64) { readings = append(readings, n) }}
		for _, snapshot := range []int64{3800, 2700, 4000, 4000, 0, 100000} {
			time.Sleep(110 * time.Millisecond)
			a.success(ThroughputSample{SizeBytes: 1000, windowReadBytes: snapshot}, time.Now())
		}
		if len(readings) != 2 || readings[0] != 3800 || readings[1] != 4000 {
			t.Fatalf("preview %v", readings)
		}
		if n, requests, _ := a.snapshot(); n != 6000 || requests != 6 {
			t.Fatal(n, requests)
		}
	})
}
