#!/usr/bin/env python3
"""Verify gallery build result from CI."""

import json
import sys

def verify_gallery(result_file: str):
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

    # Should have exactly 5 photos
    if stats['frames'] != 5:
        print(f"FAIL: Expected 5 frames, got {stats['frames']}")
        sys.exit(1)

    if stats['quality'] < 25 or stats['quality'] > 92:
        print(f"FAIL: Quality out of range (quality={stats['quality']})")
        sys.exit(1)

    print(f"OK: {stats['frames']} photos, Q{stats['quality']}, {stats['flashSectorsKb']} KB flash")
    sys.exit(0)

if __name__ == '__main__':
    if len(sys.argv) != 2:
        print("Usage: verify_gallery.py <result_json_file>")
        sys.exit(1)
    verify_gallery(sys.argv[1])