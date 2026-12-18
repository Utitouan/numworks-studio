#!/usr/bin/env python3
"""Generate synthetic test video for CI."""

import numpy as np
from PIL import Image
import os
import subprocess

os.makedirs('tests/fixtures/frames', exist_ok=True)

frames = []
for i in range(30):
    arr = np.zeros((240, 320, 3), dtype=np.uint8)
    if i < 10:
        # Checkerboard pattern
        arr[::16, ::16] = [255, 255, 255]
        arr[8::16, 8::16] = [255, 255, 255]
    elif i < 20:
        # Moving gradient
        for y in range(240):
            for x in range(320):
                arr[y, x] = [(x + i*4) % 256, (y + i*2) % 256, (x + y + i) % 256]
    else:
        # Static gray
        arr[:, :] = [128, 128, 128]
    frames.append(Image.fromarray(arr, 'RGB'))

frame_dir = 'tests/fixtures/frames'
for idx, fr in enumerate(frames):
    fr.save(f'{frame_dir}/f_{idx:05d}.png')

subprocess.run([
    'ffmpeg', '-y', '-framerate', '15', '-i', f'{frame_dir}/f_%05d.png',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '23',
    'tests/fixtures/synthetic_video.mp4'
], check=True)

print('Synthetic video created at tests/fixtures/synthetic_video.mp4')