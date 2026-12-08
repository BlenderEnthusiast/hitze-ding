"""Re-time Stratum's existing campus routes. Run only after changing the school timetable."""
from array import array
from collections import defaultdict
import gzip
import json
import math
from pathlib import Path
import random
import struct
import sys

ASSET = Path(__file__).resolve().parents[2] / "models/crowd/campus-schule-v2.bin.gz"
WINDOWS = (
    (("07:30", "19:00"),),  # A few people stay after school.
    (("07:30", "16:20"),),  # Regular school traffic.
    (("07:45", "08:00"), ("09:30", "09:45"), ("11:20", "11:35"), ("13:10", "13:25")),
)


def seconds(clock):
    hours, minutes = map(int, clock.split(":"))
    return (hours * 60 + minutes) * 60


def make_visits(actors, routes, day_start):
    rng = random.Random(413052)
    windows = [[(seconds(a) - day_start, seconds(b) - day_start) for a, b in band] for band in WINDOWS]
    meetings = defaultdict(list)
    walks = []
    visits = [[] for _ in actors]

    def duration(actor, key):
        first, count = actor[key]
        return routes[4 * (first + count - 1) + 3] * .01 / actor["speed"] if count else 0

    for idx, actor in enumerate(actors):
        inbound, outbound = duration(actor, "inbound"), duration(actor, "outbound")
        if actor["group"] < 0:
            walks.append((idx, inbound))
        else:
            meetings[actor["group"]].append((idx, inbound, outbound))

    for members in meetings.values():
        band = actors[members[0][0]]["band"]
        for start, end in windows[band]:
            next_meeting = start + rng.randrange(16)
            while next_meeting < end:
                entries = [next_meeting + rng.randrange(17) for _ in members]
                arrival = max(entry + inbound for entry, (_, inbound, _) in zip(entries, members))
                departure = arrival + rng.uniform(140, 310)
                leaves = [departure + rng.uniform(-10, 12) for _ in members]
                finish = max(leave + outbound for leave, (_, _, outbound) in zip(leaves, members))
                # Leave enough time for the last group to walk back to its exits.
                last = end - finish < max(inbound + outbound for _, inbound, outbound in members) + 85
                if last:
                    leaves = [end - outbound - rng.uniform(1, 20) for _, _, outbound in members]
                for entry, leave, (idx, inbound, _) in zip(entries, leaves, members):
                    talking = int(leave - entry - inbound)
                    if talking > 0:
                        visits[idx].append((entry, talking))
                if last:
                    break
                next_meeting = math.ceil(finish + rng.uniform(6, 19))

    for idx, travel in walks:
        for start, end in windows[actors[idx]["band"]]:
            entry = start + rng.randrange(24)
            while entry + travel <= end:
                visits[idx].append((entry, 0))
                entry += math.ceil(travel) + rng.randrange(5, 28)
    return visits


def main():
    data = gzip.decompress(ASSET.read_bytes())
    magic, length = struct.unpack_from("<4sI", data)
    if magic != b"SFP1":
        raise ValueError("Unrecognized campus asset")
    meta = json.loads(data[8:8 + length])
    payload = data[8 + length:]
    offset, count = meta["sections"]["points"]
    routes = array("h")
    routes.frombytes(payload[offset:offset + 2 * count])
    if sys.byteorder != "little":
        routes.byteswap()
    start, end = meta["start"], meta["end"]
    if any(not start <= seconds(a) < seconds(b) <= end for band in WINDOWS for a, b in band):
        raise ValueError("Set windows within the opening hours of the campus asset")
    visits = make_visits(meta["actors"], routes, start)
    # The timetable is the last binary section. Rig, clips and paths stay byte-identical.
    offset, old_count = meta["sections"]["visits"]
    if offset + old_count * 2 != len(payload):
        raise ValueError("Unexpected timetable layout")
    packed = array("H")
    for actor, times in zip(meta["actors"], visits):
        actor["visits"] = [len(packed) // 2, len(times)]
        for entry, dwell in times:
            packed.extend((entry, dwell))
    if sys.byteorder != "little":
        packed.byteswap()
    meta["sections"]["visits"] = [offset, len(packed)]
    header = json.dumps(meta, separators=(",", ":"), ensure_ascii=True).encode("ascii")
    header += b" " * (-len(header) % 4)
    output = struct.pack("<4sI", magic, len(header)) + header + payload[:offset] + packed.tobytes()
    tmp = ASSET.with_suffix(".tmp")
    tmp.write_bytes(gzip.compress(output, compresslevel=9, mtime=0))
    tmp.replace(ASSET)
    print(f"{len(packed) // 2} visits, {ASSET.stat().st_size:,} bytes")


if __name__ == "__main__":
    main()
