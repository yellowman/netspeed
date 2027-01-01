# Netspeed native C client

This directory contains the first-class native C implementation of Netspeed
measurement protocol v2. It is intended to produce results equivalent to the Go
`cmd/netspeed` client while using libcurl for HTTP and libdatachannel for the
exact WebRTC packet test.

The canonical feature and qualification matrix is
[`../C_CLIENT_PARITY.md`](../C_CLIENT_PARITY.md). The wire and statistical
contract is [`../MEASUREMENT_PROTOCOL_V2.md`](../MEASUREMENT_PROTOCOL_V2.md).

The NetSpeed packet stage starts with direct UDP. When the daemon supports
it, both peers reserve stream 0 to skip an extra channel setup exchange.
If setup fails the client can obtain credentials and use TURN/UDP. With
libnice, TURN/TCP checks connectivity with eight probes and leaves all
loss percentages null. The pinned libjuice backend only supports UDP.
See `packetLoss.path` and `fallbackReason` in JSON. The client targets 10 ms between submissions, including time spent
in the send call. `packetLoss.pacing` shows the actual duration, largest
gap and how often reply feedback or the local send buffer caused a pause.
Cloudflare loopback remains relay-only.

On machines with fewer than four online CPUs, the NetSpeed client requests
four libdatachannel workers when built against 0.24 or newer. Two DTLS
receive tasks can occupy both default workers while SCTP callbacks wait.
The client counts each valid reply once, even if its RTT cannot be used.

## Request sizing

The native client uses the unloaded p90 RTT to size downloads and uploads
once per direction. Fast links keep the 250 ms target. On longer paths the
target can grow to 750 ms in full mode and 500 ms in quick mode. Larger
requests spend less of the test waiting for the next response or receipt.
The server's byte limit still applies. The client counts only verified
bytes and includes the time to finish outstanding requests in each window.
The `chunkBytes` field in a JSON window gives the request size per flow.
The separate `--download-chunk-bytes` option controls server writes within
each response.

## Text output

Both providers use the same ASCII text layout. A field occupies 18 columns,
followed by two spaces. Its value begins in column 21. Missing data is
`N/A`. The units follow each reading and apply to the rest of the line.

| Field | Meaning |
| --- | --- |
| Download / Upload | NetSpeed reports p90 across verified windows. Cloudflare measures one aggregate window. |
| Idle RTT | Median after the provider's preprocessing. |
| Download RTT / Upload RTT | Loaded p90. Each RTT row includes sample count, min, mean, max, median and p90 in ms. |
| Download delay / Upload delay | Loaded p90 minus idle median, in ms. |
| Jitter | Idle p90 minus idle median. |
| Window rows | Aggregate rate, duration, flows, requests, counted bytes and configured bytes per request. |
| Total rows | Combined window time, requests and bytes for the direction, excluding calibration. |
| Packet loss | Sent, received and lost counts with the test topology named separately. |

NetSpeed reports the 100 kB and 1 MB calibration means, server limits,
verified overlap, quality grades and confidence. Its server peer can report
forward and reverse ACK loss. Cloudflare reports its warmup, the distribution
of individual request rates and server timing adjustments. Its TURN loopback
measures round-trip loss. Upload evidence distinguishes a server receipt from
client-observed completion.

```sh
./netspeed --server http://localhost:8080 | awk '$1 == "Download" && $3 == "Mbps" {print $2}'
```

The client flushes the header, idle latency, calibration, each completed
window and direction totals to stdout as they become available. Duration
appears at the end. If a run fails, completed rows stay visible and the
process exits with a nonzero status.

In text mode a terminal on stderr shows a rotating ASCII spinner and the
current stage. After one second of sustained transfer it shows the rate
over up to two seconds of active windows. For parallel NetSpeed uploads
the preview uses the daemon's cumulative read count across workers. Older
daemons provide a rate only at window completion. Loaded RTT probes leave that
rate visible. Short tests such as the 900 ms Cloudflare quick window can
finish before the first preview. The report always retains the measured
rates. Use `--no-spinner` to disable the spinner while keeping live rows.
Redirecting stderr, `--json`, `--csv` and `--quiet` also disable the spinner.
Use `-v` for individual probes and transfers. `NETSPEED_PROGRESS=1` enables
progress separately on stderr and `NETSPEED_PROGRESS=0` suppresses it.
The text report has no colors or terminal controls. `--no-color` remains
accepted. `--json`, `--csv` and `--quiet` retain their provider-specific
formats. JSON uses ASCII escapes for non-ASCII text.

