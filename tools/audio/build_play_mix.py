#!/usr/bin/env python3
"""Curate Sound originals and synthesize nonmusical room tone for Play."""
import argparse
import hashlib
import json
from pathlib import Path
import uuid
import wave

import numpy as np
from scipy import signal
from sfx_synth import SR, rng_for, write_wav24

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / 'assets/audio/play-mix'
CAL = ROOT / 'assets/audio/calibration'


def read(path):
    with wave.open(str(path)) as w:
        ch, n, width = w.getnchannels(), w.getnframes(), w.getsampwidth()
        if w.getframerate() != SR or width not in (2, 3):
            raise ValueError(f'Expected 48 kHz PCM input: {path}')
        data = w.readframes(n)
    if width == 2:
        return np.frombuffer(data, '<i2').reshape(-1, ch) / 32768.
    x = np.frombuffer(data, np.uint8).reshape(-1, 3).astype(np.int32)
    a = x[:, 0] | x[:, 1] << 8 | x[:, 2] << 16
    return ((a ^ (1 << 23)) - (1 << 23)).reshape(-1, ch) / 8388608.


def band(x, lo, hi):
    sos = signal.butter(3, [lo, hi], 'bandpass', fs=SR, output='sos')
    return signal.sosfilt(sos, x, axis=0)


def stereo(x, width):
    mid = x.mean(axis=1)[:, None]
    return mid + (x - mid) * width


def close_loop(x, start, seconds, overlap):
    a, n, k = (round(v * SR) for v in (start, seconds, overlap))
    y = x[a:a+n].copy()
    # Continue the actual tail through the join. Preserve the music beat count.
    f = .5 - .5 * np.cos(np.linspace(0, np.pi, k))[:, None]
    y[:k] = x[a+n:a+n+k] * (1 - f) + y[:k] * f
    return y


def take(x, begin, end, *, lo=85, hi=10300, width=.75):
    x = stereo(band(x[round(begin*SR):round(end*SR)], lo, hi), width)
    audible = np.flatnonzero(np.max(abs(x), axis=1) > max(.002, np.max(abs(x))*.018))
    if not len(audible):
        raise ValueError(f'No transient in requested range {begin}–{end}')
    x = x[max(0, audible[0]-80):].copy()
    x[:48] *= np.linspace(0, 1, 48)[:, None]
    x[-800:] *= np.linspace(1, 0, 800)[:, None]
    return x


def combine(a, b, gain=.5, delay=.017):
    k = round(delay * SR)
    dst = np.zeros((max(len(a), len(b)+k), max(a.shape[1], b.shape[1])))
    dst[:len(a)] += a
    dst[k:k+len(b)] += b * gain
    return dst


def dump(path, obj):
    path.write_bytes((json.dumps(obj, ensure_ascii=False, indent=2) + chr(10)).encode())


