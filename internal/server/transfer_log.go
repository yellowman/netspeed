package server

import (
	"context"
	"log"
	"sync"
)

// Successful measurements can arrive in bursts. Keep terminal or disk I/O
// off the HTTP worker and use synchronous logging on overflow. Never discard
// records or queue references to response writers, requests, or body buffers.
type transferLog struct {
	mu    sync.Mutex
	lines chan string
	done  chan struct{}
}

func (l *transferLog) start(write func(string)) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.done != nil {
		return
	}
	lines := make(chan string, 256)
	l.lines = lines
	l.done = make(chan struct{})
	go func() {
		defer close(l.done)
		for line := range lines {
			write(line)
		}
	}()
}

func (l *transferLog) record(line string) {
	// A peer-supplied measurement ID can be large. Bound queued data to 1 MiB.
	if len(line) > 4096 {
		log.Print(line)
		return
	}
	l.mu.Lock()
	select {
	case l.lines <- line:
		l.mu.Unlock()
	default:
		l.mu.Unlock()
		log.Print(line)
	}
}

func (l *transferLog) stop() <-chan struct{} {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.lines != nil {
		close(l.lines)
		l.lines = nil
	} else if l.done == nil {
		l.done = make(chan struct{})
		close(l.done)
	}
	return l.done
}

func (l *transferLog) drain(ctx context.Context) error {
	select {
	case <-l.stop():
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
