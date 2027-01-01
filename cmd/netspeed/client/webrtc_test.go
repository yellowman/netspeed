package client

import (
	"context"
	"testing"
	"time"
)

func TestReplyCompletion(t *testing.T) {
	ctx := context.Background()
	if got := waitForReplies(ctx, nil, nil, func() bool { return true }, time.Hour, time.Hour); got != "acknowledged" {
		t.Fatal(got)
	}
	missing := func() bool { return false }
	if got := waitForReplies(ctx, nil, nil, missing, 0, time.Hour); got != "quiet" {
		t.Fatal(got)
	}
	if got := waitForReplies(ctx, nil, nil, missing, time.Hour, 0); got != "deadline" {
		t.Fatal(got)
	}
	failed := make(chan struct{})
	close(failed)
	if got := waitForReplies(ctx, nil, failed, missing, time.Hour, time.Hour); got != "interrupted" {
		t.Fatal(got)
	}
	progress := make(chan struct{}, 1)
	progress <- struct{}{}
	checks := 0
	if got := waitForReplies(ctx, progress, nil, func() bool { checks++; return checks == 2 }, time.Hour, time.Second); got != "acknowledged" {
		t.Fatal(got)
	}
}

func TestProbeFeedback(t *testing.T) {
	var f probeFeedback
	start := time.Unix(1, 0)
	ms := time.Millisecond
	if !f.deadline(1000).IsZero() {
		t.Fatal("silence changed cadence")
	}
	f.observe(0, start, start.Add(800*ms))
	f.observe(10, start.Add(100*ms), start.Add(900*ms))
	if !f.deadline(200).IsZero() {
		t.Fatal("steady 800 ms RTT changed cadence")
	}
	f.observe(20, start.Add(200*ms), start.Add(1500*ms))
	if !f.deadline(132).IsZero() {
		t.Fatal("room in flight should allow submission")
	}
	if want := start.Add(2500 * ms); f.deadline(133) != want {
		t.Fatalf("queue deadline = %v, want %v", f.deadline(133), want)
	}
	f.observe(1, start, start.Add(2*time.Second))
	if f.through != 21 || f.advanced != start.Add(1500*ms) {
		t.Fatal("old reply changed feedback")
	}
	f.observe(60, start.Add(600*ms), start.Add(2100*ms))
	if !f.deadline(133).IsZero() {
		t.Fatal("newer echo should release credit across a gap")
	}
}

func TestProbeBuffer(t *testing.T) {
	progress := make(chan struct{}, 1)
	var pacing ProbePacing
	amount := uint64(probeHighWater)
	sample := func() uint64 {
		before := amount
		amount = 0
		return before
	}
	progress <- struct{}{}
	if got := waitForSendBuffer(context.Background(), progress, nil, sample, &pacing, time.Hour); got != "" || pacing.BufferWaits != 1 {
		t.Fatalf("drain did not resume sending: %s %+v", got, pacing)
	}
	for _, size := range []uint64{probeHighWater, probeBufferLimit} {
		if got := waitForSendBuffer(context.Background(), nil, nil, func() uint64 { return size }, &pacing, 0); got != "backlog" {
			t.Fatalf("stuck queue: %s", got)
		}
	}
	if pacing.BufferWaits != 2 {
		t.Fatal("must stop immediately at the hard limit")
	}
}
