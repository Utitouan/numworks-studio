#!/usr/bin/env python3
"""Generate test photos for CI gallery test."""

from PIL import Image
import os

os.makedirs('tests/fixtures/photos', exist_ok=True)

for i in range(5):
    img = Image.new('RGB', (400, 300), color=(i*50 % 256, i*30 % 256, i*70 % 256))
    img.save(f'tests/fixtures/photos/photo_{i}.jpg')

print('Test photos created in tests/fixtures/photos/')