// netspeedd is a Go-based speedtest backend that emulates the public API surface
// used by speed.cloudflare.com.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/yellowman/netspeed/internal/buildinfo"
	"github.com/yellowman/netspeed/internal/config"
	"github.com/yellowman/netspeed/internal/server"
	turnserver "github.com/yellowman/netspeed/internal/turn"
)

func main() {
	defaults := config.Default()
	var (
		listenAddr         = flag.String("listen", "", "Listen address (default :8080)")
		tlsCert            = flag.String("tls-cert", "", "TLS certificate file path; requires --tls-key")
		tlsKey             = flag.String("tls-key", "", "TLS key file path; requires --tls-cert")
		maxBytes           = flag.Int64("max-bytes", 0, "Maximum bytes for one download/upload")
		readHeaderTimeout  = flag.Duration("read-header-timeout", 0, "Maximum time to read request headers")
		controlTimeout     = flag.Duration("control-timeout", 0, "Lifetime for metadata, signaling, metrics, and static-file requests")
		transferTimeout    = flag.Duration("transfer-timeout", 0, "Lifetime for one download/upload measurement request")
		idleTimeout        = flag.Duration("idle-timeout", 0, "HTTP keep-alive idle timeout")
		locationsFile      = flag.String("locations", "", "Path to locations JSON file")
		geoipASNDB         = flag.String("geoip-asn-db", "", "Path to MaxMind GeoLite2/GeoIP2 ASN database")
		geoipCityDB        = flag.String("geoip-city-db", "", "Path to MaxMind GeoLite2/GeoIP2 City database")
		geoipLegacyDB      = flag.String("geoip-db", "", "Deprecated alias for --geoip-asn-db")
		hostname           = flag.String("hostname", "", "Hostname returned by /meta")
		colo               = flag.String("colo", "", "Server colo/datacenter IATA code")
		trustProxy         = flag.Bool("trust-proxy", false, "Honor forwarding headers only from --trusted-proxies (deprecated enable flag)")
		trustedProxies     = flag.String("trusted-proxies", "", "Trusted proxy CIDRs (comma-separated)")
		enableCORS         = flag.Bool("cors", true, "Enable CORS headers")
		corsOrigins        = flag.String("cors-origins", "*", "Allowed browser origins (comma-separated)")
		corsCredentials    = flag.Bool("cors-credentials", false, "Allow credentialed CORS; explicit origins are required")
		serverTiming       = flag.Bool("server-timing", true, "Enable Server-Timing headers")
		maxTransfers       = flag.Int("max-transfers", 0, "Global active measurement-transfer limit")
		maxClientTransfers = flag.Int("max-client-transfers", 0, "Active transfer limit per client")
		quotaBytes         = flag.Int64("client-quota-bytes", -1, "Per-client byte quota per window; 0 disables")
		quotaWindow        = flag.Duration("client-quota-window", 0, "Per-client byte quota window")
		maxSessions        = flag.Int("max-webrtc-sessions", 0, "Global active WebRTC session limit")
		maxClientSessions  = flag.Int("max-client-webrtc-sessions", 0, "Active WebRTC session limit per client")
		offerRate          = flag.Int("webrtc-offers-per-minute", -1, "WebRTC offer rate per client; 0 disables")
		offerBurst         = flag.Int("webrtc-offer-burst", 0, "WebRTC offer token-bucket burst")
		credentialRate     = flag.Int("turn-credentials-per-minute", -1, "TURN credential rate per client; 0 disables")
		credentialBurst    = flag.Int("turn-credential-burst", 0, "TURN credential token-bucket burst")
		maxOfferBody       = flag.Int64("max-offer-body", 0, "Maximum WebRTC offer JSON body bytes")
		maxReportBody      = flag.Int64("max-report-body", 0, "Maximum packet report JSON body bytes")
		accessToken        = flag.String("access-token", "", "Shared bearer token (prefer NETSPEEDD_ACCESS_TOKEN)")
		metricsToken       = flag.String("metrics-token", "", "Bearer token for /metrics (prefer environment)")
		enableMetrics      = flag.Bool("metrics", false, "Enable authenticated Prometheus /metrics endpoint")
		turnSecret         = flag.String("turn-secret", "", "TURN shared secret")
		turnServers        = flag.String("turn-servers", "", "External STUN/TURN URLs (comma-separated)")
		turnRealm          = flag.String("turn-realm", "", "TURN realm")
		embeddedTurn       = flag.Bool("embedded-turn", defaults.EmbeddedTurn, "Use embedded TURN unless external ICE servers are configured")
		embeddedTurnTCP    = flag.Bool("embedded-turn-tcp", defaults.EmbeddedTurnTCP, "Also accept browser TURN over TCP on the embedded TURN port")
		embeddedTurnAddr   = flag.String("embedded-turn-addr", "", "Embedded TURN listen address (default explicit HTTP listen IP or 127.0.0.1, port 3478)")
		embeddedTurnIP     = flag.String("embedded-turn-ip", "", "Advertised relay IP for a custom non-loopback TURN listener")
		embeddedTurnMbps   = flag.Int64("embedded-turn-max-mbps", 0, "Embedded TURN combined rate ceiling")
		logoFile           = flag.String("logo", "", "Logo image file replacing the NetSpeed wordmark on Standard and Observatory")
		webDir             = flag.String("web-dir", "", "Override the embedded web UI with files from this directory")
		consoleLog         = flag.Bool("log", false, "Log daemon activity and requests to stderr")
		showVersion        = flag.Bool("version", false, "Show version information")
	)

	flag.BoolVar(embeddedTurnTCP, "turn-tcp", defaults.EmbeddedTurnTCP, "Alias for -embedded-turn-tcp")

	flag.Usage = func() {
		fmt.Fprintf(os.Stderr, "netspeedd - Speedtest backend server\n\nUsage: netspeedd [options]\n\nOptions:\n")
		flag.PrintDefaults()
		fmt.Fprintf(os.Stderr, "\nNETSPEEDD_* environment equivalents are documented in README.md.\n")
	}
	flag.Parse()

	if *showVersion {
		fmt.Println(buildinfo.Line("netspeedd"))
		return
	}

	// Keep fatal startup and shutdown diagnostics visible in quiet mode.
	diagnostics := log.New(os.Stderr, "", log.LstdFlags)
	if !*consoleLog {
		log.SetOutput(io.Discard)
	}

	flagsSet := make(map[string]bool)
	flag.Visit(func(value *flag.Flag) { flagsSet[value.Name] = true })
	cfg, err := config.FromEnv()
	if err != nil {
		diagnostics.Fatalf("Invalid environment configuration: %v", err)
	}

	setStringFlag(flagsSet, "listen", &cfg.ListenAddr, *listenAddr)
	setStringFlag(flagsSet, "tls-cert", &cfg.TLSCertFile, *tlsCert)
	setStringFlag(flagsSet, "tls-key", &cfg.TLSKeyFile, *tlsKey)
	if flagsSet["max-bytes"] {
		cfg.MaxBytes = *maxBytes
	}
	if flagsSet["read-header-timeout"] {
		cfg.ReadHeaderTimeout = *readHeaderTimeout
	}
	if flagsSet["control-timeout"] {
		cfg.ControlTimeout = *controlTimeout
	}
	if flagsSet["transfer-timeout"] {
		cfg.TransferTimeout = *transferTimeout
	}
	if flagsSet["idle-timeout"] {
		cfg.IdleTimeout = *idleTimeout
	}
	setStringFlag(flagsSet, "locations", &cfg.LocationsFile, *locationsFile)
	if flagsSet["geoip-asn-db"] && flagsSet["geoip-db"] {
		diagnostics.Fatal("--geoip-asn-db and deprecated --geoip-db cannot be used together")
	}
	setStringFlag(flagsSet, "geoip-asn-db", &cfg.GeoIPASNDatabasePath, *geoipASNDB)
	if flagsSet["geoip-db"] {
		cfg.GeoIPASNDatabasePath = strings.TrimSpace(*geoipLegacyDB)
	}
	setStringFlag(flagsSet, "geoip-city-db", &cfg.GeoIPCityDatabasePath, *geoipCityDB)
	setStringFlag(flagsSet, "hostname", &cfg.Hostname, *hostname)
	setStringFlag(flagsSet, "colo", &cfg.Colo, *colo)
	if flagsSet["trust-proxy"] {
		cfg.TrustProxyHeaders = *trustProxy
		if !*trustProxy {
			cfg.TrustedProxyCIDRs = nil
		}
	}
	if flagsSet["trusted-proxies"] {
		cfg.TrustedProxyCIDRs = splitCSV(*trustedProxies)
		cfg.TrustProxyHeaders = len(cfg.TrustedProxyCIDRs) > 0
	}
	if flagsSet["cors"] {
		cfg.EnableCORS = *enableCORS
	}
	if flagsSet["cors-origins"] {
		cfg.AllowedOrigins = splitCSV(*corsOrigins)
	}
	if flagsSet["cors-credentials"] {
		cfg.CORSAllowCredentials = *corsCredentials
	}
	if flagsSet["server-timing"] {
		cfg.EnableServerTiming = *serverTiming
	}
	if flagsSet["max-transfers"] {
		cfg.MaxConcurrentTransfers = *maxTransfers
	}
	if flagsSet["max-client-transfers"] {
		cfg.MaxConcurrentTransfersPerClient = *maxClientTransfers
	}
	if flagsSet["client-quota-bytes"] {
		cfg.ClientBandwidthQuotaBytes = *quotaBytes
	}
	if flagsSet["client-quota-window"] {
		cfg.ClientBandwidthQuotaWindow = *quotaWindow
	}
	if flagsSet["max-webrtc-sessions"] {
		cfg.MaxWebRTCSessions = *maxSessions
	}
	if flagsSet["max-client-webrtc-sessions"] {
		cfg.MaxWebRTCSessionsPerClient = *maxClientSessions
	}
	if flagsSet["webrtc-offers-per-minute"] {
		cfg.WebRTCOfferRatePerMinute = *offerRate
	}
	if flagsSet["webrtc-offer-burst"] {
		cfg.WebRTCOfferBurst = *offerBurst
	}
	if flagsSet["turn-credentials-per-minute"] {
		cfg.TurnCredentialRatePerMinute = *credentialRate
	}
	if flagsSet["turn-credential-burst"] {
		cfg.TurnCredentialBurst = *credentialBurst
	}
	if flagsSet["max-offer-body"] {
		cfg.MaxOfferBodyBytes = *maxOfferBody
	}
	if flagsSet["max-report-body"] {
		cfg.MaxReportBodyBytes = *maxReportBody
	}
	setStringFlag(flagsSet, "access-token", &cfg.AccessToken, *accessToken)
	setStringFlag(flagsSet, "metrics-token", &cfg.MetricsToken, *metricsToken)
	if flagsSet["metrics"] {
		cfg.EnableMetrics = *enableMetrics
	}
	setStringFlag(flagsSet, "turn-secret", &cfg.TurnSecret, *turnSecret)
	if flagsSet["turn-servers"] {
		cfg.TurnServers = splitCSV(*turnServers)
		// External ICE replaces the default relay, never an explicit choice.
		if _, explicit := os.LookupEnv("NETSPEEDD_EMBEDDED_TURN"); !explicit {
			cfg.EmbeddedTurn = len(cfg.TurnServers) == 0
		}
	}
	setStringFlag(flagsSet, "turn-realm", &cfg.TurnRealm, *turnRealm)
	if flagsSet["embedded-turn"] {
		cfg.EmbeddedTurn = *embeddedTurn
	}
	if flagsSet["embedded-turn-tcp"] || flagsSet["turn-tcp"] {
		cfg.EmbeddedTurnTCP = *embeddedTurnTCP
	} else if _, explicit := os.LookupEnv("NETSPEEDD_EMBEDDED_TURN_TCP"); !explicit {
		cfg.EmbeddedTurnTCP = cfg.EmbeddedTurn
	}
	setStringFlag(flagsSet, "embedded-turn-addr", &cfg.EmbeddedTurnAddr, *embeddedTurnAddr)
	setStringFlag(flagsSet, "embedded-turn-ip", &cfg.EmbeddedTurnPublicIP, *embeddedTurnIP)
	if flagsSet["embedded-turn-max-mbps"] {
		cfg.EmbeddedTurnMaxMbps = *embeddedTurnMbps
	}
	setStringFlag(flagsSet, "web-dir", &cfg.WebDir, *webDir)
	setStringFlag(flagsSet, "logo", &cfg.LogoFile, *logoFile)

	_, turnAddrEnv := os.LookupEnv("NETSPEEDD_EMBEDDED_TURN_ADDR")
	_, turnIPEnv := os.LookupEnv("NETSPEEDD_EMBEDDED_TURN_PUBLIC_IP")
	if !turnAddrEnv && !turnIPEnv && !flagsSet["embedded-turn-addr"] && !flagsSet["embedded-turn-ip"] {
		useHTTPAddressForTURN(cfg)
	}

	if err := cfg.Validate(); err != nil {
		diagnostics.Fatalf("Invalid configuration: %v", err)
	}

	var turnServer *turnserver.Server
	if cfg.EmbeddedTurn {
		turnServer, err = turnserver.New(turnserver.Config{
			ListenAddr:        cfg.EmbeddedTurnAddr,
			EnableTCP:         cfg.EmbeddedTurnTCP,
			MaxTCPConnections: cfg.MaxWebRTCSessions,
			MaxTCPPerClient:   cfg.MaxWebRTCSessionsPerClient,
			Realm:             cfg.TurnRealm,
			Secret:            cfg.TurnSecret,
			PublicIP:          cfg.EmbeddedTurnPublicIP,
			MaxMbps:           cfg.EmbeddedTurnMaxMbps,
			MaxCredentialTTL:  cfg.MaxTurnTTL,
		})
		if err != nil {
			diagnostics.Fatalf("Failed to start embedded TURN server: %v", err)
		}
		turnServer.Start()
		cfg.TurnSecret = turnServer.Secret()
		cfg.TurnRealm = turnServer.Realm()

		host, port, err := net.SplitHostPort(turnServer.ListenAddr())
		if err != nil {
			_ = turnServer.Close()
			diagnostics.Fatalf("Invalid embedded TURN listener address: %v", err)
		}
		advertisedIP := cfg.EmbeddedTurnPublicIP
		if advertisedIP == "" {
			advertisedIP = host
		}
		uriHost := formatURIHost(advertisedIP)
		cfg.EmbeddedTurnPort = port
		cfg.TurnServers = []string{
			fmt.Sprintf("stun:%s:%s", uriHost, port),
			fmt.Sprintf("turn:%s:%s?transport=udp", uriHost, port),
		}
		if cfg.EmbeddedTurnTCP {
			cfg.EmbeddedTurnTCPURL = fmt.Sprintf("turn:%s:%s?transport=tcp", uriHost, port)
			log.Printf("Embedded TURN TCP fallback listening on %s", turnServer.ListenAddr())
		}
		log.Printf("Embedded TURN listening on %s, advertised as %s, max=%d Mbps", turnServer.ListenAddr(), advertisedIP, cfg.EmbeddedTurnMaxMbps)
	}

	daemon, err := server.New(cfg)
	if err != nil {
		if turnServer != nil {
			_ = turnServer.Close()
		}
		diagnostics.Fatalf("Failed to create server: %v", err)
	}
	if turnServer != nil {
		daemon.SetRelayStatsProvider(turnServer)
	}

	signalChannel := make(chan os.Signal, 1)
	signal.Notify(signalChannel, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(signalChannel)
	errorChannel := make(chan error, 1)
	go func() { errorChannel <- daemon.Run() }()

	select {
	case received := <-signalChannel:
		log.Printf("Received signal %v, shutting down...", received)
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		shutdownErr := daemon.Shutdown(ctx)
		cancel()
		if shutdownErr != nil {
			// Do not close shared dependencies out from under handlers that failed
			// to drain before the deadline. Process exit will terminate them.
			diagnostics.Printf("HTTP shutdown did not drain cleanly: %v", shutdownErr)
		}
		httpDrained := shutdownErr == nil || (!errors.Is(shutdownErr, context.DeadlineExceeded) && !errors.Is(shutdownErr, context.Canceled))
		if httpDrained && turnServer != nil {
			if err := turnServer.Close(); err != nil {
				diagnostics.Printf("TURN shutdown error: %v", err)
			}
		}
	case runErr := <-errorChannel:
		if err := daemon.Close(); err != nil {
			diagnostics.Printf("Server resource cleanup error: %v", err)
		}
		if turnServer != nil {
			_ = turnServer.Close()
		}
		if runErr != nil {
			diagnostics.Fatalf("Server stopped with error: %v", runErr)
		}
	}
}

func setStringFlag(flags map[string]bool, name string, target *string, value string) {
	if flags[name] {
		*target = strings.TrimSpace(value)
	}
}

func splitCSV(value string) []string {
	parts := strings.Split(value, ",")
	result := make([]string, 0, len(parts))
	for _, part := range parts {
		if trimmed := strings.TrimSpace(part); trimmed != "" {
			result = append(result, trimmed)
		}
	}
	return result
}

func formatURIHost(host string) string {
	host = strings.Trim(host, "[]")
	if strings.Contains(host, ":") {
		return "[" + host + "]"
	}
	return host
}

// useHTTPAddressForTURN follows an explicit numeric HTTP bind only. A wildcard
// or hostname does not identify an interface to publish to remote clients.
// Never derive the TURN listener from a request Host or forwarding header.
func useHTTPAddressForTURN(cfg *config.Config) {
	if !cfg.EmbeddedTurn {
		return
	}
	host, _, err := net.SplitHostPort(cfg.ListenAddr)
	if err != nil {
		return
	}
	ip := net.ParseIP(host)
	if !ip.IsGlobalUnicast() && !ip.IsLoopback() {
		return
	}
	cfg.EmbeddedTurnAddr = net.JoinHostPort(ip.String(), "3478")
	cfg.EmbeddedTurnPublicIP = ip.String()
}
