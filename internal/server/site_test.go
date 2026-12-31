package server

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/yellowman/netspeed/internal/config"
)

func TestStandaloneSite(t *testing.T) {
	for _, override := range []bool{false, true} {
		cfg := config.Default()
		if override {
			cfg.WebDir = t.TempDir()
			for _, name := range []string{"index.html", "metrics"} {
				if err := os.WriteFile(filepath.Join(cfg.WebDir, name), []byte("custom"), 0600); err != nil {
					t.Fatal(err)
				}
			}
		}
		s, err := New(cfg)
		if err != nil {
			t.Fatal(err)
		}
		defer s.Close()
		get := func(path string) *httptest.ResponseRecorder {
			rec := httptest.NewRecorder()
			s.httpServer.Handler.ServeHTTP(rec, httptest.NewRequest("GET", path, nil))
			return rec
		}
		for _, path := range []string{"/metrics", "/api/unknown", "/cdn-cgi/unknown", "/site.go", "/img/site-logo", "/screenshots/standard.png", "/js/interface_contract.test.js"} {
			if r := get(path); r.Code != 404 {
				t.Fatalf("unexpected %s status %d", path, r.Code)
			}
		}
		if redirect := get("/index.html?r=abc%2Fdef"); redirect.Code != 301 || redirect.Header().Get("Location") != "./?r=abc%2Fdef" {
			t.Fatal("canonical URL lost the shared result", redirect.Code, redirect.Header())
		}
		r := get("/")
		if r.Code != 200 {
			t.Fatal(r.Code)
		}
		if r.Header().Get("Cross-Origin-Opener-Policy") != "same-origin" || r.Header().Get("Cross-Origin-Embedder-Policy") != "require-corp" {
			t.Fatal("missing clock isolation headers", r.Header())
		}
		if override {
			if r.Body.String() != "custom" || get("/phosphor.html").Code != 404 {
				t.Fatal("directory override mixed with embedded files")
			}
			continue
		}
		if !strings.Contains(r.Body.String(), `data-interface="standard"`) {
			t.Fatal("wrong default page")
		}
		for path, kind := range map[string]string{"/alternate.html": "text/html", "/phosphor.html": "text/html", "/css/styles.css": "text/css", "/js/speedtest.js": "text/javascript", "/fonts/Glass_TTY_VT220.ttf": "font/ttf", "/img/logo.svg": "image/svg+xml", "/favicon.svg": "image/svg+xml", "/img/world.svg": "image/svg+xml"} {
			r := get(path)
			if r.Code != 200 || !strings.HasPrefix(r.Header().Get("Content-Type"), kind) || r.Body.Len() == 0 {
				t.Fatal(path, r.Code, r.Header())
			}
			if html := kind == "text/html"; (r.Header().Get("Cross-Origin-Opener-Policy") == "same-origin") != html || (r.Header().Get("Cross-Origin-Embedder-Policy") == "require-corp") != html {
				t.Fatal("isolation must apply only to UI documents", path)
			}
		}
		check := func(encoding, tag string) *httptest.ResponseRecorder {
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "/js/app.js", nil)
			req.Header.Set("Accept-Encoding", encoding)
			req.Header.Set("If-None-Match", tag)
			s.httpServer.Handler.ServeHTTP(rec, req)
			return rec
		}
		raw := check("gzip;q=0", "")
		tag := raw.Header().Get("ETag")
		if tag == "" || check("", tag).Code != 304 || raw.Header().Get("Content-Encoding") != "" {
			t.Fatal("invalid identity validator")
		}
		compressed := check("br, gzip", tag)
		if compressed.Code != 200 || compressed.Header().Get("Content-Encoding") != "gzip" || check("gzip", compressed.Header().Get("ETag")).Code != 304 {
			t.Fatal("gzip validator mismatch")
		}
		z, err := gzip.NewReader(compressed.Body)
		if err != nil {
			t.Fatal(err)
		}
		got, err := io.ReadAll(z)
		z.Close()
		if err != nil || !bytes.Equal(got, raw.Body.Bytes()) {
			t.Fatal("compressed asset mismatch", err)
		}
	}
}

