# Netspeed native C client

This directory contains the first-class native C implementation of Netspeed
measurement protocol v2. It is intended to produce results equivalent to the Go
`cmd/netspeed` client while using libcurl for HTTP and libdatachannel for the
exact WebRTC packet test.

The canonical feature and qualification matrix is
[`../C_CLIENT_PARITY.md`](../C_CLIENT_PARITY.md). The wire and statistical
contract is [`../MEASUREMENT_PROTOCOL_V2.md`](../MEASUREMENT_PROTOCOL_V2.md).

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

The default is a plain, aligned report. On nonempty lines, the field name
occupies the first 18 columns. The value starts at column 21. Download and
upload show the p90 of verified windows. Idle RTT is the median, and loaded
RTT is p90. The min, average, maximum and count use the corresponding
samples after latency preprocessing. The 100 kB and 1 MB lines show mean
calibration speeds. Each window lists its actual elapsed time, flows,
request count and verified bytes. Missing results use `N/A`.

```sh
./netspeed --server http://localhost:8080 | awk '$1 == "Download" && $3 == "Mbps" {print $2}'
```

Use `-v` for individual probes, calibration transfers and live progress on
stderr. `NETSPEED_PROGRESS=1` enables progress separately, and
`NETSPEED_PROGRESS=0` suppresses it. The text report has no colors or
terminal controls. `--no-color` remains accepted. For structured output use
`--json`, `--csv` or `--quiet`.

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
# Auto-detect libdatachannel.
make

# Require the complete packet-test build.
make WEBRTC=yes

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

# Require a Cloudflare-compatible endpoint's observed default to be random.
../bin/netspeed-c --provider cloudflare \
  --download-payload random https://speed.cloudflare.com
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
keys to force a choice. Idle and loaded latency use dedicated persistent
libcurl sessions; cold attempts are discarded and reuse evidence is included in
JSON output.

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
