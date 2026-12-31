// Package web contains the browser client shipped in netspeedd.
package web

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"embed"
	"fmt"
	"io/fs"
	"net/http"
	"path"
	"strings"
	"sync"
	"time"
)

// List runtime assets explicitly. Screenshots, tests and sources for the
// Go package should never be exposed by the built-in web server.
//
//go:embed index.html alternate.html phosphor.html favicon.svg img/*.svg css/styles.css
//go:embed fonts/Glass_TTY_VT220.ttf fonts/LICENSE
//go:embed js/layout.js js/charts.js js/http_transport.js js/speedtest.js js/interface.js js/evidence.js js/app.js
var files embed.FS

type asset struct {
	data       []byte
	compressed func() []byte
	tag        string
}

func newAsset(data []byte) asset {
	a := asset{data: data, tag: fmt.Sprintf(`"%x"`, sha256.Sum256(data))}
	// Compress once, only for files a browser actually requests.
	if len(data) > 1024 {
		a.compressed = sync.OnceValue(func() []byte {
			var buf bytes.Buffer
			w, _ := gzip.NewWriterLevel(&buf, gzip.BestSpeed)
			_, _ = w.Write(data)
			_ = w.Close()
			return buf.Bytes()
		})
	}
	return a
}

var assets = sync.OnceValue(func() map[string]asset {
	site := make(map[string]asset)
	err := fs.WalkDir(files, ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := files.ReadFile(name)
		if err != nil {
			return err
		}
		site["/"+name] = newAsset(data)
		return nil
	})
	if err != nil {
		panic(err)
	}
	site["/"] = site["/index.html"]
	return site
})

// ServeHTTP revalidates individual files so upgrading a standalone daemon
// cannot leave a cached page paired with scripts from a previous build.
func ServeHTTP(w http.ResponseWriter, r *http.Request) {
	name := r.URL.Path
	a, ok := assets()[name]
	if !ok {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if name == "/index.html" {
		// Match http.FileServer's canonical URL, including shared results
		// and deployments behind a proxy path prefix.
		location := "./"
		if r.URL.RawQuery != "" {
			location += "?" + r.URL.RawQuery
		}
		w.Header().Set("Location", location)
		w.WriteHeader(http.StatusMovedPermanently)
		return
	}
	if name == "/" {
		name = "/index.html"
	}
	a.serve(w, r, name, contentType(path.Ext(name)))
}

func (a asset) serve(w http.ResponseWriter, r *http.Request, name, kind string) {
	h := w.Header()
	h.Set("Cache-Control", "no-cache")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("ETag", a.tag)
	h.Set("Content-Type", kind)
	data := a.data
	if a.compressed != nil {
		h.Add("Vary", "Accept-Encoding")
		if r.Header.Get("Range") == "" && acceptsGzip(r.Header.Get("Accept-Encoding")) {
			data = a.compressed()
			h.Set("Content-Encoding", "gzip")
			h.Set("ETag", `"gzip-`+a.tag[1:])
		}
	}
	http.ServeContent(w, r, name, time.Time{}, bytes.NewReader(data))
}

func acceptsGzip(value string) bool {
	for token := range strings.SplitSeq(value, ",") {
		if strings.EqualFold(strings.TrimSpace(token), "gzip") {
			return true
		}
	}
	return false
}

func contentType(ext string) string {
	switch ext {
	case ".html":
		return "text/html; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".js":
		return "text/javascript; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	case ".ttf":
		return "font/ttf"
	default:
		return "text/plain; charset=utf-8"
	}
}
