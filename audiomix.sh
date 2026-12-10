#!/bin/sh
# Запуск AudioMix в Linux. Нужны python3 и ffmpeg (sudo apt install ffmpeg).
cd "$(dirname "$0")" && exec python3 -m audiomix "$@"
