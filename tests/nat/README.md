# Direct and relayed packet paths behind NAT

Three QEMU guests ran Linux 6.12.117 with separate kernels. The client on
10.17.0.2/24 used 10.17.0.1 as its default route. The router masqueraded
the client behind 192.0.2.1/24. The server on 192.0.2.2/24 had no route
back to the private subnet. Only established or related traffic could
cross the router from the server side.

## Direct channel setup

All 12 cases passed the unchanged path and result checks in one run.
There was one invocation per cell with no retries, substituted results
or timeout increases. The four UDP runs on each path used 1,000 probes.
The TCP diagnostic has no loss score. Libjuice passed its negative check
by leaving delivery unavailable when the router blocked all UDP.

| Client | Direct UDP | TURN/UDP | TURN/TCP |
| --- | ---: | ---: | ---: |
| Go | 1,000 / 1,000 | 1,000 / 1,000 | 8 / 8 |
| C, libjuice | 1,000 / 1,000 | 1,000 / 1,000 | Unsupported |
| Chromium | 1,000 / 1,000 | 1,000 / 1,000 | 8 / 8 |
| C, libnice | 1,000 / 1,000 | 1,000 / 1,000 | 8 / 8 |

All 8,010 large TURN/UDP and 48 large TURN/TCP DTLS records matched
on both sides of NAT and at the server relay socket. Neither guest
recorded a UDP receive-buffer drop in the entire matrix. The embedded
TURN socket drop counter stayed at zero.

### Direct captures

All four direct sessions requested
only an offer and a report. There were no relay credentials, allocations
or port 3478 packets. The router captures matched in both directions for
every large DTLS record. Application counts come from the endpoints because
a message can span multiple transport records.

| Client | First large DTLS record (ms) | Large records across NAT | Unique replies |
| --- | ---: | ---: | ---: |
| Go | 492 | 2,000 | 1,000 / 1,000 |
| C, libjuice | 536 | 2,000 | 1,000 / 1,000 |
| Chromium | 720 | 2,007 | 1,000 / 1,000 |
| C, libnice | 311 | 2,000 | 1,000 / 1,000 |

Times start at the first ICE check on the WAN capture. Before data the
clients initiated two or three checks each. The daemon initiated none.
The 10 ms target was unchanged. The first-to-last submission times were
12.621 s for Go, 11.762 s for libjuice, 25.115 s for Chromium and
12.613 s for libnice. Chromium's largest send gap was 446 ms.

### Changes since 0832869

Go and libnice both established two-way traffic but ran out of setup
time before submitting a direct probe. Go successfully fell back. The
last libnice error described a fallback peer whose selected pair was
direct despite the requested relay policy. The client still rejects such
a pair. The new peers agree on the stream in signaling and skip the
channel-open exchange. Go and the daemon also agreed on SCTP initialization
in SDP. Chromium and the two C builds used ordinary SCTP.

Chromium previously stopped while waiting for its send buffer to drain
with 487 unique echoes after 538 submissions. The return capture showed
538 large records crossing the router. The browser can now use a validated
advance of the highest echoed sequence to submit one due probe during a
buffer wait. The hard buffer limit, pacing interval and deadlines still apply.

An intermediate full matrix at 2938e14 passed 11 of 12 checks. Libjuice
reached encrypted traffic but timed out opening the direct channel. Go
logged 994 replies and the guest recorded 18 UDP receive-buffer drops.
Chromium recorded 998 replies via TURN/UDP with nine guest receive-buffer
drops. Datagram errors cannot be mapped one for one to missing echoes.

The next build uses ICE Lite for negotiated direct sessions on a single
bound server with no external ICE servers. This removes redundant server
checks. Go also applies its receive-buffer request to sockets created by
interface discovery. Previously only bound and relay sockets received it.
Each build used the same guest configuration, deadlines and capture
verifier. Host CPU availability varied, so timings from different runs
are not a controlled performance comparison.

## UDP receive queues and sender pacing at 0832869

One invocation per case, with no retries or replacements. All four
TURN/UDP cases completed with 1,000 unique probes received by the daemon,
1,000 ACKs submitted and 1,000 unique replies at the client. The direct
phase failed three path or completion checks. The overall verifier
therefore exits nonzero. All deadlines and loaded-window requirements
were unchanged.

