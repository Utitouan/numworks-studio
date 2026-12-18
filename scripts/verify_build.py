#!/usr/bin/env python3
"""Verify video build result from CI."""

import json
import sys

def verify_build(result_file: str):
    with open(result_file) as f:
        data = json.load(f)

    if not data.get('ok'):
        print(f"FAIL: Build failed: {data.get('error')}")
        sys.exit(1)

    stats = data['stats']
    print(f"Stats: {json.dumps(stats, indent=2)}")

    # Flash limit check
    if stats['flashSectorsKb'] > 2496:
        print(f"FAIL: Flash overflow: {stats['flashSectorsKb']} KB > 2496 KB")
        sys.exit(1)

    # Basic sanity checks
    if stats['frames'] <= 0:
        print(f"FAIL: No frames encoded (frames={stats['frames']})")
        sys.exit(1)

    if stats['fps'] <= 0:
        print(f"FAIL: FPS is zero or negative (fps={stats['fps']})")
        sys.exit(1)

    if stats['quality'] < 20 or stats['quality'] > 94:
        print(f"FAIL: Quality out of range (quality={stats['quality']})")
        sys.exit(1)

    print(f"OK: {stats['frames']} frames, {stats['fps']} FPS, {stats['flashSectorsKb']} KB flash, Q{stats['quality']}")
    sys.exit(0)

if __name__ == '__main__':
    if len(sys.argv) != 2:
        print("Usage: verify_build.py <result_json_file>")
        sys.exit(1)
    verify_build(sys.argv[1])