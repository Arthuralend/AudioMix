#!/bin/bash
cd "$(dirname "$0")"
if ! command -v ffmpeg >/dev/null 2>&1 && [ ! -x ffmpeg/ffmpeg ] && [ ! -x ffmpeg/bin/ffmpeg ]; then
  echo "Не найден FFmpeg. Установите: brew install ffmpeg"
  read -r -p "Нажмите Enter…"
  exit 1
fi
exec python3 -m audiomix