| Client | Direct UDP | TURN/UDP | TURN/TCP |
| --- | --- | ---: | --- |
| Go | Timed out opening, used TURN/UDP | 1,000 / 1,000 | 8 / 8 |
| C, libjuice | 1,000 / 1,000 | 1,000 / 1,000 | Unsupported |
| Chromium | Backlog, 487 / 538 | 1,000 / 1,000 | 8 / 8 |
| C, libnice | Could not verify selected path | 1,000 / 1,000 | 8 / 8 |

The three direct failures are distinct. Go's first encrypted application
record followed its first ICE check by 2.665 seconds. Teardown began at
2.945 seconds. Its fallback exchanged 1,000 probes successfully, which
does not satisfy the direct case. Chromium stayed direct and stopped
after 538 submissions when the send buffer failed to drain. It left
loss unavailable. The libnice build canceled the direct attempt and
both relay negotiations before measurement. CPU steal on the outer
host frequently exceeded 60% during the direct phase. These timings
include emulation and scheduling delays.

### TURN/UDP timing

These durations are between the first and last client submission. The
last two columns count probes delayed by each check. No frame was retried.

| Client | Duration (s) | Largest gap (ms) | Reply feedback | Local send buffer |
| --- | ---: | ---: | ---: | ---: |
| Go | 38.696 | 1,066 | 0 | 35 |
| C, libjuice | 20.531 | 302 | 250 | 0 |
| Chromium | 43.813 | 888 | 4 | 212 |
| C, libnice | 26.789 | 440 | 343 | 0 |

Separate native loopback checks using the embedded TURN/UDP server
received 1,000 of 1,000 replies in Chromium, Go and the libjuice C build.
All three recorded zero waits of either kind. First-to-last submission
times were 10.027, 11.216 and 10.769 seconds respectively, against a
9.990 second target. These checks used the production packet stages
with direct setup disabled and are excluded from the NAT matrix.

The router dropped 65 direct checks during the TURN/UDP phase and 85
datagrams when all outbound UDP was blocked. The large encrypted records
below matched across both router interfaces and the server loopback.

| Client | TURN/UDP up / down | TURN/TCP up / down |
| --- | ---: | ---: |
| Go | 1,000 / 1,000 | 8 / 8 |
| C, libjuice | 1,000 / 1,000 | Unsupported |
| Chromium | 1,003 / 1,000 | 8 / 8 |
| C, libnice | 1,000 / 1,000 | 8 / 8 |

The server capture recorded 35,438 packets with zero capture drops.
Both guests recorded zero UDP receive-buffer errors and the TURN/UDP
listener logged zero socket drops. Only application counts determine
loss. For example, 538 large downstream records crossed the router
during the failed direct browser run, but JavaScript had validated only
487 replies when it stopped.

### Earlier builds

An additional pass before the final accounting changes returned all
4,000 TURN/UDP replies. The direct phase exposed a bug when the Go
client context expired after sending probes. The JSON had lost all
local counts. The client now keeps them and leaves loss unavailable.
The C client now copies the local buffer-wait count along with its other
pacing fields when constructing a result. Each build was tested separately.

## Earlier results at 046009a

One pass per cell with no retries. The browser was Chromium 156.0.8078.79.
The C builds used libdatachannel 0.24.5 with either the pinned libjuice
backend or libnice 0.1.22. All four direct tests and all three supported
TCP checks completed. **Three TURN/UDP tests were incomplete.** The
verifier exits nonzero for this capture set. A blocked UDP-only client
is the expected outcome for the last libjuice case.

The table gives unique client replies / data-channel submissions.
Only completed UDP tests produce loss percentages.

| Client | Direct UDP | TURN/UDP | TURN/TCP |
| --- | ---: | --- | ---: |
| Chromium | 1,000 / 1,000 | 763 / 767, session expired | 8 / 8 |
| Go | 1,000 / 1,000 | 1,000 / 1,000 | 8 / 8 |
| C, libjuice | 1,000 / 1,000 | 989 / 1,000, drain deadline | Unsupported |
| C, libnice | 1,000 / 1,000 | 708 / 1,000, ACK backlog | 8 / 8 |

### Capture checks

These counts are large encrypted DTLS records matched across the router
and, for each TURN path, also on the server's relay-to-peer UDP hop.
TCP sequence numbers allow reassembly across segment boundaries.
The table includes the destination port and matched records up / down.

