"""Check the three-VM NetSpeed packet test using Ethernet pcaps from both
router links and the server loopback device. See README.md for the fixture.
"""
import hashlib
import ipaddress
import json
import math
import struct
import sys
from collections import Counter, defaultdict
from pathlib import Path


CLIENT, NAT, SERVER = map(ipaddress.IPv4Address, ("10.17.0.2", "192.0.2.1", "192.0.2.2"))
TURN = 3478


def packets(path, start=24, end=None, with_sequence=False):
    with path.open("rb") as file:
        header = file.read(24)
        if header[:4] != b"\xd4\xc3\xb2\xa1" or int.from_bytes(header[20:], "little") != 1:
            raise ValueError(f"expected little-endian Ethernet pcap in {path}")
        file.seek(start)
        while end is None or file.tell() < end:
            record = file.read(16)
            if not record:
                break
            _, _, size, _ = struct.unpack("<4I", record)
            data = file.read(size)
            if len(data) != size:
                raise ValueError("short capture")
            if data[12:14] != b"\x08\x00":
                continue
            ip = data[14:]
            proto = ip[9]
            if proto not in (6, 17):
                continue
            frame = ip[(ip[0] & 15) * 4:int.from_bytes(ip[2:4], "big")]
            src, dst = struct.unpack("!HH", frame[:4])
            offset = 8 if proto == 17 else (frame[12] >> 4) * 4
            packet = (ipaddress.IPv4Address(ip[12:16]), ipaddress.IPv4Address(ip[16:20]),
                      proto, src, dst, frame[offset:])
            if with_sequence:
                sequence = int.from_bytes(frame[4:8], "big") if proto == 6 else None
                yield (*packet, sequence)
            else:
                yield packet


def tcp_stream(segments):
    # Short captures, one TCP sequence space per connection and direction.
    # Order by signed offset from the first observed segment, including wrap.
    origin = segments[0][0]
    ordered = sorted((((seq - origin + 2**31) % 2**32) - 2**31, data)
                     for seq, data in segments)
    start = ordered[0][0]
    stream = bytearray()
    for seq, data in ordered:
        pos = seq - start
        overlap = min(len(data), len(stream) - pos)
        if overlap < 0 or stream[pos:pos+overlap] != data[:overlap]:
            raise ValueError("gap or conflicting retransmission in TURN/TCP capture")
        stream.extend(data[overlap:])
    return bytes(stream)


def turn_datagrams(data, tcp):
    # ChannelData length excludes the four-byte header and padding.
    if tcp:
        i = 0
        while i + 4 <= len(data):
            channel, size = struct.unpack_from("!HH", data, i)
            if 0x4000 <= channel < 0x8000:
                end = i + 4 + ((size + 3) & ~3)
            elif channel < 0x4000 and data[i+4:i+8] == b"\x21\x12\xa4\x42":
                end = i + 20 + size
            else:
                raise ValueError("invalid TURN/TCP framing")
            if end > len(data):
                raise ValueError("short TURN/TCP record")
            yield from turn_datagrams(data[i:end], False)
            i = end
        if i != len(data):
            raise ValueError("partial TURN/TCP header")
    elif len(data) >= 4 and data[0] >> 6 == 1:
        size = int.from_bytes(data[2:4], "big")
        if len(data) >= size + 4:
            yield data[4:4+size]
    elif data[:2] in (b"\x00\x16", b"\x00\x17"):
        # TURN Send and Data indications carry a STUN DATA attribute.
        i = 20
        while i + 4 <= len(data):
            attr, size = struct.unpack("!HH", data[i:i+4])
            i += 4
            if attr == 0x13 and i + size <= len(data):
                yield data[i:i+size]
            i += (size + 3) & ~3


def fingerprint(data):
    # Large, complete DTLS 1.2 application records only. This excludes
    # ICE, handshake and small SCTP control packets. One application
    # message can span multiple records, so these are not loss counters.
    if len(data) > 500 and data[:3] == b"\x17\xfe\xfd" and 13 + int.from_bytes(data[11:13], "big") <= len(data):
        return hashlib.sha256(data).digest()
    return None


