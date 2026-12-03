#!/usr/bin/env python3
"""Regenerate and verify macOS HEVC alpha clips (requires macOS, Swift and ffmpeg)."""
import argparse
import re
import subprocess
import tempfile
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--ffmpeg', default='ffmpeg')
args = parser.parse_args()
root = Path(__file__).resolve().parents[2]
assets = root / 'src/assets/atelier'
with tempfile.TemporaryDirectory(prefix='lolicode-alpha-') as staging:
    staging = Path(staging)
    encoder = staging / 'encode'
    subprocess.run(['swiftc', str(root / 'scripts/build/encode-companion-macos.swift'),
                    '-o', str(encoder)], check=True)
    for source in sorted(assets.glob('companion-*-video-v*.webm')):
        # Force libvpx: the native VP9 decoder can silently discard alpha.
        info = subprocess.run([args.ffmpeg, '-hide_banner', '-i', str(source)],
                              capture_output=True, text=True).stderr
        width, height = re.search(r'Video:.*? (\d+)x(\d+)', info).groups()
        fps = re.search(r' ([\d.]+) fps', info).group(1)
        assert float(fps).is_integer(), f'Unsupported frame rate: {fps}'
        frames = staging / 'frames.bgra'
        subprocess.run([args.ffmpeg, '-v', 'error', '-c:v', 'libvpx-vp9',
                        '-i', str(source), '-f', 'rawvideo', '-pix_fmt', 'bgra',
                        '-y', str(frames)], check=True)
        target = staging / source.with_suffix('.macos.mov').name
        # Avoid ProRes intermediates: AVFoundation can report alpha but decode it opaque.
        subprocess.run([str(encoder), str(frames), width, height,
                        str(int(float(fps))), str(target)], check=True)
        target.replace(source.with_suffix('.macos.mov'))
