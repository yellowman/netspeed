netspeed
========

A self-hosted network speed test that measures download, upload, unloaded and
loaded latency, jitter, and directional packet loss.

It has four parts:

1. **netspeedd** — Go measurement daemon, WebRTC peer, and optional TURN relay;
2. **netspeed** — Go command-line client with human, quiet, CSV, and JSON output;
3. **netspeed-c** — independent native C client implementing the same protocol-v2
   methodology and result model;
4. **web UI** — browser client with fixed-duration measurements and quality views.

The module requires Go 1.26.0 or newer. Release CI keeps that minimum-
version test while pinning the release compiler to Go 1.27.0.

capabilities
------------

### measurement integrity

- Measurement protocol v2 publishes explicit server capabilities and prevents
  clients from combining incompatible measurement methods with older servers.
- Downloads must return the expected status, content type, and exact byte count.
  The daemon can discriminate pseudorandom versus zero-fill payloads and fixed
  versus streamed framing without weakening exact-byte verification. Uploads
  return a bounded receipt confirming the exact accepted byte count and server
  body-read duration.
- Transfer planning obeys the daemon's advertised byte and concurrency ceilings.
  Go and C uploads are generated as streams, and browser transfer fallbacks are
  memory-bounded.
- Failed or incomplete measurements cannot satisfy sample requirements.
  Unavailable values remain `null` or `N/A` instead of becoming valid-looking
  zeroes.

### throughput, latency, and packet loss

- Small verified baselines select bounded chunks and reusable concurrent flows
  for fixed-duration throughput windows; high-rate tests do not depend on giant
  requests or allocations.
- An advertised `/__ws` application-level binary echo provides low-overhead
  latency on one persistent connection. Capable clients exclude connection
  setup and one unreported warmup, then permanently fall back to warm
  `/__ping` HTTP probes after any upgrade or message failure. Loaded-latency
  probes are accepted only when continuous directional traffic spans the
  complete probe interval without a zero-load gap.
- Packet testing uses exact 1,200-byte binary frames and reports transaction,
  forward, and reverse-acknowledgement loss separately.
- Go, C, and browser clients use the same percentile, filtering, jitter,
  variability, confidence, and unavailable-value definitions.

### clients and user interfaces

- The Go CLI and native C CLI support human, quiet, CSV, and JSON output plus
  quick, download-only, upload-only, and packet-test controls.
- The C client is a supported peer of the Go client. A complete build uses
  libdatachannel for direct and relayed packet testing and daemon-counter
  reconciliation.
- The browser UI negotiates the daemon's HTTP transport contract, supports
  selectable pseudorandom or zero-fill downloads and fixed or streamed framing,
  verifies anti-transformation diagnostics, prefers the advertised WebSocket
  echo when browser credential policy permits it, and retains warm HTTP,
  bounded streaming, and explicit credential fallbacks.
- Three browser presentations share the same measurement engine and result
  contract, semantic layout, and restrained design tokens:
  [`web/index.html`](web/index.html) is the standard interface,
  [`web/alternate.html`](web/alternate.html) is a progressive observatory with
  a live test-sequence rail and visible evidence ledger, and
  [`web/phosphor.html`](web/phosphor.html) is a monochrome green-phosphor
  terminal interface.
- A full-width Details & Evidence workspace separates Overview, Throughput,
  Latency, Packet delivery, Transport & verification, and Raw evidence. Standard
  and Phosphor keep it collapsed initially; Observatory exposes it and provides
  a selectable evidence inspector beside the measurements on wide screens.
  Arrow keys navigate its accessible tabs. Phosphor also has a `SHOW` selector,
  F1–F4 inspection shortcuts, and Escape to return to results.
- Raw JSON and downloads preserve the complete result, including unknown
  telemetry, per-window transfer records, upload receipts, discarded latency
  probes, capabilities, selected framing, and verification evidence. Compact
  shared-result links remain explicitly identified as a subset. The latency
  details show timer exclusions and Packet delivery shows the selected
  packet path. Measurement notes flag sample shortfalls, unavailable tests and
  incomplete runs. All three presentations use ASCII text.
  Compact share links require a resolved metric set; JSON export remains
  available for incomplete measurements and partial failures.

### daemon, WebRTC, and operational safety

- WebRTC sessions have synchronized lifecycle ownership, cancellable offer
  negotiation, disconnect recovery, concurrency-safe teardown, and shutdown
  that waits for detached resource closure.
- Global and per-client transfer limits, byte quotas, session ceilings, and
  signaling rates reject overload before timed measurement work is queued.
- Optional bearer authentication protects measurement and control routes.
  Authenticated `/locations` responses use `private, no-store` and vary on
  `Authorization`, preventing shared-cache reuse across the access boundary.
- Forwarded client addresses are trusted only through configured proxy CIDRs.
  JSON control bodies are type-checked, size-bounded, and restricted to one
  value without trailing data.