| Client | Direct port | Direct UDP | TURN/UDP 3478 | TURN/TCP 3478 |
| --- | ---: | ---: | ---: | ---: |
| Chromium | 47764 | 1,005 / 1,000 | 772 / 763 | 8 / 8 |
| Go | 53772 | 1,000 / 1,000 | 1,000 / 1,000 | 8 / 8 |
| C, libjuice | 46564 | 1,000 / 1,000 | 990 / 989 | Unsupported |
| C, libnice | 48310 | 1,000 / 1,000 | 741 / 720 | 8 / 8 |

Direct UDP required zero credential requests and zero traffic on port
3478. The router dropped 60 datagrams during the direct-blocked phase
and 80 during the all-UDP-blocked phase. The server capture recorded
26,072 packets with zero kernel capture drops. The 48 TCP diagnostic
records matched at all three observation points. SCTP fragmentation
and control traffic can affect the record counts. The capture method
does not decrypt payloads or estimate loss from record counts.

### Incomplete TURN/UDP results

- The default C build submitted 1,000 messages. All 1,000 large outbound
  records matched across NAT. Ten consecutive records (886 through 895
  in capture order) had no matching relay-to-peer record. The daemon
  counted 989 unique probes and submitted 989 replies. The client
  received all 989. Its final reply crossed the router 366 ms before
  the report. The six-second drain expired while replies were arriving.
- Chromium submitted 767 probes. The daemon closed the session at age
  126.94 seconds under its 120-second lifetime limit. It logged 763
  unique probes and Chromium received 763 replies. The browser canceled
  instead of filing a report. Its exported zero daemon counters are
  placeholders for a missing report.
- The libnice C build submitted 1,000 messages. The outside router
  interface saw 749 large outbound records, ten after the HTTP report
  began. The daemon counted 722 unique probes and submitted 722 replies.
  At completion the client had 708 replies and the daemon reported
  16,800 buffered bytes, equivalent to 14 frames. The client reported
  zero locally buffered bytes despite ongoing traffic.

The captures localize gaps to stages of these runs. They do not establish
why each missing record failed to reach the next stage.

### Diagnosing UDP queueing

The original runs targeted 10 ms between probes. The earlier successful
TURN/UDP captures already spanned 19.4 seconds for libjuice, 24.7 for
libnice and 49.4 for Chromium from first to last large outbound DTLS
record. The failing captures spanned 33.4, 62.6 and 123.7 seconds
respectively. Chromium chained a new timer after every send, accumulating
timer and callback delay until the session expired. Monotonic deadlines
and wakeups from incoming replies let it use already due slots.

Matching smaller encrypted records as well as large records exposed
three gaps between the outside router interface and the server loopback.
The libjuice gap spanned 24 DTLS records and the libnice gaps spanned
11 and 53. To test the receive queue, a separate experiment sent
zero-filled datagrams with the same size patterns as the bursts around
those gaps, with the receiver held until each burst ended.

| Datagrams in burst | Drops with 212,992 bytes | Drops with 425,984 bytes |
| ---: | ---: | ---: |
| 117 | 2 | 0 |
| 110 | 0 | 0 |
| 162 | 45 | 0 |

Linux recorded 47 receive-buffer errors. The larger size was the effective
buffer after requesting 1 MiB on each socket. The experiment reproduces
a source of drops. The original runs lacked kernel drop counters, so we
cannot assign every lost record to socket overflow.

