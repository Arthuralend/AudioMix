"""Форматы экспорта и настройки кодеков."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple

from . import ffmpeg_tools


@dataclass
class Quality:
    label: str
    args: List[str]


@dataclass
class Format:
    key: str
    label: str
    ext: str
    encoder: str                      # какой энкодер ffmpeg используется
    qualities: List[Quality]
    default_quality: int = 0
    sample_rates: Tuple[int, ...] = (44100, 48000)
    extra: List[str] = field(default_factory=list)
    lossless: bool = False

    def args(self, quality_index: int) -> List[str]:
        q = self.qualities[max(0, min(quality_index, len(self.qualities) - 1))]
        return ["-c:a", self.encoder] + q.args + self.extra


def _mp3() -> Format:
    q = [Quality(f"{b} кбит/с CBR", ["-b:a", f"{b}k"]) for b in (320, 256, 192, 160, 128)]
    q += [
        Quality("VBR V0 (~245 кбит/с, отличное)", ["-q:a", "0"]),
        Quality("VBR V2 (~190 кбит/с, очень хорошее)", ["-q:a", "2"]),
        Quality("VBR V4 (~165 кбит/с, для речи)", ["-q:a", "4"]),
    ]
    return Format("mp3", "MP3 (кодек LAME)", "mp3", "libmp3lame", q, default_quality=0,
                  extra=["-compression_level", "0", "-id3v2_version", "3"])


def _aac(enc: str) -> Format:
    if enc == "libfdk_aac":
        q = [Quality(f"{b} кбит/с CBR", ["-b:a", f"{b}k"]) for b in (320, 256, 192, 160, 128)]
        q += [Quality("VBR 5 (~224 кбит/с)", ["-vbr", "5"]),
              Quality("VBR 4 (~128 кбит/с)", ["-vbr", "4"])]
        extra = ["-afterburner", "1"]
        label = "AAC-LC (.m4a, кодек Fraunhofer FDK)"
    else:
        q = [Quality(f"{b} кбит/с", ["-b:a", f"{b}k"]) for b in (320, 256, 192, 160, 128)]
        extra = ["-aac_coder", "twoloop"]
        label = "AAC-LC (.m4a, кодек FFmpeg AAC)"
    return Format("aac", label, "m4a", enc, q, default_quality=1,
                  extra=extra + ["-movflags", "+faststart"])


def _he_aac() -> Format:
    q = [Quality(f"{b} кбит/с", ["-b:a", f"{b}k"]) for b in (96, 80, 64, 48)]
    return Format("he_aac", "HE-AAC (.m4a, низкий битрейт, FDK)", "m4a", "libfdk_aac", q,
                  default_quality=2, extra=["-profile:a", "aac_he", "-movflags", "+faststart"])


OPUS_RATES = (
    (256, ""), (192, ""), (160, ""), (128, ""), (112, ""), (96, ""), (80, ""), (64, ""),
    (56, ""), (48, ""), (40, "речь и музыка"), (32, "речь и музыка"),
    (24, "речь, аудиокниги"), (20, "речь"), (16, "речь, лучше моно"), (14, "речь, моно"),
    (12, "речь, моно"), (10, "речь, моно, заметно хуже"), (8, "речь, моно, минимум"),
    (6, "самый маленький размер, только речь, моно"),
)


def _opus() -> Format:
    # до 24 кбит/с включительно — режим voip: кодек настраивается на разборчивость речи
    q = [Quality(f"{b} кбит/с VBR" + (f" — {hint}" if hint else ""),
                 ["-b:a", f"{b}k", "-application", "voip" if b <= 24 else "audio"])
         for b, hint in OPUS_RATES]
    return Format("opus", "Opus (.opus, лучший сжатый кодек)", "opus", "libopus", q,
                  default_quality=2, sample_rates=(48000,),
                  extra=["-vbr", "on", "-compression_level", "10"])


def _vorbis() -> Format:
    q = [
        Quality("Качество 10 (~500 кбит/с)", ["-q:a", "10"]),
        Quality("Качество 8 (~256 кбит/с)", ["-q:a", "8"]),
        Quality("Качество 6 (~192 кбит/с)", ["-q:a", "6"]),
        Quality("Качество 4 (~128 кбит/с)", ["-q:a", "4"]),
    ]
    return Format("ogg", "Ogg Vorbis (.ogg)", "ogg", "libvorbis", q, default_quality=1)


def _flac() -> Format:
    q = [
        Quality("16 бит", ["-sample_fmt", "s16"]),
        Quality("24 бита", ["-sample_fmt", "s32", "-bits_per_raw_sample", "24"]),
    ]
    return Format("flac", "FLAC (без потерь)", "flac", "flac", q, default_quality=0,
                  sample_rates=(44100, 48000, 96000), extra=["-compression_level", "8"],
                  lossless=True)


def _alac() -> Format:
    q = [
        Quality("16 бит", ["-sample_fmt", "s16p"]),
        Quality("24 бита", ["-sample_fmt", "s32p", "-bits_per_raw_sample", "24"]),
    ]
    return Format("alac", "Apple Lossless (.m4a, без потерь)", "m4a", "alac", q,
                  sample_rates=(44100, 48000, 96000), extra=["-movflags", "+faststart"],
                  lossless=True)


def _wav() -> Format:
    fmt = Format("wav", "WAV (без сжатия)", "wav", "pcm_s16le", [
        Quality("16 бит", []), Quality("24 бита", []), Quality("32 бита float", []),
    ], sample_rates=(44100, 48000, 96000), lossless=True)
    encs = ["pcm_s16le", "pcm_s24le", "pcm_f32le"]

    def args(i: int, _encs=encs) -> List[str]:
        return ["-c:a", _encs[max(0, min(i, 2))]]

    fmt.args = args  # type: ignore[method-assign]
    return fmt


def available_formats(enc: Optional[frozenset] = None) -> Dict[str, Format]:
    """Форматы, для которых в установленном ffmpeg есть энкодер."""
    if enc is None:
        enc = ffmpeg_tools.encoders()
    out: Dict[str, Format] = {}
    if "libmp3lame" in enc:
        out["mp3"] = _mp3()
    if "libfdk_aac" in enc:
        out["aac"] = _aac("libfdk_aac")
        out["he_aac"] = _he_aac()
    elif "aac" in enc:
        out["aac"] = _aac("aac")
    if "libopus" in enc:
        out["opus"] = _opus()
    if "libvorbis" in enc:
        out["ogg"] = _vorbis()
    if "flac" in enc:
        out["flac"] = _flac()
    if "alac" in enc:
        out["alac"] = _alac()
    out["wav"] = _wav()
    return out


EXT_TO_KEY = {"mp3": "mp3", "m4a": "aac", "aac": "aac", "opus": "opus", "ogg": "ogg",
              "flac": "flac", "wav": "wav"}