- Embedded TURN runs by default on UDP and TCP, follows a specific HTTP
  listen IP, and shares a bandwidth limit across both transports. Prometheus metrics are opt-in and separately protectable.

### HTTP and deployment

- Header, control-request, transfer, and idle deadlines are independent, so
  slow measurement bodies are not truncated by a whole-request timeout.
- Measurement responses use `no-store, no-transform`, CDN cache suppression,
  and `X-Accel-Buffering: no`; CORS, Resource Timing, credentialed browser access,
  direct TLS, reverse-proxy identity, and graceful shutdown have explicit
  validated behavior.
- Configuration uses command-line flags and strictly parsed `NETSPEEDD_*`
  environment variables. ASN and City MaxMind databases can be configured
  independently.

### builds and release qualification

- Root and C Makefiles use the common GNU make and BSD pmake subset and build
  `netspeed`, `netspeedd`, and `netspeed-c` through the same public targets.
- CI covers the real dependency graph, Go 1.26.0 compatibility, race detection,
  vet, static and vulnerability analysis, browser automation, strict GCC/Clang
  C builds, real WebRTC/TURN interoperability, Windows, and OpenBSD.
- Release archives are deterministic, checksummed, reconstructed twice for
  byte-for-byte comparison, and protected by source-hygiene checks that reject
  stale binaries, oversized files, module replacements, and broken local links.

web interfaces
--------------

Run `netspeedd` by itself to serve the current Standard, Observatory and
Phosphor pages on port 8080. All three pages, styles, scripts, the Glass TTY
font, logo, favicon and a small Natural Earth overview map are built into
the binary. Rebuild the daemon after editing these assets. For live web
development, `-web-dir ./web` or `NETSPEEDD_WEB_DIR` overrides the entire
bundled site. An older directory will serve an older page.

Pass `-logo ./brand.svg` or set `NETSPEEDD_LOGO` to replace the NetSpeed
icon and name together on Standard and Observatory. The daemon reads the
image at startup and serves it at `/img/site-logo`. It accepts SVG, PNG,
JPEG, WebP and GIF. Restart after changing the file. Phosphor and the
favicon keep their original branding.

The daemon runs quietly by default. Add `-log` for request and service
logs on stderr. Startup and shutdown failures remain visible.
Embedded TURN listens on UDP and TCP by default. For a remote browser,
run `netspeedd -listen 192.0.2.2:8080` with the server's actual IP and allow
UDP and TCP on port 3478. Use `-turn-tcp=false` for UDP only or
`-embedded-turn=false` to disable both listeners.

For ISP names, supply a local MaxMind ASN database with
`-geoip-asn-db /path/to/GeoLite2-ASN.mmdb`. The server looks up the client
IP after trusted proxy resolution. For private IPv4, IPv6 ULA and shared
CGNAT addresses, it uses the public IP on the server side of that connection
to estimate the network and location. This assumes both endpoints use the
same ISP. The response keeps the original `clientIp` and records the estimate
source in `geoIpLookupIp`. If neither side has a public IP, no public network
is inferred. Without an ASN match the browser displays **Unknown**.

Standard opens with a single **Run test** control. During a test the dial
shows progress through the measurement stages. Its ticks and progress arc
rotate in opposite directions. At completion the dial stops, the center
offers **Run again**, and the waves continue moving. These animations
start automatically in both Chrome and Firefox, even if a previous version
saved motion as off.
The dial, five readings, network and server labels, and controls stay in place
when a test starts or ends. Download, upload, idle latency, jitter, and packet
loss appear above the detailed plots.
The overview map uses local assets when location data is available.

All three presentations use the same measurement engine. The completed
screenshots use the same sample result so you can compare them directly.

Regenerate the images with `node scripts/capture_interfaces.mjs`. The capture
harness sends a deterministic result through the same callbacks used by a live
test, verifies the rendered metrics and structured stage outcomes, and then
captures the three pages with Chromium. It does not rewrite result elements or
paint substitute charts into the DOM.

### standard

[![NetSpeed ready to run a test](web/screenshots/standard-ready.png)](web/index.html)

[![NetSpeed results with five measurements and separate observed transport paths](web/screenshots/standard.png)](web/index.html)

### observatory

[![Netspeed Observatory with measurement readouts, a window table, an inspector and an event timeline](web/screenshots/observatory.png)](web/alternate.html)

### phosphor

[![Netspeed monochrome terminal interface using the Glass TTY VT220 font](web/screenshots/phosphor.png)](web/phosphor.html)

The repository is defined by the following canonical contracts:

- [`MEASUREMENT_PROTOCOL_V2.md`](MEASUREMENT_PROTOCOL_V2.md) — verified transfers,
  fixed-duration windows, loaded-latency overlap, and packet frames;
- [`WEBRTC_LIFECYCLE.md`](WEBRTC_LIFECYCLE.md) — session ownership, cancellation,
  disconnect recovery, and teardown;
- [`SERVICE_HARDENING.md`](SERVICE_HARDENING.md) — admission limits,
  authentication, trusted proxies, TURN defaults, quotas, and metrics;
