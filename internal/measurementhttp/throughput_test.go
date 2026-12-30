package measurementhttp

import (
	"bytes"
	"encoding/binary"
	"net/http/httptest"
	"testing"
)

func BenchmarkDownloadOptions(b *testing.B) {
	req := httptest.NewRequest("GET", "/__down?bytes=1000000&payload=random&framing=chunked&flush=false&chunkBytes=65536&measId=123&profile=window-1&run=5", nil)
	b.ReportAllocs()
	for b.Loop() {
		opts, err := ParseDownload(req, 1000000)
		if err != nil || opts.Bytes != 1000000 {
			b.Fatal(opts, err)
		}
	}
}

func TestConflictingNormalizedDiscriminators(t *testing.T) {
	for _, q := range []string{"payload=---&payload=random", "framing=chunked&framing=_"} {
		req := httptest.NewRequest("GET", "/__down?bytes=1&"+q, nil)
		if _, err := ParseDownload(req, 100); err == nil {
			t.Fatalf("accepted %q", q)
		}
	}
}

func BenchmarkRandomFill(b *testing.B) {
	var generator splitMix64
	buf := make([]byte, DefaultChunkBytes)
	b.SetBytes(int64(len(buf)))
	for b.Loop() {
		generator.fill(buf)
	}
}

func TestRandomFillMatchesScalar(t *testing.T) {
	for _, size := range []int{0, 1, 7, 8, 9, 31, 32, 33, 39, 40, 63, 64, 65, DefaultChunkBytes, MaxChunkBytes - 1} {
		got, want := make([]byte, size), make([]byte, size)
		g, ref := splitMix64{state: 17}, splitMix64{state: 17}
		g.fill(got)
		for i := 0; i < size; i += 8 {
			var word [8]byte
			binary.LittleEndian.PutUint64(word[:], ref.next())
			copy(want[i:], word[:])
		}
		if !bytes.Equal(got, want) || g.state != ref.state {
			t.Fatalf("size %d altered byte stream or state", size)
		}
	}
}