def link(path, start, end, client):
    records, control, traffic = Counter(), [], Counter()
    streams = defaultdict(list)
    for source, target, proto, src, dst, body, seq in packets(path, start, end, with_sequence=True):
        if (source, target) == (client, SERVER):
            direction, port = "up", dst
        elif (source, target) == (SERVER, client):
            direction, port = "down", src
        else:
            continue
        if port == 8080 and proto == 6 and direction == "up" and body.startswith((b"GET /api/", b"POST /api/")):
            control.append(body.split(b" ")[1].split(b"/")[-1].decode("ascii"))
        if port == TURN:
            route = "turn-tcp" if proto == 6 else "turn-udp"
            if proto == 6:
                traffic[route] += 1
                if body:
                    streams[direction, src, dst].append((seq, body))
                continue
            payloads = turn_datagrams(body, False)
        elif proto == 17:
            route, payloads = "direct-udp", [body]
        else:
            continue
        traffic[route] += 1
        for data in payloads:
            digest = fingerprint(data)
            if digest:
                records[route, direction, port, digest] += 1
    for (direction, _, _), segments in streams.items():
        for data in turn_datagrams(tcp_stream(segments), True):
            digest = fingerprint(data)
            if digest:
                records["turn-tcp", direction, TURN, digest] += 1
    return records, control, traffic


def check(root, name, start, end, loopback):
    mode, client = name.split("_")
    route = {"direct": "direct-udp", "turn": "turn-udp", "tcp": "turn-tcp"}[mode]
    lan, _, before = link(root/"lan.pcap", start[0], end[0], CLIENT)
    wan, calls, after = link(root/"wan.pcap", start[1], end[1], NAT)
    if mode == "direct":
        if before["turn-udp"] or before["turn-tcp"]:
            raise ValueError(f"{name} contacted the relay: {calls} {before}")
        if calls != ["offer", "report"]:
            raise ValueError(f"{name} unexpected direct setup sequence: {calls}")
    else:
        if not before["direct-udp"] or after["direct-udp"]:
            raise ValueError(f"{name} did not block direct ICE at the router")
        if mode == "tcp" and (not before["turn-udp"] or after["turn-udp"]):
            raise ValueError(f"{name} did not block TURN/UDP")
        if mode == "tcp" and client == "c":
            if wan or after["turn-tcp"] or calls != ["offer", "cancel", "credentials"]:
                raise ValueError(f"unexpected libjuice fallback: {calls} {after}")
            print(name, "UDP blocked, no measurement")
            return
    if set(after) != {route} or any(k[0] != route for k in wan):
        raise ValueError(f"{name} unexpected traffic: {after}")
    # Use per-direction multiset intersections to avoid matching a duplicated
    # datagram more times than it was captured on the other interfaces.
    matched = lan & wan
    counts = Counter()
    for (_, direction, port, digest), n in matched.items():
        counts[direction] += n if mode == "direct" else min(n, loopback[digest])
    if not counts["up"] or not counts["down"]:
        raise ValueError(f"{name} missing matching bidirectional payloads: {counts}")
    print(name, route, sorted({k[2] for k in matched}), counts["up"], counts["down"],
          "matched across NAT", sum(matched.values()), "of", sum(wan.values()))
    if mode != "direct" and calls != ["offer", "cancel", "credentials", "offer", "report"]:
        raise ValueError(f"{name} unexpected setup sequence: {calls}")


