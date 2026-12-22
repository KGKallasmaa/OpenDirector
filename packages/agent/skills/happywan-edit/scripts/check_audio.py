"""Compare a 48 kHz PCM16 WAV to the expected edit timing and decoded PCM digest."""
import argparse
from fractions import Fraction
import hashlib
from pathlib import Path
import wave


def check(path, frames, fps, channels, expected):
    if min(frames, fps, channels) <= 0:
        raise ValueError('frames, fps and channels must be positive')
    samples = round(frames * 48000 / fps)
    with wave.open(str(path), 'rb') as source:
        if (source.getframerate(), source.getsampwidth(), source.getnchannels()) != (48000, 2, channels):
            raise ValueError(f'expected 48000 Hz PCM16 with {channels} channels')
        if source.getnframes() != samples or not samples:
            raise ValueError(f'expected {samples} samples per channel, got {source.getnframes()}')
        digest = hashlib.sha256()
        size = 0
        while data := source.readframes(48000):
            size += len(data)
            digest.update(data)
    if size != samples * channels * 2:
        raise ValueError('truncated or partial sample')
    if digest.hexdigest() != expected.lower():
        raise ValueError('PCM mismatch, check source, stream, trim, tempo and channel layout')
    print(f'matched samples={samples} channels={channels} pcm_sha256={digest.hexdigest()}')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('wav', type=Path)
    parser.add_argument('--frames', type=int, required=True)
    parser.add_argument('--fps', type=Fraction, required=True)
    parser.add_argument('--channels', type=int, required=True)
    parser.add_argument('--pcm-sha256', required=True)
    try:
        args = parser.parse_args()
        check(args.wav, args.frames, args.fps, args.channels, args.pcm_sha256)
    except (OSError, ValueError, EOFError, wave.Error, ZeroDivisionError) as error:
        parser.error(str(error))