def build(originals):
    def original(id):
        return read(next(originals.glob(f'*-{id}.wav')))

    manifest = []
    cues = {}

    def emit(name, x, bus, gain, priority, cooldown=0, loop=False, headroom=-4):
        id = 'SFX-' + name
        folder = OUT / id
        folder.mkdir(parents=True, exist_ok=True)
        dest = folder / (id + '__v01.wav')
        write_wav24(dest, x * (10 ** (headroom / 20) / max(1.e-9, np.max(abs(x)))))
        rel = dest.relative_to(ROOT).as_posix()
        sidecar = Path(str(dest) + '.meta.json')
        existing = json.loads(sidecar.read_text(encoding='utf-8')) if sidecar.exists() else {}
        guid = existing.get('guid', 'as_' + uuid.uuid5(uuid.NAMESPACE_URL, rel).hex[:16])
        d = hashlib.sha256(dest.read_bytes()).hexdigest()
        info = dict(channels=x.shape[1], sampleRate=SR, bitDepth=24, frames=len(x),
                    loopStartSample=0 if loop else None, loopEndSample=len(x) if loop else None)
        dump(sidecar, {**existing, 'schemaVersion': 1, 'guid': guid, 'kind': 'audio',
                       'sourceHash': 'sha256:' + d, 'audio': info,
                       'importer': existing.get('importer', dict(normalizeHeightM=None, weldTolerance=.0001, upAxisFlip=False, aoBakeFloor=None, splitSubMeshes=True, maxSubMeshes=8)),
                       'bindings': existing.get('bindings', []), 'rig': existing.get('rig'), 'animations': existing.get('animations'),
                       'userData': {**existing.get('userData', {}), 'cueId': id, 'status': 'play-mix', 'variant': id, 'file': dest.name}})
        mode = 'loop' if loop else 'one-shot'
        dump(folder/'delivery.json', dict(id=id, variants=[dict(file=dest.name, sha256=d, **info, durationS=len(x)/SR, playback=mode)]))
        manifest.append(dict(id=id, variants=1, channels=x.shape[1], playback=mode))
        cues[name] = dict(id=id, variants=[dict(path=rel, guid=guid)], loop=loop, gain=gain, priority=priority, cooldownSec=cooldown, bus=bus)

    clicks = original('62593e774590')
    hard = take(clicks, 0, .52, lo=380, hi=6900)
    latch = take(clicks, 3.98, 4.3, lo=230, hi=8150)
    shell = take(clicks, 7.98, 8.78, lo=300, hi=7600)
    grenade = original('680ce2e4bc37')
    gate = original('96ae102d0f0a')
    emit('WPN-SHOTGUN', combine(take(grenade, .02, .38, lo=115, hi=3000), hard, .51, .007), 'weapon', .74, 7)
    emit('WPN-SNIPER', take(original('1071ba18a843'), .06, .52, lo=115, hi=8600), 'weapon', .78, 7)
    emit('WPN-LAUNCHER', combine(take(gate, .02, .30, lo=220, hi=3900), latch, .44, .042), 'weapon', .58, 7)
    emit('WPN-RELOAD', take(original('e571834946be'), .25, .72, lo=350, hi=7600), 'weapon', .51, 5, .09)
    emit('WPN-LOCK', latch, 'weapon', .39, 5, .08)
    emit('WPN-GRENADE', take(grenade, .02, 1.13, lo=92, hi=7700), 'weapon', .78, 8, .05)
    flame = read(next((CAL/'SFX-WPN-FLAME-LOOP').glob('*__v01.wav')))
    t = np.arange(len(flame))[:,None] / SR
    saw = band(flame, 165, 3800) * (.58 + .35*np.cos(2*np.pi*66*t)) + .13 * band(flame, 740, 1700) * np.cos(2*np.pi*132*t)
    emit('WPN-SAW', close_loop(np.concatenate([saw,saw,saw]), .19, 1.5, .10), 'weapon', .43, 4, loop=True)
    emit('HIT-MATERIAL', hard, 'impact', .42, 4, .075)
    emit('HIT-PLAYER', take(gate, .02, .39, lo=170, hi=2850), 'impact', .63, 8, .15)
    emit('ENEMY-RUSH', combine(take(gate,.02,.36,lo=290,hi=2050), shell, .25, .035), 'enemy', .47, 8, .16)
    emit('ENEMY-CLOSE', combine(take(gate,.02,.43,lo=220,hi=1050), latch, .27, .012), 'enemy', .42, 7, .19)
    emit('ENEMY-SLAM', take(grenade, .02, .78, lo=130, hi=3900), 'enemy', .65, 8, .12)
    emit('RUN-GROWTH', take(original('a843a765d756'), .03, .80, lo=900, hi=8200, width=.72), 'reward', .56, 9, .24)

    blade = original('3e51bcd8eb25')
    emit('ARENA-TIDE', take(blade, .01, .52, lo=260, hi=9300), 'skill', .65, 8)
    emit('ARENA-RETURN', take(blade, 2.01, 2.72, lo=180, hi=8500), 'skill', .72, 8)
    emit('ARENA-BREAK', take(gate, .02, .68, lo=140, hi=6000), 'skill', .78, 9)
    emit('ARENA-OVERLOAD', take(blade, 5.92, 6.91, lo=120, hi=9200), 'skill', .80, 10)
    emit('ARENA-SPLINTER', shell, 'skill', .50, 7)
    emit('ARENA-ARC', take(original('81ae69f37db7'), .20, .70, lo=390, hi=8450), 'skill', .73, 9)
    emit('ARENA-THUNDER', take(original('aae56f8ed9f5'), .37, 2.49, lo=116, hi=9200, width=.74), 'skill', .64, 9)

    wind = stereo(band(original('ad2de39137c4'), 165, 7800), .92)
    rain = stereo(band(original('33f3c3d27851'), 450, 8300), .94)
    music = stereo(band(original('ea06dda2164d'), 74, 12700), .89)
    emit('BED-SEA', close_loop(wind, .57, 9.5, .58), 'ambience', .43, 2, loop=True, headroom=-9)
    emit('BED-RAIN', close_loop(rain, .64, 8.5, .46), 'ambience', .36, 2, loop=True, headroom=-10)
    emit('MUSIC-STORM', close_loop(music, 2, 24, .075), 'music', .35, 3, loop=True, headroom=-7)

    road = read(next((CAL/'SFX-ENV-HIGHWAY-BED').glob('*__v01.wav')))
    emit('BED-FIRE-ROAD', close_loop(band(road, 145, 4850), 5.1, 11, .54), 'ambience', .31, 2, loop=True, headroom=-9)
    def room(name, lo, hi, speed, bright):
        r = rng_for(name)
        n = 11 * SR
        t = np.arange(n)[:,None]/SR
        shared = band(r.normal(size=(n,1)), lo, hi)
        detail = band(r.normal(size=(n,2)), max(200,lo), max(1400,hi*2))
        w = .62 + .26*np.cos(2*np.pi*t*speed) + .10*np.cos(2*np.pi*t*(speed*.41))
        floor = shared*w + detail*.31
        floor += bright * band(r.normal(size=(n,2)), 1350, 4700) * (.18 + .82*np.maximum(0.,np.sin(2*np.pi*t*.77))**9)
        return close_loop(floor, .5, 9.5, .52)
    emit('BED-WAREHOUSE', room('warehouse', 95, 520, .42, .19), 'ambience', .29, 2, loop=True, headroom=-9)
    emit('BED-ALLEY', room('alley', 180, 1580, .18, .24), 'ambience', .28, 2, loop=True, headroom=-9)
    emit('BED-TEST-YARD', room('yard', 310, 2100, .29, .10), 'ambience', .21, 2, loop=True, headroom=-10)
    dump(OUT/'batch.json', dict(version=1, cues=manifest))
    dump(OUT/'cues.json', cues)


if __name__ == '__main__':
    cli = argparse.ArgumentParser()
    cli.add_argument('originals', type=Path, help='Directory of unmodified Sound original WAV files')
    build(cli.parse_args().originals)
