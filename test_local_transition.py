"""Run the desktop adapter's AI transition endpoint against actual ACE-Step."""

import argparse
import base64
import io
import time
from pathlib import Path

import numpy as np
from fastapi.testclient import TestClient
from scipy.io import wavfile

from app import app


def encode_clip(path, seconds, tail):
    rate, samples = wavfile.read(path)
    frame_count = min(len(samples), round(seconds * rate))
    samples = samples[-frame_count:] if tail else samples[:frame_count]
    stream = io.BytesIO()
    wavfile.write(stream, rate, samples)
    return base64.b64encode(stream.getvalue()).decode("ascii")


def run_transition(args):
    start = time.monotonic()
    payload = {
        "mode": "local",
        "url": args.url,
        "prompt": "A minor instrumental club transition, maintain steady four-on-the-floor kick and connect deep house to progressive techno",
        "duration": args.seconds,
        "bpm": args.bpm,
        "left": encode_clip(args.deck_a, 6, True),
        "right": encode_clip(args.deck_b, 6, False),
    }
    with TestClient(app) as client:
        response = client.post("/transition", json=payload)
        if response.status_code != 200:
            raise RuntimeError(f"Transition request failed: {response.status_code} {response.text}")
        rate, samples = wavfile.read(io.BytesIO(response.content))
        duration = len(samples) / rate
        if abs(duration - args.seconds) > 0.25:
            raise RuntimeError(f"Transition duration mismatch: {duration:.2f}s")
        if not np.any(samples):
            raise RuntimeError("Transition is silent.")
        args.output.write_bytes(response.content)
        print(f"Actual ACE-Step transition generated in {time.monotonic()-start:.1f}s: {duration:.2f}s, {rate}Hz -> {args.output}")


if __name__ == "__main__":
    root = Path(__file__).parent
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("deck_a", type=Path)
    parser.add_argument("deck_b", type=Path)
    parser.add_argument("--seconds", type=int, default=8)
    parser.add_argument("--bpm", type=int, default=124)
    parser.add_argument("--url", default="http://127.0.0.1:8001")
    parser.add_argument("--output", type=Path, default=root / "local-transition-smoke.wav")
    run_transition(parser.parse_args())
