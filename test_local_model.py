import argparse
import io
import json
import time
from pathlib import Path
from urllib.parse import urljoin

import requests
import numpy as np
from scipy.io import wavfile


def unwrap(response):
    response.raise_for_status()
    payload = response.json()
    if payload.get("code") != 200:
        raise RuntimeError(payload.get("error") or repr(payload))
    return payload["data"]


def generate_audio(url, api_key, output, seconds, timeout, prompt, bpm, key):
    base = url.rstrip("/") + "/"
    headers = {"Authorization": "Bearer " + api_key} if api_key else {}
    with requests.Session() as session:
        session.headers.update(headers)
        print("Health:", unwrap(session.get(urljoin(base, "health"), timeout=15)))
        start = time.monotonic()
        task = unwrap(session.post(
            urljoin(base, "release_task"), json={
                "prompt": prompt,
                "lyrics": "[Instrumental]",
                "bpm": bpm,
                "time_signature": "4",
                "key_scale": key,
                "audio_duration": seconds,
                "audio_format": "wav",
                "batch_size": 1,
                "inference_steps": 8,
                "thinking": False,
                "use_cot_caption": False,
                "use_cot_language": False,
            }, timeout=60))["task_id"]
        print("Task:", task, flush=True)
        while time.monotonic() < start + timeout:
            result = unwrap(session.post(urljoin(base, "query_result"), json={"task_id_list": [task]}, timeout=30))[0]
            if result["status"] == 2:
                raise RuntimeError(result.get("result", "Generation failed"))
            if result["status"] == 1:
                items = result["result"]
                if isinstance(items, str):
                    items = json.loads(items)
                audio = session.get(urljoin(base, items[0]["file"]), timeout=120)
                audio.raise_for_status()
                rate, samples = wavfile.read(io.BytesIO(audio.content))
                duration = len(samples) / rate
                if duration < seconds * .8 or duration > seconds * 1.2:
                    raise RuntimeError(f"Unexpected generated duration: {duration:.1f}s")
                if not np.all(np.isfinite(samples)) or not np.any(samples):
                    raise RuntimeError("Generated audio is not finite, audible WAV data.")
                channels = samples.shape[1] if samples.ndim > 1 else 1
                print(f"Audio decoded: {duration:.1f}s, {rate}Hz, {channels} channels")
                output.write_bytes(audio.content)
                print(f"Generated in {time.monotonic()-start:.1f}s -> {output}")
                print("Model:", items[0].get("dit_model", "not supplied"))
                return
            time.sleep(2)
        raise TimeoutError(f"Music task {task} timed out after {timeout}s")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Generate and validate music against a real local ACE-Step API.")
    parser.add_argument("--url", default="http://127.0.0.1:8001")
    parser.add_argument("--api-key", default="")
    parser.add_argument("--seconds", type=int, default=30)
    parser.add_argument("--timeout", type=int, default=900)
    parser.add_argument("--prompt", default="124 BPM instrumental deep house, punchy four on the floor kick, melodic bass and tight hi hats, DJ-friendly rhythmic intro and outro")
    parser.add_argument("--bpm", type=int, default=124)
    parser.add_argument("--key", default="A Minor")
    parser.add_argument("--output", type=Path, default=Path(__file__).with_name("local-model-smoke.wav"))
    args = parser.parse_args()
    generate_audio(args.url, args.api_key, args.output, args.seconds, args.timeout, args.prompt, args.bpm, args.key)