## Dependencies

Required for throughput and latency:

- a C11 compiler;
- POSIX threads;
- libcurl development files;
- zlib development files;
- pkg-config or `curl-config`.

Required for the exact 1,200-byte packet-loss test:

- libdatachannel with its C API headers and link metadata.

## Build

The Makefile works with GNU make and BSD pmake.

```sh
# Require libdatachannel (WEBRTC=yes by default).
make

# Opt into detection when building on a machine with unknown dependencies.
make WEBRTC=auto

# Explicit HTTP-only build; packet loss is reported unavailable.
make WEBRTC=no
```

The resulting executable is `./netspeed`. The repository-level build copies it
to `bin/netspeed-c` so it can coexist with the Go client.

```sh
../bin/netspeed-c --quick http://localhost:8080

# Negotiate low-CPU streamed zero-fill with a Netspeed daemon.
../bin/netspeed-c --provider netspeed \
  --download-payload zero --download-framing chunked \
  --download-chunk-bytes 65536 --download-flush=false \
  http://localhost:8080

# Measure the public service with its observed payload and framing.
../bin/netspeed-c --provider cloudflare --quick https://speed.cloudflare.com
```

## HTTP transport controls

Strict Netspeed mode validates `/meta.measurementCapabilities`, follows its
advertised same-origin paths and query names, and exposes the normalized result
as `meta.measurementSelection`. The following options select or constrain the
HTTP measurement transport:

```text
--download-payload auto|random|zero
--download-framing auto|fixed|chunked
--download-chunk-bytes N
--download-flush auto|true|false
```

Explicit values fail when the daemon does not advertise support. Measurement
requests disable content decoding, request identity coding and
`no-store, no-transform`, and verify the daemon's payload, framing, chunk,
upload-byte, cache-control, and proxy-buffer diagnostics. Latency uses the
advertised persistent `netspeed.ping.v1` WebSocket echo when its exact path and
16-byte payload contract are present. The C client lets libcurl establish DNS,
TCP, proxy tunnels, and TLS, then uses the connected socket for one unreported
warmup and message-only RTT. Any upgrade, framing, timeout, close, subprotocol,
or echo failure permanently selects the advertised zero-byte HTTP endpoint.
HTTP reports only a reused keep-alive probe when the daemon promises
warm-connection support, and result samples preserve the fallback reason.

Cloudflare mode uses `cloudflare-http-v2`. It behaviorally probes the common
`/__down?bytes=N` endpoint and treats the same options as requirements on the
observed provider defaults. It never sends Netspeed-only discriminator query
keys to force a choice. Leave payload selection on auto for the public service.
An explicit random requirement rejects its ASCII zero response. The C adapter
uses the CA bundle in `SSL_CERT_FILE` when set.

Each worker warms its own connection before the shared transfer window opens.
Idle and loaded probes share a separate connection. JSON records warm samples
and discarded cold attempts. On HTTP 429 the client stops issuing measurements
and reports the rate limit.

On `speed.cloudflare.com`, speed and latency work without a TURN service.
For packet loss, set `--turn-credentials-url` to your credential endpoint.
If it returns only `username` and `credential`, also supply `--turn-url`
with the UDP relay address. Use `--no-packet-loss` for an HTTP-only test.

## Qualification

```sh
# GCC and Clang, protocol units, and protocol-v2 process fixtures.
make check-compilers

# AddressSanitizer and UndefinedBehaviorSanitizer.
make sanitize

# Compare Go and C process results from the repository root.
make -C .. test-parity WEBRTC=no

# Require libdatachannel for exact-frame compilation and units.
make WEBRTC=yes WEBRTC_STATIC=yes protocol-check
```

The repository integration gate runs the complete C client against the real Go
daemon and embedded Pion TURN relay:

```sh
make -C .. c-client WEBRTC=yes WEBRTC_STATIC=yes
NETSPEED_C_CLIENT="$PWD/../bin/netspeed-c" \
NETSPEED_E2E_TURN=1 \
make -C .. integration-c-turn
```

`WEBRTC=no` is useful for platform bring-up and HTTP-core qualification, but an
official C release binary must be built and tested with `WEBRTC=yes`.