A separate intermediate build with larger receive queues and reply
feedback completed both C relay tests. Chromium hit the 64-frame
send-buffer limit on direct UDP (20 replies to 91 submissions) and
TURN/UDP (50 of 108). Go hit it on TURN/UDP with 856 replies to 886
submissions. Both guests recorded zero UDP receive-buffer errors. The
number of unreturned probes could not predict local buffer occupancy.
The clients now use the transport's low-water event independently of
reply feedback. See [the pacing rules](../../MEASUREMENT_PROTOCOL_V2.md#61-transport-and-semantics).

## Investigating the old libnice result

A separate instrumented build ran the **old** 1,000-probe TURN/TCP
workload with two and four workers in alternation. Each sample counted
large records entering SCTP, reassembled messages, scheduled receive
tasks, and DTLS workers entering and leaving the receive lock. The table
shows the largest sampled gap between records passed through SCTP input
and messages delivered to the channel, plus application receipts at the
old three-second cutoff. These are observations from this workload.
Fragmentation can change the ratio of records to messages.

| Run | Workers | Largest gap | Replies by cutoff | Eventually delivered |
| --- | ---: | ---: | ---: | ---: |
| 1 | 2 | 84 | 1,000 | 1,000 |
| 2 | 4 | 3 | 1,000 | 1,000 |
| 3 | 2 | 535 | 465 | 1,000 |
| 4 | 4 | 1 | 825 | 1,000 |

The second pair ran with concurrent build work on the host. In run 3,
libnice continued receiving. At 70.886 seconds, all 1,000 large records
had passed through SCTP input. Only 465 messages had reached the callback.
The DTLS receive task had entered 60 times, acquired the lock 59 times and
returned 58 times. One worker held the lock and the other waited for it.
SCTP had queued 13 receive tasks and started only 12. As soon as a worker
became free, the last task ran. All replies reached the callback by
73.035 seconds. The old C accounting discarded 335 of them because their
RTT was at least 30 seconds.

The four-worker minimum in the C client addresses callback starvation.
Run 4 also shows that data can still be in transit at a fixed deadline.
The eight-probe diagnostic checks connectivity without assigning any
loss percentage to a reliable relay hop.

## Reproduction

Use two independent Ethernet links and enable IPv4 forwarding on the
router. On the router use an nftables postrouting NAT chain with
`oifname eth1 ip saddr 10.17.0.0/24 masquerade`. Set the forward chain
policy to drop, accept packets from eth0 and accept established or related
packets from eth1. Use a disposable test environment. The capture includes
HTTP signaling and temporary credentials, so keep the raw pcaps private.

On the server copy [packet.html](packet.html) into a temporary copy of
the web root as `nat.html`. This fixture invokes the production packet
stage with live WebRTC and HTTP signaling. The UDP tests submit 1,000
probes each and TURN/TCP submits eight. Use
these options to bound bulk work in emulation and allow one active
negotiation per client. Neither transport is forced.

```sh
netspeedd -listen 192.0.2.2:8080 -web-dir /web -log \
  -max-bytes 1048576 -max-client-transfers 2 -client-quota-bytes 0 \
  -max-client-webrtc-sessions 1
```

Before starting any client, confirm the HTTP socket is listening and
tcpdump is capturing on the server. A fixed boot delay once let the
first metadata request precede the listener. That launch was stopped
during the C direct test. Record the UDP rows in `/proc/net/snmp` on
the client and server before testing and after each case. Also record
the drop count on the UDP 3478 socket in `/proc/net/udp` on the server.

Run the Go client, C client, browser and libnice C build in that order for
each of the three phases. Use `--provider netspeed --server http://192.0.2.2:8080
--download-only --quick --json --timeout 85s` on the CLIs. Open
`http://192.0.2.2:8080/nat.html` in the browser guest. Inspect the packet
result and the selected pair. The full UI is covered separately by the
Playwright suite.

1. Run with unrestricted outbound UDP.
2. Insert `iifname eth0 udp dport != 3478 counter drop` before the accept
   rule. Require a failed direct attempt, cancellation, credentials,
   a new relay offer and one report.
3. Insert `iifname eth0 meta l4proto udp counter drop` first. Verify that
   the selected TCP hop is diagnostic only, or delivery is unavailable.

Record Ethernet pcaps on both sides of the router with QEMU filter-dump
with `maxlen=65535` as `lan.pcap` and `wan.pcap` and server loopback with
`tcpdump -n -i lo -s 1600 -w local.pcap udp`. Use little-endian pcap.
Keep a file called `times` containing byte offsets at packet boundaries,
two lines per run. Each line is a label, LAN file size and WAN file size,
space separated. Start labels use `direct`, `turn` or `tcp` followed by
an underscore and `go`, `c`, `browser` or `nice`. End labels are `end`.
For example, the first run used these offsets.

```text
direct_go 1228 1248
end 12407490 12406760
```

Run `python3 tests/nat/verify.py CAPTURE_DIRECTORY` with Python 3.10 or
newer. [verify.py](verify.py) checks the control sequence, allowed
transports, private and translated source addresses and matching SHA-256
payloads in both directions. To verify application counts as well, put a JSON array in `results.json`
in the same directory. Each entry has a `case` such as `direct_go` and the
client's `packetLoss` object. The verifier checks for exactly one result
per case, reconciles both directions and checks the loss calculations.
TCP must verify connectivity with null loss. The UDP-only C build must
report unavailable when the router blocks all UDP.
