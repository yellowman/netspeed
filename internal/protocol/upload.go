package protocol

import (
	"errors"
	"fmt"
	"io"
	"math"
	"sync"
)

var (
	// ErrUploadTooLarge means the request body exceeded the negotiated transfer ceiling.
	ErrUploadTooLarge = errors.New("upload exceeds maximum allowed")
	// ErrUploadLengthMismatch means a request with a known Content-Length ended early.
	ErrUploadLengthMismatch = errors.New("upload body length mismatch")
)

var transferBuffers = sync.Pool{New: func() any { return new([64 << 10]byte) }}

// Expose only Write. io.Discard.ReadFrom would ignore the supplied buffer.
var discardWriter io.Writer = struct{ io.Writer }{io.Discard}

// DiscardBounded consumes up to limit bytes, preserving the extra byte
// callers use to detect overlong bodies. Read may return smaller blocks.
func DiscardBounded(r io.Reader, limit int64) (int64, error) {
	bounded := io.LimitReader(r, limit)
	if limit <= 8192 {
		return io.Copy(io.Discard, bounded)
	}
	buf := transferBuffers.Get().(*[64 << 10]byte)
	defer transferBuffers.Put(buf)
	return io.CopyBuffer(discardWriter, bounded, buf[:])
}

// ReadUpload consumes an upload body while proving that it is complete and no
// larger than maxBytes. It reads at most maxBytes+1 bytes, so an unknown-length
// request cannot be silently truncated into a successful measurement.
func ReadUpload(r io.Reader, contentLength, maxBytes int64) (int64, error) {
	if maxBytes < 0 {
		return 0, fmt.Errorf("invalid upload limit %d", maxBytes)
	}
	if contentLength > maxBytes {
		return 0, ErrUploadTooLarge
	}

	limit := maxBytes
	if maxBytes < math.MaxInt64 {
		limit++
	}

	n, err := DiscardBounded(r, limit)
	if err != nil {
		return n, fmt.Errorf("read upload body: %w", err)
	}
	if n > maxBytes {
		return n, ErrUploadTooLarge
	}
	if contentLength >= 0 && n != contentLength {
		return n, fmt.Errorf("%w: received %d bytes; expected %d", ErrUploadLengthMismatch, n, contentLength)
	}
	return n, nil
}