- [`HTTP_MEASUREMENT_TRANSPORT.md`](HTTP_MEASUREMENT_TRANSPORT.md) — HTTP
  payload and framing plus WebSocket/HTTP latency, compression, caching, and
  proxy-buffer controls;
- [`HTTP_DEPLOYMENT.md`](HTTP_DEPLOYMENT.md) — endpoint deadlines, browser API
  routing, CORS/Resource Timing, TLS, configuration, GeoIP, and shutdown;
- [`RELEASE_QUALIFICATION.md`](RELEASE_QUALIFICATION.md) — CI, end-to-end,
  supported-platform, source-hygiene, and deterministic-release gates;
- [`C_CLIENT_PARITY.md`](C_CLIENT_PARITY.md) — Go/C measurement, output, build,
  packet-test, and qualification parity.

quick start
-----------

```bash
# build the daemon, Go CLI, and native C CLI
make

# serve the included web UI on HTTP localhost
./bin/netspeedd

# open http://localhost:8080 or run the CLI
./bin/netspeed http://localhost:8080
# equivalent native client
./bin/netspeed-c http://localhost:8080
```

A normal client requires a Netspeed measurement-protocol-v2 server.
Legacy endpoints without verified upload receipts can only be used for an
explicit download-only test.

development and release qualification
-------------------------------------

The common local checks are exposed through the top-level Makefile:

```bash
make fmt-check
make hygiene
make docs-check
make make-portability-check
make workflow-contract-check
make release-tools
make test
make test-parity
make race
make vet
make web-test
make c-check
make c-sanitize
make integration
```

The full non-platform release gate is available as `make ci`; it deliberately
requires the analyzers, Chromium, libdatachannel, embedded-TURN fixtures,
sanitizers, and double-build reproducibility check. GitHub Actions adds native
Windows and OpenBSD jobs, and the publishing job cannot run unless every
blocking job succeeds. See
[`RELEASE_QUALIFICATION.md`](RELEASE_QUALIFICATION.md).

All command-line programs use injected version, commit, and source-date
metadata:

```bash
./bin/netspeed --version
./bin/netspeedd --version
./bin/netspeed-c --version
```

Official binary archives are generated for Linux, OpenBSD, and Windows on amd64
and arm64. `scripts/release.py` also emits a deterministic source ZIP,
`SHA256SUMS`, and `release-manifest.json`. A qualified C executable is included
in each platform archive for which the release workflow supplies one; the
current publishing workflow requires the complete `WEBRTC=yes` Linux/amd64 C
client rather than silently shipping an HTTP-only build.

The C implementation is a supported protocol-v2 client. Its release gate adds
strict GCC/Clang builds, sanitizers, negative transfer-contract tests, and real
libdatachannel-to-Pion/TURN interoperability. See
[`C_CLIENT_PARITY.md`](C_CLIENT_PARITY.md).

running the daemon
------------------

```bash
# basic local service
./bin/netspeedd

# public HTTP service behind an existing TLS reverse proxy
./bin/netspeedd \
  -listen 127.0.0.1:8080 \
  -hostname speed.example.com \
  -colo PDX

# direct TLS mode
./bin/netspeedd \
  -listen :443 \
  -tls-cert /path/to/cert.pem \
  -tls-key /path/to/key.pem
```

Flags override environment values. Run `./bin/netspeedd -h` for the complete flag
list. The daemon uses a 10-second header timeout, 30-second control-request
timeout, five-minute per-transfer timeout, and two-minute keep-alive idle
timeout by default. It does not apply a whole-request `ReadTimeout` or
`WriteTimeout` to slow measurement bodies.

Configuration is flags plus `NETSPEEDD_*` environment variables. There is no
YAML loader. A complete example is
[`configs/netspeedd.env.example`](configs/netspeedd.env.example).

### protected deployment

A shared bearer token can protect the measurement and packet-test API:

```bash
export NETSPEEDD_ACCESS_TOKEN='replace-with-at-least-16-random-bytes'
export NETSPEEDD_MAX_CONCURRENT_TRANSFERS=128
export NETSPEEDD_MAX_CONCURRENT_TRANSFERS_PER_CLIENT=12
export NETSPEEDD_CLIENT_BANDWIDTH_QUOTA_BYTES=$((250 * 1024 * 1024 * 1024))
export NETSPEEDD_CLIENT_BANDWIDTH_QUOTA_WINDOW=1h
./bin/netspeedd
```

The CLI sends the token with every service request:

```bash
NETSPEED_TOKEN="$NETSPEEDD_ACCESS_TOKEN" ./bin/netspeed https://speed.example.com
# equivalent:
./bin/netspeed --token "$NETSPEEDD_ACCESS_TOKEN" https://speed.example.com
```

The browser engine reads a configuration object defined before `speedtest.js`:

