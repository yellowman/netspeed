package server

import (
	"context"
	"testing"
	"testing/synctest"
)

func TestTransferLogDrainsAfterBlockedWriter(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var l transferLog
		var records []string
		resume := make(chan struct{})
		l.start(func(line string) {
			<-resume
			records = append(records, line)
		})
		l.record("first")
		synctest.Wait()
		l.record("second")
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		if err := l.drain(ctx); err != context.Canceled {
			t.Fatal(err)
		}
		close(resume)
		if err := l.drain(context.Background()); err != nil {
			t.Fatal(err)
		}
		if len(records) != 2 || records[0] != "first" || records[1] != "second" {
			t.Fatal(records)
		}
	})
}
