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
