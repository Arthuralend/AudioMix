#!/bin/bash
# Сборка AudioMix.app и AudioMix-<версия>-<арх>.dmg. Запускать на macOS из корня репозитория:
#   bash packaging/macos/build.sh
# Нужны: python3 (3.10+), curl, unzip. Всё остальное скачивается.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
ARCH="$(uname -m)"                      # arm64 или x86_64
VERSION="$(python3 -c 'import audiomix; print(audiomix.__version__)')"
WORK="$ROOT/build/macos"
DIST="$ROOT/dist"
rm -rf "$WORK" "$DIST/AudioMix.app"
mkdir -p "$WORK/ffmpeg" "$DIST"

echo "==> Python-зависимости"
python3 -m pip install --upgrade --quiet pip
python3 -m pip install --quiet "pyinstaller>=6.6" "pywebview>=5.0" numpy

echo "==> Статический FFmpeg для $ARCH"
case "$ARCH" in
  arm64) MR=arm64 ;;
  *) MR=amd64 ;;
esac
fetch() {  # fetch <имя> -> $WORK/ffmpeg/<имя>
  local name="$1" tmp="$WORK/dl-$1"
  mkdir -p "$tmp"
  if curl -fsSL --retry 3 -o "$tmp/$name.zip" \
      "https://ffmpeg.martin-riedl.de/redirect/latest/macos/$MR/release/$name.zip"; then
    :
  elif [ "$MR" = amd64 ] && curl -fsSL --retry 3 -o "$tmp/$name.zip" \
      "https://evermeet.cx/ffmpeg/getrelease/$name/zip"; then
    :
  else
    echo "Не удалось скачать $name"; exit 1
  fi
  unzip -q -o "$tmp/$name.zip" -d "$tmp"
  cp "$(find "$tmp" -type f -name "$name" | head -1)" "$WORK/ffmpeg/$name"
  chmod +x "$WORK/ffmpeg/$name"
  xattr -c "$WORK/ffmpeg/$name" 2>/dev/null || true
  codesign --force --sign - "$WORK/ffmpeg/$name"
}
fetch ffmpeg
fetch ffprobe
file "$WORK/ffmpeg/ffmpeg"
"$WORK/ffmpeg/ffmpeg" -hide_banner -version | head -1
echo "Внешние библиотеки ffmpeg (должны быть только системные):"
otool -L "$WORK/ffmpeg/ffmpeg" | tail -n +2
if otool -L "$WORK/ffmpeg/ffmpeg" | tail -n +2 | grep -vE "^\s*(/usr/lib/|/System/)"; then
  echo "ffmpeg зависит от несистемных библиотек — не годится для упаковки"; exit 1
fi
ENC="$("$WORK/ffmpeg/ffmpeg" -hide_banner -encoders)"
for e in libmp3lame aac libopus libvorbis flac alac; do
  grep -q " $e " <<<"$ENC" || { echo "В ffmpeg нет кодека $e"; exit 1; }
done

echo "==> Иконка"
ICONSET="$WORK/AudioMix.iconset"
mkdir -p "$ICONSET"
for s in 16 32 128 256 512; do
  sips -z $s $s packaging/macos/icon.png --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
  sips -z $((s*2)) $((s*2)) packaging/macos/icon.png --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$WORK/AudioMix.icns"

echo "==> PyInstaller"
python3 -m PyInstaller --noconfirm --clean --windowed \
  --name AudioMix \
  --icon "$WORK/AudioMix.icns" \
  --osx-bundle-identifier "app.audiomix.AudioMix" \
  --add-data "$ROOT/audiomix/web:audiomix/web" \
  --add-binary "$WORK/ffmpeg/ffmpeg:ffmpeg" \
  --add-binary "$WORK/ffmpeg/ffprobe:ffmpeg" \
  --paths "$ROOT" --collect-submodules audiomix \
  --workpath "$WORK/pyi" --specpath "$WORK" --distpath "$DIST" \
  "$ROOT/packaging/macos/AudioMix.py"

APP="$DIST/AudioMix.app"
PLIST="$APP/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $VERSION" "$PLIST"
/usr/libexec/PlistBuddy -c "Add :CFBundleVersion string $VERSION" "$PLIST" 2>/dev/null \
  || /usr/libexec/PlistBuddy -c "Set :CFBundleVersion $VERSION" "$PLIST"
/usr/libexec/PlistBuddy -c "Add :CFBundleDisplayName string AudioMix" "$PLIST" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Add :LSMinimumSystemVersion string 11.0" "$PLIST" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Add :NSHighResolutionCapable bool true" "$PLIST" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Add :NSAppTransportSecurity dict" "$PLIST" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Add :NSAppTransportSecurity:NSAllowsLocalNetworking bool true" "$PLIST" 2>/dev/null || true
codesign --force --deep --sign - "$APP"

echo "==> Самопроверка собранного приложения"
"$APP/Contents/MacOS/AudioMix" --selftest

echo "==> DMG"
DMG="$DIST/AudioMix-$VERSION-macOS-$ARCH.dmg"
STAGE="$WORK/dmg"
rm -rf "$STAGE" "$DMG"
mkdir -p "$STAGE"
cp -R "$APP" "$STAGE/"
ln -s /Applications "$STAGE/Applications"
cat > "$STAGE/Как открыть.txt" <<TXT
1. Перетащите AudioMix в папку «Программы» (Applications).
2. Первый запуск: macOS может сказать, что разработчик не проверен
   (приложение не подписано платным сертификатом Apple).
   • macOS 15 и новее: попробуйте открыть AudioMix, затем
     Системные настройки → Конфиденциальность и безопасность →
     внизу «Всё равно открыть» (Open Anyway).
   • macOS 14 и старше: правый щелчок по AudioMix → «Открыть» → «Открыть».
   • Или одной командой в Терминале:
     xattr -dr com.apple.quarantine /Applications/AudioMix.app
Звуковые файлы и готовые миксы хранятся в папке ~/AudioMix.
TXT
hdiutil create -volname "AudioMix" -srcfolder "$STAGE" -ov -format UDZO -fs HFS+ "$DMG"
hdiutil verify "$DMG"
ls -lh "$DMG"
echo "Готово: $DMG"
