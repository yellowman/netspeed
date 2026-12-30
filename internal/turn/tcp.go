package turn

import (
	"errors"
	"net"
	"sync"
	"time"

	"github.com/yellowman/netspeed/internal/limits"
)

// Pion accepts streams before TURN authentication. Bound open connections
// separately from WebRTC sessions and close accepted streams on shutdown.
type tcpListener struct {
	net.Listener
	slots  *limits.TransferLimiter
	budget *byteTokenBucket
	mu     sync.Mutex
	open   map[*turnConn]struct{}
}

func newTCPListener(address string, budget *byteTokenBucket, maxTotal, maxClient int) (*tcpListener, error) {
	if maxClient <= 0 || maxTotal < maxClient {
		return nil, errors.New("invalid TURN TCP connection limits")
	}
	ln, err := net.Listen("tcp", address)
	if err != nil {
		return nil, err
	}
	return &tcpListener{
		Listener: ln,
		slots:    limits.NewTransferLimiter(maxTotal, maxClient),
		budget:   budget,
		open:     make(map[*turnConn]struct{}),
	}, nil
}

func (l *tcpListener) Accept() (net.Conn, error) {
	for {
		conn, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		host, _, _ := net.SplitHostPort(conn.RemoteAddr().String())
		release, rejection := l.slots.Acquire(host)
		if rejection != limits.TransferAdmitted {
			_ = conn.Close()
			continue
		}
		c := &turnConn{Conn: conn, listener: l, release: release}
		l.mu.Lock()
		if l.open == nil {
			l.mu.Unlock()
			_ = c.Close()
			return nil, net.ErrClosed
		}
		l.open[c] = struct{}{}
		l.mu.Unlock()
		return c, nil
	}
}

func (l *tcpListener) Close() error {
	err := l.Listener.Close()
	l.mu.Lock()
	open := l.open
	l.open = nil
	l.mu.Unlock()
	for c := range open {
		_ = c.Close()
	}
	return err
}

type turnConn struct {
	net.Conn
	listener *tcpListener
	release  func()
}

func (c *turnConn) Close() error {
	c.listener.mu.Lock()
	delete(c.listener.open, c)
	c.listener.mu.Unlock()
	c.release()
	return c.Conn.Close()
}

// Dropping individual bytes would corrupt TURN framing. End the stream
// if either direction exceeds the budget shared with the UDP socket.
func (c *turnConn) Read(p []byte) (int, error) {
	if err := c.SetDeadline(time.Now().Add(30 * time.Second)); err != nil {
		return 0, err
	}
	n, err := c.Conn.Read(p)
	if n > 0 && !c.listener.budget.allow(n) {
		_ = c.Close()
		return 0, errRelayRateLimited
	}
	return n, err
}

func (c *turnConn) Write(p []byte) (int, error) {
	if !c.listener.budget.allow(len(p)) {
		_ = c.Close()
		return 0, errRelayRateLimited
	}
	return c.Conn.Write(p)
}
