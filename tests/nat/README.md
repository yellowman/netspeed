# Direct and relayed packet paths behind NAT

Three QEMU guests ran Linux 6.12.117 with separate kernels. The client on
10.17.0.2/24 used 10.17.0.1 as its default route. The router masqueraded
the client behind 192.0.2.1/24. The server on 192.0.2.2/24 had no route
back to the private subnet. Only established or related traffic could
cross the router from the server side.

## Results

One pass per cell, with no retries. The browser was Chromium 156.0.8078.79.
The C binaries used the same source and libdatachannel 0.24.5 with either
the pinned libjuice backend or libnice 0.1.22. All successful UDP tests
reconciled 1,000 probes, 1,000 daemon receipts, 1,000 acknowledgements
sent and 1,000 acknowledgements received. The table shows the server-side
destination port and matched large encrypted records in each direction.

| Client | Direct UDP port | Direct up / down | TURN/UDP 3478 up / down | TURN/TCP 3478 up / down |
| --- | ---: | ---: | ---: | ---: |
| Chromium | 52923 | 1008 / 1000 | 1004 / 1000 | 1001 / 989 |
| Go | 45021 | 1000 / 1000 | 1000 / 1000 | 985 / 940 |
| C, libjuice | 39154 | 1000 / 1000 | 1000 / 1000 | Unsupported |
| C, libnice | 52572 | 1000 / 1000 | 1000 / 1000 | 808 / 720 |

For direct UDP, each matched payload was captured on both sides of the
router. There were **zero credential requests and zero packets on port
3478**. For TURN, each count requires a matching encrypted datagram
inside the TURN framing on both router interfaces and on the server's
local UDP hop between the relay allocation and the WebRTC peer. The
server capture recorded 51,246 packets with zero kernel capture drops.
The router dropped 69 packets during the direct-blocked phase and 89
during the all-UDP-blocked phase.

Frame counts are independent of application counters. SCTP fragmentation,
control traffic and TCP segmentation affect the number of matchable
records. The TCP check counts only complete ChannelData records within a
captured segment. The test uses plain TURN/TCP, with WebRTC DTLS inside.
It does not decrypt payloads or estimate packet loss from capture counts.

With all UDP blocked, Go received 1,000 acknowledgements, Chromium 999,
and C with libnice 379, each out of 1,000 submitted. For libnice the
daemon had received 781 and sent 781 acknowledgements by report time.
The median acknowledged RTT was 6.97 seconds, longer than the three-second
drain. These are deadline-limited delivery counts in virtual machines.
No client scored TCP as UDP loss. The default C backend correctly reported
unavailable with zero probes. Earlier exploratory runs had some missing
UDP acknowledgements, including 996/1,000 on C direct and 933/1,000 on
Go through TURN. Neither triggered a fresh run on another path.

## Reproduction

Use two independent Ethernet links and enable IPv4 forwarding on the
router. On the router use an nftables postrouting NAT chain with
`oifname eth1 ip saddr 10.17.0.0/24 masquerade`. Set the forward chain
policy to drop, accept packets from eth0 and accept established or related
packets from eth1. Use a disposable test environment. The capture includes
HTTP signaling and temporary credentials, so keep the raw pcaps private.

On the server copy [packet.html](packet.html) into a temporary copy of
the web root as `nat.html`. This fixture invokes the production packet
stage and keeps WebRTC, HTTP signaling and all 1,000 probes live. Use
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
as `lan.pcap` and `wan.pcap` and server loopback with
`tcpdump -n -i lo -s 1600 -w local.pcap udp`. Use little-endian pcap.
Keep a file called `times` containing byte offsets at packet boundaries,
two lines per run. Each line is a label, LAN file size and WAN file size,
space separated. Start labels use `direct`, `turn` or `tcp` followed by
an underscore and `go`, `c`, `browser` or `nice`. End labels are `end`.
For example, the first run used these offsets.

```text
direct_go 1248 1142
end 10098431 10097631
```

Run `python3 tests/nat/verify.py CAPTURE_DIRECTORY` with Python 3.10 or
newer. [verify.py](verify.py) checks the control sequence, allowed
transports, private and translated source addresses and matching SHA-256
payloads in both directions. Compare its output with the JSON counters.