```html
<script>
  globalThis.NETSPEED_CONFIG = {
    // Omit apiBaseUrl for same-origin deployment.
    apiBaseUrl: "https://speed-api.example.com/",
    credentials: "omit",
    accessToken: "replace-with-a-deployment-token",
    measurementTransport: {
      downloadPayload: "auto",       // auto | random | zero
      downloadFraming: "auto",       // auto | fixed | chunked
      downloadChunkBytes: 0,          // advertised default
      downloadFlush: "auto"           // auto | true | false
    }
  };
</script>
<script src="js/http_transport.js"></script>
<script src="js/speedtest.js"></script>
```

A browser-visible token is not secret from that browser. Use this only for a
controlled installation or inject a short-lived token through an authenticated
upstream application. For a separate UI origin, configure the matching daemon
CORS origin; use `credentials: "include"` only with explicit credentialed CORS.
The browser WebSocket API cannot attach that bearer header or reproduce Fetch's
`omit` policy. Those configurations, and cross-origin `same-origin`
credentials, therefore use the warm HTTP latency fallback immediately rather
than opening an ambiguously credentialed WebSocket.
See [`HTTP_DEPLOYMENT.md`](HTTP_DEPLOYMENT.md).

### trusted reverse proxy

Forwarding headers are ignored by default. Configure every trusted proxy hop as
a CIDR:

```bash
./bin/netspeedd \
  -listen 127.0.0.1:8080 \
  -trusted-proxies '127.0.0.0/8,10.0.0.0/8'
```

`-trust-proxy` alone is insufficient and fails validation without trusted CIDRs.
This prevents arbitrary clients from spoofing the identity used for quotas,
rate limits, WebRTC ownership, metadata, and logs.

service limits
--------------

The daemon applies immediate admission controls rather than queueing timed
measurement work.

| control | default |
|---|---:|
| one transfer | 1 GiB maximum |
| active transfers | 256 global / 24 per client |
| byte quota | 1 TiB per client per hour |
| active WebRTC sessions | 64 global / 2 per client |
| WebRTC offer rate | 12/minute, burst 4 |
| ICE/TURN configuration rate | 60/minute, burst 10 |
| offer/report JSON bodies | 128 KiB / 16 KiB |
| embedded TURN | UDP and TCP on port 3478 by default |
| metrics | disabled and token-required |

`/meta` advertises the per-client transfer ceiling. The CLI and browser scale
their flow counts down and reserve one server admission slot for loaded-latency
probes; the browser also reserves one conventional per-origin connection slot.

See [`SERVICE_HARDENING.md`](SERVICE_HARDENING.md) for all flags, environment
variables, status codes, quota semantics, and operational limitations.

ICE, STUN, and TURN
-------------------

A STUN-only server list does not require a shared secret:

```bash
NETSPEEDD_TURN_SERVERS='stun:stun.example.com:3478' ./bin/netspeedd
```

WebRTC packet delivery runs by default in the browser and both NetSpeed
CLIs. The C build requires libdatachannel by default. Use `WEBRTC=no` to
build without it or `--no-packet-loss` to skip the stage on either CLI.

1. **Direct UDP** connects the client to a UDP port selected by the daemon
   through ICE. A client behind NAT can open the mapping from inside. No
   relay credentials or allocations are needed. Allow the daemon's UDP
   ephemeral ports for this path. An HTTP proxy only carries signaling.
   New clients and daemons agree on stream 0 during setup, so they can
   start probing as soon as SCTP connects. On a single bound address
   without external ICE servers the daemon uses ICE Lite and lets the
   client initiate checks. Older peers use the usual in-band channel open.
2. **TURN over UDP** is tried if direct setup fails. Only then do clients
   request short-lived credentials from `/api/turn/credentials`. A false
   `turnRelayConfigured` in `/meta` skips this fallback. Direct testing still
   works with `-embedded-turn=false` and no external relay.
3. **TURN over TCP** checks connectivity with eight probes when UDP is
   blocked. One validated reply and consistent daemon counters verify the
   round trip. TCP can hide loss, so all loss percentages stay null.
   The C client needs a
   TCP-capable libdatachannel backend such as libnice for this step. The
   pinned libjuice build supports direct UDP and TURN over UDP.