def check_result(row):
    """Reconcile one application result independently of DTLS packetization."""
    name, p = row["case"], row["packetLoss"]
    mode = name.split("_")[0]
    route = {"direct": "direct-udp", "turn": "turn-udp", "tcp": "turn-tcp"}[mode]
    submitted, received = p["sent"], p["received"]
    forward, acks = p["forwardReceived"], p["acknowledgementsSent"]
    scores = [p[k] for k in ("lossPercent", "transactionLossPercent",
                             "forwardLossPercent", "reverseAcknowledgementLossPercent")]
    if name == "tcp_c":
        if (not p.get("unavailable") or p.get("path") or any(score is not None for score in scores)
                or any((submitted, received, forward, acks))):
            raise ValueError(f"{name}: unsupported TCP must stay unavailable")
        return
    if p.get("unavailable") and mode != "tcp":
        if any(score is not None for score in scores):
            raise ValueError(f"{name}: incomplete measurement with loss scores")
        cause = p.get("completion") or p.get("reason") or "no result"
        raise ValueError(f"{name}: incomplete UDP measurement ({cause}, "
                         f"{received}/{submitted} replies)")
    if p.get("path") != route or p["deliveryTransport"] != route.split("-")[1]:
        raise ValueError(f"{name}: expected {route}, got {p.get('path')} over {p['deliveryTransport']}")
    if (p["frameSizeBytes"] != 1200 or p["sendFailures"] or p["ackSendFailures"]
            or p["invalidFrames"] or p["submitted"] != submitted or p["forwardSent"] != submitted
            or p["acknowledgementsReceived"] != received
            or not 0 <= received <= acks == forward <= submitted):
        raise ValueError(f"{name}: inconsistent frame or counters")
    if (p["completion"] == "acknowledged") != (submitted == received):
        raise ValueError(f"{name}: completion disagrees with receipts")
    if mode == "tcp":
        if (submitted != 8 or not received or p.get("connectivity") != "verified"
                or not p.get("unavailable") or any(score is not None for score in scores)):
            raise ValueError(f"{name}: expected a verified eight-probe diagnostic with null loss")
    else:
        if submitted != 1000 or p.get("unavailable") or p["completion"] not in ("quiet", "acknowledged"):
            raise ValueError(f"{name}: incomplete UDP measurement")
        transaction = (submitted - received) * 100 / submitted
        expected = [transaction, transaction, (submitted - forward) * 100 / submitted,
                    (acks - received) * 100 / acks if acks else None]
        for got, want in zip(scores, expected, strict=True):
            if got != want and (got is None or want is None or not math.isclose(got, want, abs_tol=1e-6)):
                raise ValueError(f"{name}: loss {got} disagrees with counters ({want})")
    print(name, p["completion"], submitted, forward, acks, received)


def main(root):
    loopback = Counter()
    for src, dst, proto, _, _, payload in packets(root/"local.pcap"):
        if src == dst == SERVER and proto == 17:
            digest = fingerprint(payload)
            if digest:
                loopback[digest] += 1
    rows = [line.split() for line in (root/"times").read_text().splitlines()]
    remaining = {f"{mode}_{client}" for mode in ("direct", "turn", "tcp")
                 for client in ("go", "c", "browser", "nice")}
    results = None
    if (root/"results.json").exists():
        items = json.loads((root/"results.json").read_text())
        results = {item["case"]: item for item in items}
        if len(items) != len(remaining) or results.keys() != remaining:
            raise ValueError("expected one client result per capture range")
    failures = []
    for first, last in zip(rows[::2], rows[1::2], strict=True):
        name = first[0]
        if last[0] != "end" or name not in remaining:
            raise ValueError(f"unrecognized capture range {first} to {last}")
        remaining.remove(name)
        # Continue inspecting the other captures, but fail the overall check
        # even when only one client timed out or returned invalid counters.
        try:
            check(root, name, list(map(int, first[1:])), list(map(int, last[1:])), loopback)
        except ValueError as error:
            failures.append(str(error))
        if results is not None:
            try:
                check_result(results[name])
            except ValueError as error:
                failures.append(str(error))
    if remaining:
        failures.append(f"missing runs: {remaining}")
    if failures:
        raise SystemExit("\n".join(failures))


if __name__ == "__main__":
    main(Path(sys.argv[1]))