func TestMetaAdvertisesTurnConfiguration(t *testing.T) {
	for _, tc := range []struct {
		servers []string
		secret  string
		enabled bool
	}{
		{nil, "", false}, {[]string{"stun:localhost:3478"}, "", false},
		{[]string{"turn:localhost:3478"}, "", false},
		{[]string{"stun:localhost:3478", "turn:localhost:3478"}, "test", true},
		{[]string{"turns:example.test:5349"}, "test", true},
	} {
		s := measurementTestServer(1000000)
		s.cfg.TurnServers, s.cfg.TurnSecret = tc.servers, tc.secret
		rec := httptest.NewRecorder()
		s.handleMeta(rec, httptest.NewRequest("GET", "/meta", nil))
		var m struct {
			Configured *bool `json:"turnRelayConfigured"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &m); err != nil || m.Configured == nil || *m.Configured != tc.enabled {
			t.Fatal(tc.servers, err, rec.Body.String())
		}
	}
}

func TestSiteLogo(t *testing.T) {
	const logo = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="24"><text y="20">ISP</text></svg>`
	for _, mode := range []string{"embedded", "directory"} {
		t.Run(mode, func(t *testing.T) {
			cfg := config.Default()
			cfg.LogoFile = filepath.Join(t.TempDir(), "private-file.svg")
			if err := os.WriteFile(cfg.LogoFile, []byte(logo), 0600); err != nil {
				t.Fatal(err)
			}
			if mode == "directory" {
				cfg.WebDir = t.TempDir()
				for _, name := range []string{"index.html", "alternate.html", "phosphor.html"} {
					if err := os.WriteFile(filepath.Join(cfg.WebDir, name), []byte(`<body class="from-disk">`+name), 0600); err != nil {
						t.Fatal(err)
					}
				}
			}
			s, err := New(cfg)
			if err != nil {
				t.Fatal(err)
			}
			defer s.Close()
			if err := os.Remove(cfg.LogoFile); err != nil {
				t.Fatal(err)
			}
			request := func(method, path, tag string) *httptest.ResponseRecorder {
				rec := httptest.NewRecorder()
				req := httptest.NewRequest(method, path, nil)
				req.Header.Set("If-None-Match", tag)
				s.httpServer.Handler.ServeHTTP(rec, req)
				return rec
			}
			for _, path := range []string{"/?r=abc", "/alternate.html", "/phosphor.html"} {
				r := request("GET", path, "")
				html := r.Body.String()
				if r.Code != 200 || strings.Contains(html, "data-custom-logo") != (path != "/phosphor.html") ||
					strings.Contains(html, "private-file") || strings.Contains(html, "from-disk") != (mode == "directory") {
					t.Fatal(path, r.Code, html)
				}
			}
			const url = "/img/site-logo"
			r := request("GET", url, "")
			if r.Code != 200 || r.Body.String() != logo || r.Header().Get("Content-Type") != "image/svg+xml" ||
				r.Header().Get("Content-Security-Policy") == "" || r.Header().Get("X-Content-Type-Options") != "nosniff" {
				t.Fatal(r.Code, r.Header())
			}
			tag := r.Header().Get("ETag")
			if tag == "" || request("GET", url, tag).Code != 304 || request("POST", url, "").Code != 405 {
				t.Fatal("invalid conditional response or method handling")
			}
			if head := request("HEAD", url, ""); head.Code != 200 || head.Body.Len() != 0 || head.Header().Get("ETag") != tag {
				t.Fatal(head.Code, head.Header())
			}
		})
	}
}

func TestInvalidSiteLogo(t *testing.T) {
	cfg := config.Default()
	cfg.LogoFile = filepath.Join(t.TempDir(), "site.png")
	for _, want := range []string{"read logo", "invalid logo"} {
		if s, err := New(cfg); err == nil {
			s.Close()
			t.Fatal("accepted unusable logo")
		} else if !strings.Contains(err.Error(), want) {
			t.Fatal(err)
		}
		if err := os.WriteFile(cfg.LogoFile, []byte("<html>not an image</html>"), 0600); err != nil {
			t.Fatal(err)
		}
	}
}
