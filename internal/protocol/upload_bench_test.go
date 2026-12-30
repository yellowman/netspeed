package protocol

import (
	"bytes"
	"io"
	"testing"
)

type countingUpload struct {
	io.Reader
	reads int
}

func (s *countingUpload) Read(p []byte) (int, error) { s.reads++; return s.Reader.Read(p) }
func BenchmarkReadUpload(b *testing.B) {
	payload := make([]byte, 1_000_000)
	var reader bytes.Reader
	source := &countingUpload{Reader: &reader}
	b.ReportAllocs()
	b.SetBytes(int64(len(payload)))
	for b.Loop() {
		reader.Reset(payload)
		if n, err := ReadUpload(source, int64(len(payload)), int64(len(payload))); err != nil || n != int64(len(payload)) {
			b.Fatal(n, err)
		}
	}
	b.ReportMetric(float64(source.reads)/float64(b.N), "reads/op")
}

func TestDiscardBoundedLargeBodies(t *testing.T) {
	for _, n := range []int{8192, 8193, 65536, 65537, 1000001} {
		r := bytes.NewReader(make([]byte, n+8))
		got, err := DiscardBounded(r, int64(n))
		if err != nil || got != int64(n) || r.Len() != 8 {
			t.Fatal(n, got, err, r.Len())
		}
	}
}