UDP tests target 1,000 messages at 10 ms intervals. A high steady RTT
or missing replies alone do not slow the schedule. The client can pause
when both reply delay and the number of outstanding probes grow,
or when the local send buffer fills.
See `packetLoss.pacing` for the actual send duration, largest gap and
number of pauses. [The protocol](MEASUREMENT_PROTOCOL_V2.md#61-transport-and-semantics)
defines the thresholds. All paths finish on
the last unique reply. With replies missing, TCP waits up to 1.5 seconds
after the last submission. UDP allows three seconds of quiet and a maximum
of six seconds. Local submission failures, unresolved queues, and a still
active stream at the deadline leave loss unavailable. The JSON fields
`submitted`, `forwardReceived`, `acknowledgementsSent`, `received` and
`completion` show each stage. A submission is acceptance by the data
channel. Only the peer can confirm delivery.

See the [three-host NAT test and capture analysis](tests/nat/README.md) for path verification.

The JSON field `packetLoss.path` records `direct-udp`, `turn-udp` or
`turn-tcp`. `fallbackReason` explains a failed direct attempt. Once probes
start, the client keeps that run's outcome, including loss or an invalid
report. No path change triggers a fresh measurement. Cloudflare mode
retains its separate two-peer relay loopback.

**What this measures.** The 1,200-byte messages run after the bulk tests
on a separate WebRTC flow. Directional delivery counts include the
endpoints and any relay. They cannot identify loss on a bulk TCP socket.
The loaded RTT probes measure responsiveness during a verified transfer.
Flow queuing may favor a sparse probe, and ECMP may select a different
link. For upload stalls compare the receiver timing and available
`TCP_INFO` snapshots on the actual upload socket. Server retransmissions
describe traffic sent by the server, not the client's upload retransmits.

External TURN URLs require `NETSPEEDD_TURN_SECRET`. Credentials expire
after at most 600 seconds by default.

Embedded TURN starts by default. With a specific IPv4 or IPv6 address in `-listen`
or `NETSPEEDD_LISTEN_ADDR`, the daemon binds UDP and TCP port 3478 on that address and
advertises it to the browser. No separate TURN settings are needed when
that address is directly reachable from the client.

```bash
./bin/netspeedd -listen 192.0.2.2:8080
```

**Upgrade note.** A numeric HTTP bind also opens UDP and TCP 3478 on that
interface. If either enabled port is in use, startup fails. To keep
the relay local, explicitly bind it to loopback. With an HTTP wildcard
(`:8080`, `0.0.0.0` or `::`) or a hostname, loopback remains the default.

```bash
./bin/netspeedd -embedded-turn-addr 127.0.0.1:3478
```

When the embedded relay binds and advertises the same IP, the WebRTC
peer uses that address directly. It does not need to enumerate network
interfaces or send a STUN request to itself. Wildcard TURN binds, separate
advertised addresses and external ICE servers keep normal discovery.

Explicit TURN settings override automatic selection. For a custom
non-loopback listener, specify both the bind address and the IP that
clients can reach. There is a combined inbound/outbound rate ceiling across both transports.

```bash
NETSPEEDD_TURN_SECRET='replace-with-at-least-16-random-bytes' \
  ./bin/netspeedd \
  -embedded-turn-addr 0.0.0.0:3478 \
  -embedded-turn-ip 198.51.100.20 \
  -embedded-turn-max-mbps 100
```

Configuring external ICE URLs replaces the default embedded relay. Explicitly
enabling the embedded relay together with external URLs is a configuration error.
The loopback example works only when the browser and relay run on the same
machine. For remote browsers, advertise an address they can reach and allow
UDP to the configured TURN port. Serving the page through an HTTP reverse
proxy alone does not carry TURN traffic. For ICE error 701, check both
the advertised address and the path to the UDP port.

### Very short browser round trips

Serve the UI over HTTPS for the best available clock precision. The built-in
pages request cross-origin isolation. Keep the `Cross-Origin-Opener-Policy:
same-origin` and `Cross-Origin-Embedder-Policy: require-corp` response headers
if a reverse proxy terminates TLS. A remote HTTP page can still have a coarse
clock. An echo within a single tick remains in the evidence with a null RTT
and is excluded from statistics. The latency details retain its status.
These exclusions still affect timing confidence. Adequacy requires 10
resolved idle RTTs, three windows and three overlapping RTTs per direction.

On fast connections with a coarse browser clock, the client can also time
a sequence of idle WebSocket echoes together. The serial mean includes
browser turnaround. It uses the same probe budget and stays separate from
the median, jitter, confidence and loaded measurements.

### Browser packet negotiation

The browser gathers host candidates without any ICE servers and allows
three seconds for the direct data channel to open after applying the answer.
If necessary it releases that session and gathers a relay candidate with a
six-second channel deadline after the relay answer. Each offer counts
toward the offer rate limit.

The packet evidence and JSON export include `packetLoss.ice` when gathering
starts. It records the offered TURN transports, elapsed time in milliseconds,
gathering state, error codes, relay events and relay candidates in the offer.
It omits raw ICE events, addresses, SDP and credentials. When available,
`dataChannelStats.relayProtocol` describes the browser-to-relay transport.

The TCP fallback listens on the same address and port. Both `-turn-tcp=false`
and `-embedded-turn-tcp=false` disable it. The environment equivalents for
disabling just TCP or the whole relay are `NETSPEEDD_EMBEDDED_TURN_TCP=false`
and `NETSPEEDD_EMBEDDED_TURN=false`, respectively.

The browser records direct gathering under `packetLoss.ice.direct` and
records any separate TCP attempt under `packetLoss.ice.tcpFallback`.
The packet panel shows TURN/TCP acknowledgement counts even though loss
remains unmeasured.

If ICE completes with zero candidates and no error code, check whether the
browser permits WebRTC UDP. In Chrome, look for `WebRtcIPHandling` in
`chrome://policy` and check extensions that manage WebRTC or proxy settings.
The policy `disable_non_proxied_udp` can prevent a browser from trying the
embedded UDP relay. An empty result alone cannot identify a policy. During
an isolated run, compare `netspeed_turn_credentials_issued_total` and
`netspeed_turn_udp_read_packets_total` on the daemon. If only the first
counter increases, the daemon issued credentials but accepted no TURN UDP
packets. Both counters cover all clients.

Run `NETSPEED_E2E_TURN=1 make browser-smoke` with Playwright and Chromium
installed to exercise the browser against a local embedded relay. The test
checks the selected relay candidate, the 1,200-byte frame size, and the
daemon's packet counters. It also tests restricted UDP with and without a TCP fallback.

metrics
-------

The Prometheus endpoint is opt-in and requires either its own bearer token or
the service access token:

```bash
NETSPEEDD_ENABLE_METRICS=true \
NETSPEEDD_METRICS_TOKEN='replace-with-a-separate-metrics-token' \
  ./bin/netspeedd

curl -H 'Authorization: Bearer replace-with-a-separate-metrics-token' \
  http://127.0.0.1:8080/metrics
```

Counters cover HTTP activity, authentication failures, transfer/session
admission, quotas, measurement bytes, signaling, control-body rejection,
internal failures, and embedded TURN UDP traffic.

using the CLI
-------------

```bash
# local daemon
./bin/netspeed

# another protocol-v2 daemon
./bin/netspeed https://speed.example.com

# quick test
./bin/netspeed --quick

# scriptable output
./bin/netspeed --json
./bin/netspeed --csv

# detailed or compact terminal output
./bin/netspeed --verbose
./bin/netspeed --quiet

# explicit legacy download-only mode
./bin/netspeed --download-only --no-packet-loss https://legacy.example.com

# low-CPU streamed zero-fill against a capability-aware Netspeed daemon
./bin/netspeed --provider netspeed \
  --download-payload zero --download-framing chunked \
  --download-chunk-bytes 65536 --download-flush=false \
  https://speed.example.com
```

Important CLI flags:

| flag | description |
|---|---|
| `-s, --server` | server URL |
| `--token` | shared bearer token; falls back to `NETSPEED_TOKEN` |
| `-q, --quick` | reduced fixed-window test |
| `-j, --json` | JSON output |
| `--csv` | CSV output |
| `-v, --verbose` | detailed output |
| `--quiet` | compact numeric output |
| `-d, --download-only` | skip upload |
| `-u, --upload-only` | skip download |
| `--no-packet-loss` | skip WebRTC packet test |
| `--download-payload` | `auto`, `random`, or `zero`; negotiated by Netspeed or enforced as an observed-default constraint by the native Cloudflare adapters |
| `--download-framing` | `auto`, `fixed`, or `chunked`; Cloudflare mode never sends an unadvertised framing query |
| `--download-chunk-bytes` | application chunk size; `0` is automatic, while Cloudflare requires exact response-header evidence |
| `--download-flush` | `auto`, `true`, or `false`; Cloudflare requires exact response-header evidence |
| `--no-color` | disable terminal colors |
| `-t, --timeout` | overall test timeout, default 60 seconds |

The strict Go and native C clients validate `measurementCapabilities` before
using it, follow only same-origin relative endpoint paths, and record the
normalized choice as `meta.measurementSelection` in JSON output. Their
Cloudflare adapters instead behaviorally probe the common endpoint surface,
record the evidence in `httpTransport`, and treat explicit controls as
requirements on the observed provider defaults. They never send Netspeed-only
discriminator keys to an endpoint that did not advertise them.

When the strict server advertises the exact `/__ws`, `netspeed.ping.v1`, and
16-byte echo contract, Go, native C, and browser clients prefer one persistent
WebSocket latency channel. The measured interval is only binary-message send to
matching nonce echo. Any upgrade, framing, timeout, close, or echo failure
disables WebSocket for the rest of the run and labels subsequent warm HTTP
samples with `probeFallbackReason`. Cloudflare mode remains HTTP-only and never
guesses a private Netspeed route.

what it measures
----------------

- **download speed** — three bounded, fixed-duration windows after verified
  baseline probes;
- **upload speed** — three bounded windows whose completed requests are checked
  against exact server receipts;
- **unloaded latency** — persistent WebSocket message round trips when exactly
  advertised, otherwise warm request-write to first-response-byte HTTP probes;
- **loaded latency** — probes accepted only when continuous transfer traffic
  spans the complete probe interval;
- **jitter** — p90 latency minus median latency after warmup removal and
  conservative IQR filtering;
- **packet loss** — exact 1,200-byte WebRTC frames with transaction, forward,
  and reverse-acknowledgement loss reported separately;
- **confidence** — explicit gates for sample count, variability, overlap, timing,
  and directional packet accounting.

project structure
-----------------

```text
netspeed/
├── cmd/netspeed/        # Go CLI
├── cmd/netspeedd/       # daemon entry point
├── internal/
│   ├── buildinfo/       # shared linker-injected release identity
│   ├── clientaddr/      # trusted-proxy client identity
│   ├── config/          # configuration and validation
│   ├── limits/          # concurrency, byte quota, and token buckets
│   ├── locations/       # server location data
│   ├── measurement/     # shared measurement planning/statistics
│   ├── measurementhttp/ # HTTP transport capability and streaming contract
│   ├── websocketping/   # dependency-free persistent latency echo protocol
│   ├── meta/            # client metadata and GeoIP
│   ├── protocol/        # verified upload and packet-frame protocol
│   ├── server/          # HTTP routes, security, and metrics
│   ├── telemetry/       # cross-package operational snapshots
│   ├── turn/            # optional bounded embedded TURN relay
│   └── webrtc/          # packet-test session manager
├── scripts/             # source hygiene, portable-make, dependency, and release tooling
├── tests/
│   ├── browser/         # real Chromium smoke test
│   ├── integration/     # Go/C daemon and embedded-TURN process fixtures
│   ├── release/         # deterministic packager tests
│   └── web/             # dependency-free browser-engine tests
├── web/                 # browser UI
├── netspeed.c/          # first-class native C protocol-v2 client
├── C_CLIENT_PARITY.md   # Go/C feature and qualification contract
└── configs/             # locations and shell-compatible daemon env examples
```

running the UI separately
-------------------------

Same-origin deployment needs no browser configuration. For a separately hosted
UI, set `globalThis.NETSPEED_CONFIG.apiBaseUrl` before loading the browser
measurement scripts, load `http_transport.js` before `speedtest.js`, and
configure `NETSPEEDD_ALLOWED_ORIGINS` on the daemon. The API base may include a
path prefix. The daemon returns matching CORS and `Timing-Allow-Origin` headers,
and rejects browser requests from unapproved origins.

The complete proxy, credential, timeout, TLS, configuration, GeoIP, and shutdown
contract is in [`HTTP_DEPLOYMENT.md`](HTTP_DEPLOYMENT.md). The daemon accepts
flags and `NETSPEEDD_*` environment variables; it intentionally has no YAML
loader. Start from [`configs/netspeedd.env.example`](configs/netspeedd.env.example).

license
-------

See `LICENSE`.

links
-----

- [GitHub repository](https://github.com/yellowman/netspeed)


### Cloudflare compatibility

Cloudflare headline throughput is the aggregate payload bytes observed across
all workers inside the common load window, divided by that window's duration.
`windowBytes` and `windowSeconds` expose the inputs; `samplesMbps` retains
individual request rates for diagnostics. Final in-flight responses are
validated before their in-window bytes are accepted.

Browser WebSocket echoes that complete within one visible timer tick retain
`rawRttMs: 0`, `rttMs: null`, and `timingResolutionLimited: true`. They are
excluded from latency and jitter statistics. If no resolved samples remain,
latency is unavailable and quality grades are incomplete.

The native clients support `--provider auto`, `--provider netspeed`, and
`--provider cloudflare`. `netspeed` preserves protocol-v2 metadata and verified
upload receipts. `cloudflare` uses the common Cloudflare HTTP surface and reports
upload evidence as client-observed, never as a Netspeed receipt. `auto` selects
Cloudflare only after a positive hostname or response-header fingerprint;
recognizable incompatible Netspeed metadata is never downgraded.

The Go and native C Cloudflare paths use the `cloudflare-http-v2` contract. They
probe and label the provider-default download payload and framing, disable HTTP
content decoding, send `no-store, no-transform`, reject encoded responses, and
report only warm latency samples whose keep-alive connection reuse was observed.
Explicit transport flags constrain the observed defaults; no Netspeed-only
discriminator query parameters are sent.

Cloudflare-compatible TURN loopback requires usable TURN credentials, supplied
with `--turn-credentials-url` or `--turn-url`, `--turn-username`, and
`--turn-credential`. The C build requires libdatachannel for this packet test;
without it the measurement is explicitly unavailable.

```sh
netspeed --provider auto --server https://speed.cloudflare.com
netspeed-c --provider cloudflare --quick https://speed.cloudflare.com
# Require a random default payload on a compatible server that offers one.
netspeed --provider cloudflare --download-payload random \
  --server https://example.test
netspeed --provider cloudflare --server https://example.test \
  --turn-credentials-url https://example.test/turn-credentials
netspeed-c --provider cloudflare --server https://example.test \
  --turn-url 'turn:turn.example.test:3478?transport=udp' \
  --turn-username USER --turn-credential PASS
```

Auto mode keeps the verified Netspeed protocol whenever the server identifies
itself as Netspeed and permits Cloudflare fallback only after a positive
Cloudflare compatibility fingerprint. WebRTC packet testing retains the
authoritative Netspeed server-peer topology and also supports
Cloudflare-compatible relay-only TURN loopback with two local peers. Results
identify the selected provider, measurement contract, and packet topology.

### Interface notes

[`DESIGN_LANGUAGE.md`](DESIGN_LANGUAGE.md) is the canonical visual system,
information hierarchy, and evidence-workspace specification for all three views.

- **Standard** starts in dark mode and remembers your theme choice. The dial tracks stage completion. After a run, the connection ribbon separates HTTP throughput, latency probes, and the WebRTC packet path.
- **Observatory** uses the same navigation, theme and five readings as Standard. It keeps the seven test stages, window ledger and inspector in view. Select a measurement or stage to inspect its evidence. Hover over a throughput chart or use its arrow, Home and End keys to inspect a recorded sample.
- **Phosphor** is a monochrome fixed-cell terminal with selectable **40/80/132 columns**, character plots, inverse-video controls, and F1–F4/Escape navigation. It starts at 132 columns, remembers your width selection and shows endpoint coordinates locally without map tiles. It reflows on smaller screens instead of forcing horizontal scrolling. Its locally served [Glass TTY VT220 font](web/fonts/README.md) is a period reference, not a claim to emulate a particular machine.
- All three use `web/js/layout.js` for the shared semantic layout and `web/js/evidence.js` for the same six-section evidence workspace. Full JSON retains telemetry that does not yet have a dedicated figure.
- Browser JSON exports preserve `measurementEvents`: client progress-callback observations with `observedAt` timestamps and an explicit `source`, not inferred server events. Observatory shows four recent observations; Overview exposes full history. Compact shared links do not contain this history. Charts and completed readings do not animate on page load.
- The progressive rail consumes structured measurement outcomes. A skipped capability remains `unavailable`, a failed operation remains `failed`, and final analysis never blanket-marks earlier work successful.
- Presentation links retain the supported shared-result `r` parameter while discarding unrelated query state, so a shared measurement survives switching among Standard, Observatory, and Phosphor.

`make browser-smoke` runs Playwright on supported platforms. On OpenBSD it uses
Chromium's native debugging protocol with the same real daemon and engine,
covering receipts, unavailable/failed stages, all three interfaces at
320/390/768/1440 pixels, both themes, evidence navigation, and shared results.
Set `NETSPEED_BROWSER=/usr/local/bin/chrome` if Chromium is not found automatically.

## Measurement performance

The browser warms each available HTTP connection with up to 32 KB, bounded by 100 KB per direction.

The live speed on all three web pages and the Go and C terminals starts after
one second of sustained transfer. The preview combines bytes and elapsed
time from the current window with enough of the preceding windows to cover
two seconds when available. It weights the oldest window by the fraction
used. Download and upload have separate histories. Calibration, pauses and
time between windows do not enter the preview.

During parallel NetSpeed uploads, each receipt includes the cumulative bytes
read by the daemon across all workers in this window. The live rate includes
partial uploads once, even if their receipts arrive out of order. With an
older daemon the clients wait for a complete window before reporting parallel
upload speed. Terminals update at most ten times per second. Only fully
verified transfers count toward the window totals and final p90 speed.

To investigate an upload stall, export the browser JSON. Under
`throughputSamples`, find the upload window and its `transfers`. Compare
`clientTiming` with `receipt.receiver` for each worker. Look at `maxGapUs`,
`gapAfterBytes`, `gapInReadUs` and, for a gap of at least 50 ms,
`tcp.atGapEnd.receiveQueueBytes` when available. The
[upload diagnostics](MEASUREMENT_PROTOCOL_V2.md#upload-diagnostics)
describe the clocks and the limits of the socket counters.

With `-log` enabled, on successful downloads, uploads and HTTP probes, `netspeedd` appends the measurement details to the access record. One writer handles up to 256 queued records (1 MB total). Overflow and oversized records use synchronous logging. Error logging is unchanged.

## Native client progress

Native Go measurements use Windows' high-resolution performance counter for
RTT, HTTP traces, transfer windows, and upload ingestion timing. Civil dates and
timeouts remain ordinary Go timestamps; no fabricated minimum RTT is applied.
See [Windows interval-timing guidance](https://learn.microsoft.com/en-us/windows/win32/sysinfo/acquiring-high-resolution-time-stamps).

Both C providers print an aligned ASCII report with transfer totals,
window sizes, RTT distributions, added delay under load and packet counts.
Netspeed also reports per-size calibration rates, directional loss, quality
and confidence. The C client prints each stage as it finishes, even in a pipe.
On a terminal it also shows an ASCII spinner on stderr. Use `--no-spinner`
to keep just the live report. See the [C report format](netspeed.c/README.md#text-output).

The Go client shows progress on a terminal. Use `-v` for detailed progress on stderr in either client. Progress includes provider discovery, idle-latency probes, calibration transfers, sustained download and upload windows, loaded-latency overlap, and packet-path setup. Machine-readable JSON and CSV remain clean on standard output. Set `NETSPEED_PROGRESS=0` to suppress progress or `NETSPEED_PROGRESS=1` to force it when stderr is redirected.
