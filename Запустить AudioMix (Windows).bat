@echo off
chcp 65001 >nul
cd /d "%~dp0"
title AudioMix
where py >nul 2>nul && (set PY=py -3) || (set PY=python)
%PY% --version >nul 2>nul
if errorlevel 1 (
  echo Не найден Python. Установите его: https://www.python.org/downloads/
  echo При установке отметьте галочку "Add python.exe to PATH".
  pause
  exit /b 1
)
where ffmpeg >nul 2>nul
if errorlevel 1 if not exist "ffmpeg\bin\ffmpeg.exe" if not exist "ffmpeg\ffmpeg.exe" (
  echo Не найден FFmpeg. Установите его одной командой в PowerShell:
  echo     winget install Gyan.FFmpeg
  echo или распакуйте сборку FFmpeg в папку "ffmpeg" рядом с этим файлом.
  pause
  exit /b 1
)
%PY% -m audiomix
pause
