"""Check the three-VM NetSpeed packet test using Ethernet pcaps from both
router links and the server loopback device. See README.md for the fixture.
"""
import hashlib
import ipaddress
import struct
import sys
from collections import Counter
from pathlib import Path


CLIENT, NAT, SERVER = map(ipaddress.IPv4Address, ("10.17.0.2", "192.0.2.1", "192.0.2.2"))
TURN = 3478


def packets(path, start=24, end=None):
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
            yield (ipaddress.IPv4Address(ip[12:16]), ipaddress.IPv4Address(ip[16:20]),
                   proto, src, dst, frame[offset:])


def turn_datagrams(data, tcp):
    # A TURN ChannelData length excludes the four-byte header and padding.
    # For TCP use only intact records within one segment. A split or
    # snaplen-truncated record cannot prove a match and is never counted.
    if tcp:
        i = data.find(b"\x17\xfe\xfd", 4)
        while i >= 4:
            channel, size = struct.unpack("!HH", data[i-4:i])
            if 0x4000 <= channel < 0x8000 and i + size <= len(data):
                yield data[i:i+size]
            i = data.find(b"\x17\xfe\xfd", i+1)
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
    for source, target, proto, src, dst, body in packets(path, start, end):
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
            payloads = turn_datagrams(body, proto == 6)
        elif proto == 17:
            route, payloads = "direct-udp", [body]
        else:
            continue
        traffic[route] += 1
        for data in payloads:
            digest = fingerprint(data)
            if digest:
                records[route, direction, port, digest] += 1
    return records, control, traffic


def check(root, name, start, end, loopback):
    mode, client = name.split("_")
    route = {"direct": "direct-udp", "turn": "turn-udp", "tcp": "turn-tcp"}[mode]
    lan, _, before = link(root/"lan.pcap", start[0], end[0], CLIENT)
    wan, calls, after = link(root/"wan.pcap", start[1], end[1], NAT)
    if mode == "direct":
        if calls != ["offer", "report"] or before["turn-udp"] or before["turn-tcp"]:
            raise ValueError(f"{name} contacted the relay: {calls} {before}")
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
        if calls != ["offer", "cancel", "credentials", "offer", "report"]:
            raise ValueError(f"{name} unexpected setup sequence: {calls}")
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
    for first, last in zip(rows[::2], rows[1::2], strict=True):
        name = first[0]
        if last[0] != "end" or name not in remaining:
            raise ValueError(f"unrecognized capture range {first} to {last}")
        remaining.remove(name)
        check(root, name, list(map(int, first[1:])), list(map(int, last[1:])), loopback)
    if remaining:
        raise ValueError(f"missing runs: {remaining}")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
