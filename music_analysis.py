"""Local music features for beat-aligned, harmonic DJ transitions.

The beat grid assumes a steady tempo and four beats per bar, as commonly used
in dance music. It is an estimate rather than a substitute for beat markers
supplied by an audio editor.
"""

from __future__ import annotations

import io
import math

import numpy as np
from scipy import fft, signal
from scipy.io import wavfile
from scipy.ndimage import gaussian_filter1d


SAMPLE_RATE = 16_000
RHYTHM_HOP = 160
KEY_HOP = 1024
NOTE_NAMES = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")
KEY_PROFILES = np.array([
    [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88],
    [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17],
], dtype=np.float32)


def _key_templates():
    templates = np.stack([
        np.roll(profile, tonic)
        for profile in KEY_PROFILES
        for tonic in range(12)
    ])
    templates -= templates.mean(axis=1, keepdims=True)
    return templates / np.linalg.norm(templates, axis=1, keepdims=True)


KEY_TEMPLATES = _key_templates()


def _audio_from_wav(content):
    try:
        rate, samples = wavfile.read(io.BytesIO(content))
    except (ValueError, EOFError, OSError) as exc:
        raise ValueError("Expected valid PCM WAV audio") from exc

    if rate <= 0 or samples.ndim not in (1, 2) or not samples.size:
        raise ValueError("Expected nonempty mono or multichannel audio")

    if samples.dtype.kind == "u":
        midpoint = float(2 ** (samples.dtype.itemsize * 8 - 1))
        samples = (samples.astype(np.float32) - midpoint) / midpoint
    elif samples.dtype.kind == "i":
        samples = samples.astype(np.float32) / float(2 ** (samples.dtype.itemsize * 8 - 1))
    elif samples.dtype.kind == "f":
        samples = samples.astype(np.float32)
    else:
        raise ValueError("Unsupported WAV sample format")

    np.nan_to_num(samples, copy=False, nan=0.0, posinf=0.0, neginf=0.0)
    np.clip(samples, -1.0, 1.0, out=samples)
    if samples.ndim == 2:
        mono = np.mean(samples, axis=1, dtype=np.float32)
        # In the unusual case of opposite-polarity stereo, retain the louder
        # channel instead of interpreting the song as silence.
        channel_power = np.mean(samples ** 2, axis=0)
        if np.mean(mono ** 2) < 0.1 * np.max(channel_power):
            mono = samples[:, np.argmax(channel_power)]
    else:
        mono = samples

    duration = len(mono) / rate
    if rate != SAMPLE_RATE:
        divisor = math.gcd(rate, SAMPLE_RATE)
        mono = signal.resample_poly(mono, SAMPLE_RATE // divisor, rate // divisor)
    return np.ascontiguousarray(mono, dtype=np.float32), duration


def _spectral_batches(samples, window_size, hop, batch_size=256):
    """Yield spectra of centered frames without retaining a full-song STFT."""
    padded = np.pad(samples, (window_size // 2, window_size // 2))
    frames = np.lib.stride_tricks.sliding_window_view(padded, window_size)[::hop]
    taper = signal.windows.hann(window_size, sym=False).astype(np.float32)
    for offset in range(0, len(frames), batch_size):
        yield np.abs(fft.rfft(frames[offset:offset + batch_size] * taper, axis=1))


def _rhythm_features(samples):
    size = 2048
    freqs = fft.rfftfreq(size, 1 / SAMPLE_RATE)
    bands = [(35, 170), (170, 2000), (2000, 7600)]
    masks = [(freqs >= low) & (freqs < high) for low, high in bands]
    previous = None
    fluxes, powers = [], []
    for magnitude in _spectral_batches(samples, size, RHYTHM_HOP):
        # Log compression preserves attacks in quiet passages as well as drops.
        log_magnitude = np.log1p(magnitude * 8)
        if previous is None:
            previous = log_magnitude[:1]
        delta = np.maximum(np.diff(log_magnitude, axis=0, prepend=previous), 0)
        fluxes.append(np.column_stack([delta[:, mask].mean(axis=1) for mask in masks]))
        powers.append(np.column_stack([(magnitude[:, mask] ** 2).sum(axis=1) for mask in masks]))
        previous = log_magnitude[-1:]

    flux = np.concatenate(fluxes)
    power = np.concatenate(powers)
    scale = np.maximum(np.percentile(flux, 95, axis=0), 1e-7)
    band_onsets = np.minimum(flux / scale, 4.0)
    onset = gaussian_filter1d(band_onsets @ np.array([0.57, 0.29, 0.14]), 0.7)
    return onset, power


def _tempo_and_phase(onset, power, bpm_hint):
    step = RHYTHM_HOP / SAMPLE_RATE
    hint = None
    try:
        value = float(bpm_hint)
        if np.isfinite(value) and 35 <= value <= 250:
            hint = value
    except (TypeError, ValueError):
        pass

    default_bpm = hint or 120.0
    if len(onset) < 200 or np.std(onset) < 1e-5:
        return default_bpm, 0.0, 0.0

    centered = onset - onset.mean()
    maximum_lag = min(len(centered) - 2, round(60 / (35 * step)))
    minimum_lag = round(60 / (250 * step))
    if maximum_lag <= minimum_lag + 2:
        return default_bpm, 0.0, 0.0

    # Unbiased overlap normalization makes the lag scores comparable, even on
    # relatively short songs. Harmonic lags reward a stable, repeating pulse.
    correlation = signal.correlate(centered, centered, mode="full", method="fft")[len(centered) - 1:]
    correlation = correlation / max(correlation[0], 1e-8)
    correlation *= len(centered) / np.arange(len(centered), 0, -1)
    correlation = np.clip(correlation, -1.0, 1.0)

    lags = np.arange(minimum_lag, maximum_lag + 1, dtype=np.float64)
    scores = np.interp(lags, np.arange(len(correlation)), correlation)
    for factor, weight in ((2, 0.28), (3, 0.14), (4, 0.10)):
        scores += weight * np.interp(lags * factor, np.arange(len(correlation)), correlation, right=0)
    faster_pulse = np.interp(lags / 2, np.arange(len(correlation)), correlation)
    scores -= 0.19 * np.maximum(faster_pulse, 0)
    candidates = 60 / (lags * step)
    scores += 0.30 * np.exp(-0.5 * (np.log2(candidates / 124) / 0.48) ** 2)
    if hint:
        scores += 0.25 * np.exp(-0.5 * (np.log2(candidates / hint) / 0.13) ** 2)

    # Accent repetition can make a correlation peak at 1.5 or 2 beat periods
    # look stronger than the actual pulse. Check for sustained periodic bass
    # attacks as well. A three-beat repetition with evenly spaced kick attacks
    # will have significantly less energy at the spurious fundamental tempo.
    bass_amplitude = np.sqrt(power[:, 0])
    bass_attack = np.maximum(np.diff(bass_amplitude, prepend=bass_amplitude[0]), 0)
    weights = np.maximum(onset - np.percentile(onset, 65), 0) ** 1.5
    bass_weights = np.maximum(bass_attack - np.percentile(bass_attack, 60), 0) ** 1.5
    weights /= max(weights.sum(), 1e-7)
    bass_weights /= max(bass_weights.sum(), 1e-7)
    nfft = fft.next_fast_len(max(4096, len(onset) * 4))
    bass_periodicity = np.abs(fft.rfft(bass_weights, nfft))
    periodicity = 0.28 * np.abs(fft.rfft(weights, nfft)) + 0.55 * bass_periodicity
    bpm_axis = fft.rfftfreq(nfft, step) * 60
    bass_support = np.zeros_like(scores)
    for index, candidate in enumerate(candidates):
        radius = max(0.3, candidate ** 2 * step / 120)
        lo = np.searchsorted(bpm_axis, candidate - radius, side="left")
        hi = np.searchsorted(bpm_axis, candidate + radius, side="right")
        scores[index] += np.max(periodicity[lo:hi], initial=0)
        bass_support[index] = np.max(bass_periodicity[lo:hi], initial=0)

    best = int(np.argmax(scores))
    # Fast subdivisions can dominate even the bass attack spectrum in a dance
    # track. Prefer the half-tempo interpretation only when its independent
    # bass pulse is clearly present and the candidate scores are comparable.
    # This keeps genuinely fast tracks at their detected tempo.
    if candidates[best] > 180 and (hint is None or hint < candidates[best] * 0.74):
        half = candidates[best] / 2
        octave_options = np.flatnonzero(np.abs(candidates - half) <= half * 0.035)
        if len(octave_options):
            octave = int(octave_options[np.argmax(scores[octave_options])])
            if (scores[octave] >= scores[best] - 0.28
                    and bass_support[octave] >= max(0.20, bass_support[best] * 0.30)):
                best = octave
    lag = float(lags[best])
    if 0 < best < len(scores) - 1:
        left, center, right = scores[best - 1:best + 2]
        curvature = left - 2 * center + right
        if curvature < -1e-8:
            lag += float(np.clip(0.5 * (left - right) / curvature, -0.5, 0.5))
    bpm = 60 / (lag * step)
    strength = float(np.interp(lag, np.arange(len(correlation)), correlation))
    if strength < 0.04:
        return default_bpm, 0.0, 0.0

    # Refine a fractional-frame period by maximizing phase concentration over
    # the entire song. A small BPM error can otherwise accumulate into a beat
    # of drift by the end of a long track.
    times = np.arange(len(onset), dtype=np.float64) * step
    weights = weights * 0.45 + bass_weights * 0.55
    if len(times) > 4 and weights.sum() > 1e-7:
        seconds = times[-1]
        radius = max(0.3, min(2.0, bpm * step * 1.5 / (60 / bpm)))
        increment = max(0.015, min(0.15, 15 / max(seconds, 1)))
        tempo_options = np.arange(bpm - radius, bpm + radius + increment, increment)
        active = weights > 0
        phase_times, phase_weights = times[active], weights[active]
        # Focus on the strongest beat attacks; dense subdivisions contribute
        # weaker evidence for the fundamental pulse.
        concentration = np.array([
            abs(np.sum(phase_weights * np.exp(2j * np.pi * phase_times * tempo / 60)))
            for tempo in tempo_options
        ])
        if concentration.max() > phase_weights.sum() * 0.08:
            bpm = float(tempo_options[np.argmax(concentration)])

    bpm = float(np.clip(bpm, 35.0, 250.0))
    period = 60 / bpm
    bins = 96
    indices = np.floor((times % period) * bins / period).astype(int) % bins
    folded = np.bincount(indices, weights=weights, minlength=bins)
    folded = gaussian_filter1d(folded, 1.5, mode="wrap")
    peak = int(np.argmax(folded))
    # Centered analysis detects the leading edge slightly ahead of the
    # waveform attack. Compensate for the measured window lead.
    phase = ((peak + 0.5) * period / bins + 0.020) % period
    if min(phase, period - phase) < 0.025:
        phase = 0.0
    phase_quality = float(folded.max() / max(folded.mean(), 1e-6))
    confidence = float(np.clip(0.65 * max(strength, 0) + 0.35 * (phase_quality - 1) / 3, 0, 1))
    return bpm, phase, confidence


def _chroma_frames(samples):
    size = 4096
    minimum = round(55 * size / SAMPLE_RATE)
    maximum = round(3000 * size / SAMPLE_RATE)
    chunks = []
    for spectrum in _spectral_batches(samples, size, KEY_HOP, batch_size=192):
        # Isolate tonal peaks before assigning pitch classes. This strongly
        # reduces the influence of broadband club drums on the key estimate.
        neighborhood = spectrum[:, minimum - 1:maximum + 2]
        center = neighborhood[:, 1:-1]
        peaks = (center > neighborhood[:, :-2]) & (center >= neighborhood[:, 2:])
        peaks &= center > np.maximum(center.max(axis=1, keepdims=True) * 0.025, 1e-6)
        rows, cols = np.nonzero(peaks)
        frame_chroma = np.zeros((len(spectrum), 12), dtype=np.float32)
        if len(rows):
            left = np.log(np.maximum(neighborhood[rows, cols], 1e-10))
            middle = np.log(np.maximum(center[rows, cols], 1e-10))
            right = np.log(np.maximum(neighborhood[rows, cols + 2], 1e-10))
            denominator = left - 2 * middle + right
            shift = np.divide(0.5 * (left - right), denominator, out=np.zeros_like(left), where=np.abs(denominator) > 1e-7)
            frequency = (minimum + cols + np.clip(shift, -0.5, 0.5)) * SAMPLE_RATE / size
            notes = 69 + 12 * np.log2(frequency / 440)
            strength = center[rows, cols] ** 0.8 / (frequency / 100) ** 0.24
            # Off-pitch partials get less weight than stable tonal peaks.
            strength *= np.exp(-0.5 * ((notes - np.round(notes)) / 0.29) ** 2)
            classes = np.rint(notes).astype(int) % 12
            np.add.at(frame_chroma, (rows, classes), strength)
        totals = frame_chroma.sum(axis=1, keepdims=True)
        frame_chroma = np.divide(frame_chroma, totals, out=frame_chroma, where=totals > 1e-7)
        chunks.append(frame_chroma)
    return np.concatenate(chunks)


def _estimate_key(chroma):
    chroma = chroma / max(float(chroma.sum()), 1e-7)
    centered = chroma - np.mean(chroma)
    norm = np.linalg.norm(centered)
    if norm < 0.02:
        return {"name": "Unknown", "tonic": None, "mode": None, "confidence": 0.0}
    scores = KEY_TEMPLATES @ (centered / norm)
    order = np.argsort(scores)
    index = int(order[-1])
    tonic = index % 12
    mode = "major" if index < 12 else "minor"
    confidence = np.clip(max(scores[index], 0) * 0.5 + (scores[index] - scores[order[-2]]) * 2, 0, 1)
    confidence *= min(1.0, norm / 0.075)
    return {"name": f"{NOTE_NAMES[tonic]} {mode}", "tonic": tonic, "mode": mode,
            "confidence": round(float(confidence), 4)}


def _slice(values, start, end, frames_per_second):
    lo = max(0, min(len(values), int(math.floor(start * frames_per_second))))
    hi = max(lo, min(len(values), int(math.ceil(end * frames_per_second))))
    return values[lo:hi]


def _downbeat_phase(beats, onset, power, chroma):
    rate = SAMPLE_RATE / RHYTHM_HOP
    chroma_rate = SAMPLE_RATE / KEY_HOP
    if len(beats) < 8:
        return 0, 0.0
    accents = []
    for beat in beats:
        attack = _slice(onset, beat - 0.035, beat + 0.08, rate)
        low = _slice(power[:, 0], beat - 0.03, beat + 0.08, rate)
        kick = float(np.sqrt(max(np.max(low, initial=0), 0)))
        previous = _slice(chroma, beat - 0.22, beat, chroma_rate)
        following = _slice(chroma, beat, beat + 0.22, chroma_rate)
        chord_change = 0.0
        if len(previous) and len(following):
            chord_change = float(np.abs(previous.mean(axis=0) - following.mean(axis=0)).sum()) / 2
        accents.append([float(np.max(attack, initial=0)), kick, chord_change])
    features = np.asarray(accents)
    features /= np.maximum(np.percentile(features, 90, axis=0), 1e-7)
    scores = np.array([np.mean(features[index::4] @ [0.29, 0.46, 0.25]) for index in range(4)])
    order = np.argsort(scores)
    winner = int(order[-1])
    confidence = np.clip((scores[winner] - scores[order[-2]]) / max(scores[winner], 1e-7) * 2.2, 0, 1)
    # If kicks are essentially equal, prefer the first grid beat rather than
    # assigning a random bar phase based on minute numerical differences.
    return (winner if confidence >= 0.08 else 0), float(confidence)


def _bar_patterns(downbeats, bar_duration, duration, onset, power, chroma):
    rhythm_rate = SAMPLE_RATE / RHYTHM_HOP
    chroma_rate = SAMPLE_RATE / KEY_HOP
    track_level = max(float(np.percentile(np.sqrt(power.sum(axis=1)), 95)), 1e-7)
    bar_features = []
    for start in downbeats:
        end = min(duration, start + bar_duration)
        # An isolated incomplete ending is an unreliable entry pattern.
        if end - start < bar_duration * 0.70 and bar_features:
            continue
        pattern = []
        interval = bar_duration / 16
        for index in range(16):
            target = start + index * interval
            subdivision = _slice(onset, target - interval * 0.35, target + interval * 0.35, rhythm_rate)
            pattern.append(float(np.max(subdivision, initial=0)))
        pattern = np.asarray(pattern)
        pattern /= max(float(pattern.max()), 1e-7)
        band_power = _slice(power, start, end, rhythm_rate)
        energy = np.sqrt(band_power.sum(axis=1)) if len(band_power) else np.zeros(1)
        bass = float(np.sum(band_power[:, 0]) / max(np.sum(band_power), 1e-7)) if len(band_power) else 0.0
        local_chroma = _slice(chroma, start, end, chroma_rate)
        local_chroma = local_chroma.mean(axis=0) if len(local_chroma) else np.zeros(12)
        local_chroma = local_chroma / max(float(local_chroma.sum()), 1e-7)
        bar_features.append({
            "time": round(float(start), 5), "start": round(float(start), 5),
            "end": round(float(end), 5),
            "energy": round(float(np.clip(np.sqrt(np.mean(energy ** 2)) / track_level, 0, 1)), 4),
            "bass": round(float(np.clip(bass, 0, 1)), 4),
            "pattern": np.round(pattern, 4).tolist(),
            "chroma": np.round(local_chroma, 4).tolist(),
            "key": _estimate_key(local_chroma),
        })

    for index, bar in enumerate(bar_features):
        if index == 0:
            novelty = 0.6
        else:
            previous = bar_features[max(index - 2, 0):index]
            upcoming = bar_features[index:index + 2]
            before_pattern = np.mean([item["pattern"] for item in previous], axis=0)
            after_pattern = np.mean([item["pattern"] for item in upcoming], axis=0)
            before_chroma = np.mean([item["chroma"] for item in previous], axis=0)
            after_chroma = np.mean([item["chroma"] for item in upcoming], axis=0)
            energy_change = abs(np.mean([item["energy"] for item in upcoming]) - np.mean([item["energy"] for item in previous]))
            bass_change = abs(np.mean([item["bass"] for item in upcoming]) - np.mean([item["bass"] for item in previous]))
            rhythm_change = np.mean(np.abs(before_pattern - after_pattern))
            harmonic_change = np.abs(before_chroma - after_chroma).sum() / 2
            novelty = 0.36 * harmonic_change + 0.29 * rhythm_change + 0.22 * energy_change + 0.13 * bass_change
        bar["novelty"] = bar["boundary"] = round(float(np.clip(novelty, 0, 1)), 4)
    return bar_features


def analyze_music(content: bytes, bpm_hint: float | None = None) -> dict:
    """Analyze WAV audio and return tempo, key, beat grid, and matching features."""
    samples, duration = _audio_from_wav(content)
    onset, power = _rhythm_features(samples)
    bpm, beat_offset, beat_confidence = _tempo_and_phase(onset, power, bpm_hint)
    # Keep grid and declared BPM mathematically consistent after rounding.
    bpm = round(bpm, 3)
    period = 60 / bpm
    beats = np.arange(beat_offset, duration, period)
    chroma = _chroma_frames(samples)
    key = _estimate_key(chroma.mean(axis=0))
    phase, downbeat_confidence = _downbeat_phase(beats, onset, power, chroma)
    downbeats = beats[phase::4]
    if not len(downbeats):
        downbeats = np.array([0.0])
    bars = _bar_patterns(downbeats, 4 * period, duration, onset, power, chroma)

    return {
        "bpm": bpm, "beatOffset": round(float(beat_offset), 5),
        "beat_offset": round(float(beat_offset), 5),
        "beatConfidence": round(beat_confidence, 4),
        "downbeatConfidence": round(downbeat_confidence, 4),
        "beatsPerBar": 4, "beats": np.round(beats, 5).tolist(),
        "downbeats": np.round(downbeats, 5).tolist(), "duration": round(duration, 5),
        "key": key, "keyName": key["name"], "key_confidence": key["confidence"],
        "bars": bars,
    }
