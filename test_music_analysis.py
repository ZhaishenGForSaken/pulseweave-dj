import io
import json
import math
import unittest

import numpy as np
from scipy.io import wavfile

from music_analysis import analyze_music


def make_dance_track(bpm, tonic, minor=False, seconds=20, offset=0.13):
    sample_rate = 16_000
    time = np.arange(round(seconds * sample_rate)) / sample_rate
    root = 440 * 2 ** ((60 + tonic - 69) / 12)
    third = 3 if minor else 4
    frequencies = [root, root * 2 ** (third / 12), root * 2 ** (7 / 12)]
    audio = sum(0.045 * np.sin(2 * np.pi * frequency * time) for frequency in frequencies)

    for index, beat in enumerate(np.arange(offset, seconds, 60 / bpm)):
        start = int(beat * sample_rate)
        length = min(len(audio) - start, round(0.10 * sample_rate))
        kick_time = np.arange(length) / sample_rate
        accent = 1.3 if index % 4 == 0 else 0.7
        audio[start:start + length] += accent * np.sin(2 * np.pi * 65 * kick_time) * np.exp(-35 * kick_time)

    stream = io.BytesIO()
    wavfile.write(stream, sample_rate, audio.astype(np.float32))
    return stream.getvalue()


class MusicAnalysisTests(unittest.TestCase):
    def test_audio_evidence_overrides_wrong_tempo_hint_and_recognizes_key(self):
        cases = ((100, 0, False), (174, 6, True), (132, 9, True))
        for bpm, tonic, minor in cases:
            with self.subTest(bpm=bpm, tonic=tonic, minor=minor):
                result = analyze_music(make_dance_track(bpm, tonic, minor), bpm_hint=120)
                self.assertAlmostEqual(result["bpm"], bpm, delta=0.5)
                self.assertAlmostEqual(result["beatOffset"], 0.13, delta=0.05)
                self.assertEqual(result["key"]["tonic"], tonic)
                self.assertEqual(result["key"]["mode"], "minor" if minor else "major")

    def test_unhinted_slow_and_fast_pulses_keep_their_tempo(self):
        for bpm in (70, 124, 220):
            with self.subTest(bpm=bpm):
                result = analyze_music(make_dance_track(bpm, 0))
                self.assertAlmostEqual(result["bpm"], bpm, delta=0.5)

    def test_bar_patterns_have_consistent_grid_and_json_safe_features(self):
        result = analyze_music(make_dance_track(128, 2))
        expected_period = 60 / result["bpm"]
        beats = np.asarray(result["beats"])
        downbeats = np.asarray(result["downbeats"])
        np.testing.assert_allclose(np.diff(beats), expected_period, atol=0.00002)
        np.testing.assert_allclose(np.diff(downbeats), expected_period * 4, atol=0.00002)
        self.assertGreaterEqual(len(result["bars"]), 8)
        for bar in result["bars"]:
            self.assertEqual(len(bar["pattern"]), 16)
            self.assertEqual(len(bar["chroma"]), 12)
            self.assertLess(bar["start"], bar["end"])
            self.assertTrue(all(0 <= item <= 1 for item in bar["pattern"]))
            for feature in ("energy", "bass", "boundary"):
                self.assertTrue(math.isfinite(bar[feature]))
                self.assertTrue(0 <= bar[feature] <= 1)
        json.dumps(result, allow_nan=False)

    def test_short_silent_audio_does_not_invent_a_key(self):
        stream = io.BytesIO()
        wavfile.write(stream, 16_000, np.zeros(4000, dtype=np.int16))
        result = analyze_music(stream.getvalue(), bpm_hint=95)
        self.assertEqual(result["bpm"], 95)
        self.assertEqual(result["beatConfidence"], 0)
        self.assertEqual(result["key"]["name"], "Unknown")
        self.assertIsNone(result["key"]["tonic"])
        json.dumps(result, allow_nan=False)

    def test_malformed_wav_is_rejected(self):
        with self.assertRaises(ValueError):
            analyze_music(b"not a wave file")


if __name__ == "__main__":
    unittest.main()
