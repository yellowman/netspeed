package web

import (
	"bytes"
	"encoding/xml"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
)

// Handler serves a single site. A custom logo replaces the entire wordmark
// on the two graphical pages without exposing its local filename.
func Handler(dir, logoFile string) (http.Handler, error) {
	var site http.Handler = http.HandlerFunc(ServeHTTP)
	if dir != "" {
		site = http.FileServer(http.Dir(dir))
	}
	if logoFile == "" {
		return site, nil
	}
	logo, err := os.ReadFile(logoFile)
	if err != nil {
		return nil, fmt.Errorf("read logo: %w", err)
	}
	kind := http.DetectContentType(logo)
	switch kind {
	case "image/png", "image/jpeg", "image/webp", "image/gif":
	default:
		var svg struct {
			XMLName xml.Name `xml:"svg"`
		}
		if err := xml.Unmarshal(logo, &svg); err != nil {
			return nil, fmt.Errorf("invalid logo %q: expected PNG, JPEG, WebP, GIF or SVG", logoFile)
		}
		kind = "image/svg+xml"
	}
	image := newAsset(logo)
	if kind != "image/svg+xml" {
		image.compressed = nil
	}
	// Mark the two graphical pages before the browser builds the navigation.
	branded := func(page []byte) asset {
		return newAsset(bytes.Replace(page, []byte("<body "), []byte("<body data-custom-logo "), 1))
	}
	var pages map[string]asset
	if dir == "" {
		pages = map[string]asset{
			"/":               branded(assets()["/"].data),
			"/alternate.html": branded(assets()["/alternate.html"].data),
		}
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Path
		if path != "/img/site-logo" && path != "/" && path != "/alternate.html" {
			site.ServeHTTP(w, r)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if path == "/img/site-logo" {
			w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:")
			image.serve(w, r, "site-logo", kind)
			return
		}
		name := "index.html"
		if path == "/alternate.html" {
			name = "alternate.html"
		}
		page := pages[path]
		if dir != "" {
			// Directory overrides pick up edits on reload.
			doc, err := os.ReadFile(filepath.Join(dir, name))
			if err != nil {
				site.ServeHTTP(w, r)
				return
			}
			page = branded(doc)
		}
		page.serve(w, r, name, "text/html; charset=utf-8")
	}), nil
}
