package meta

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/oschwald/geoip2-golang/v2"

	"github.com/yellowman/netspeed/internal/clientaddr"
)

func TestGeoIPLookupAddress(t *testing.T) {
	for _, tc := range []struct {
		client, server, estimate string
	}{
		{"10.0.0.9", "192.0.2.5", "192.0.2.5"},
		{"172.31.42.8", "192.0.2.5", "192.0.2.5"},
		{"192.168.1.9", "::ffff:192.0.2.5", "192.0.2.5"},
		{"100.64.0.1", "192.0.2.5", "192.0.2.5"},
		{"fd12::9", "2001:db8::3", "2001:db8::3"},
		{"198.51.100.8", "192.0.2.5", ""},
		{"2001:db8::1", "2001:db8::3", ""},
		{"10.1.1.1", "192.168.0.1", ""},
		{"10.1.1.1", "100.127.255.254", ""},
		{"10.1.1.1", "127.0.0.1", ""},
		{"10.1.1.1", "", ""},
	} {
		t.Run(tc.client+"-"+tc.server, func(t *testing.T) {
			r := httptest.NewRequest("GET", "http://203.0.113.11/meta", nil)
			r.Header.Set("X-Forwarded-Host", "203.0.113.12")
			if tc.server != "" {
				local := &net.TCPAddr{IP: net.ParseIP(tc.server), Port: 8080}
				r = r.WithContext(context.WithValue(r.Context(), http.LocalAddrContextKey, local))
			}
			m := ClientMeta{ClientIP: tc.client}
			want := tc.estimate
			if want == "" {
				want = tc.client
			}
			if ip := lookupAddress(r, &m); ip.String() != want || m.ClientIP != tc.client || m.GeoIPLookupIP != tc.estimate {
				t.Fatalf("key %v, identity %q, estimate %q", ip, m.ClientIP, m.GeoIPLookupIP)
			}
		})
	}
}

func TestGeoIPAfterTrustedProxyResolution(t *testing.T) {
	resolver, err := clientaddr.NewResolver([]string{"10.10.0.0/16"})
	if err != nil {
		t.Fatal(err)
	}
	p := CityGeoIPProvider{clientAddress: resolver}
	r := httptest.NewRequest("GET", "/meta", nil)
	r.RemoteAddr = "10.10.1.2:4567"
	local := &net.TCPAddr{IP: net.ParseIP("192.0.2.5"), Port: 8080}
	r = r.WithContext(context.WithValue(r.Context(), http.LocalAddrContextKey, local))
	r.Header.Set("X-Forwarded-For", "203.0.113.10")
	if m := p.MetaFor(r); m.ClientIP != "203.0.113.10" || m.GeoIPLookupIP != "" {
		t.Fatal("public forwarded client replaced", m)
	}
	r.Header.Set("X-Forwarded-For", "172.20.1.2")
	if m := p.MetaFor(r); m.ClientIP != "172.20.1.2" || m.GeoIPLookupIP != "192.0.2.5" {
		t.Fatal("private forwarded client did not get server estimate", m)
	}
}

func TestGeoIPCityFields(t *testing.T) {
	var record geoip2.City
	var m ClientMeta
	applyCity(&m, &record)
	if m.Latitude != 0 || m.Longitude != 0 || m.City != "" || m.Region != "" {
		t.Fatal("missing GeoIP fields should stay empty")
	}
	record.Country.ISOCode = "US"
	record.City.Names.English = "Redmond"
	record.Subdivisions = []geoip2.CitySubdivision{{Names: geoip2.Names{English: "Oregon"}}}
	record.Postal.Code = "97756"
	record.Location.TimeZone = "America/Los_Angeles"
	lat, lon := 44.27, -121.17
	record.Location.Latitude, record.Location.Longitude = &lat, &lon
	applyCity(&m, &record)
	if m.Country != "US" || m.City != "Redmond" || m.Region != "Oregon" || m.PostalCode != "97756" || m.Latitude != lat || m.Longitude != lon || m.Timezone != "America/Los_Angeles" {
		t.Fatalf("incorrect GeoIP fields: %+v", m)
	}
}
