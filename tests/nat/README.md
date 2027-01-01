# Direct and relayed packet paths behind NAT

Three QEMU guests ran Linux 6.12.117 with separate kernels. The client on
10.17.0.2/24 used 10.17.0.1 as its default route. The router masqueraded
the client behind 192.0.2.1/24. The server on 192.0.2.2/24 had no route
back to the private subnet. Only established or related traffic could
cross the router from the server side.

## Results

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
