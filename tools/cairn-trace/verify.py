#!/usr/bin/env python3
"""Check a CAIRN Trace record without running any of CAIRN's code.

    python3 verify.py trace.jsonl [a-head-hash-you-noted]

The whole rule: hash = SHA-256(previous hash + the record without its hash, as
JSON with keys sorted and no spaces). The first previous hash is 64 zeros. It is
short so that you can read it, or write your own instead.

This answers "has it been changed?" only. It cannot say whether anything was
missed, or whether the whole file was rebuilt, unless you give it a hash that
you noted earlier.
"""
import hashlib
import json
import sys

previous, count, seen, bad = "0" * 64, 0, set(), []
with open(sys.argv[1], encoding="utf-8") as lines:
    for number, line in enumerate(lines, 1):
        if not line.strip():
            continue
        try:
            record = json.loads(line)
            claimed = record.pop("hash")
        except (ValueError, KeyError, TypeError, AttributeError):
            bad.append(f"line {number}: not a record")
            continue
        body = json.dumps(record, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        if record.get("prev") != previous:
            bad.append(f"line {number}: does not follow the record before it")
        if hashlib.sha256((str(record.get("prev")) + body).encode("utf-8", "surrogatepass")).hexdigest() != claimed:
            bad.append(f"line {number}: contents do not match the hash")
        previous, count = claimed, count + 1
        seen.add(claimed)

if len(sys.argv) > 2 and sys.argv[2].lower() not in seen:
    bad.append("the hash you noted is not in this record")
print("\n".join(bad) if bad else f"unchanged: {count} records, head {previous}")
sys.exit(1 if bad else 0 if count else 2)
