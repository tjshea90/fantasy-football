#!/bin/sh
# tools/prewarm.sh - build.sh has no Gradle: it downloads its own Android SDK (about 600 MB) into ./sdk on the first run of a fresh
# container. When the container already has an SDK (the owner's cloud-environment setup script installs one), this hard-links the two
# pieces build.sh needs into ./sdk instead (the platform's android.jar and the build-tools), so the first build downloads nothing.
# ./sdk is ignored by git. Run by that setup script in every new container, or by hand: sh tools/prewarm.sh. Safe to run again, never fatal.
cd "$(dirname "$0")/.." || exit 1
API=${API:-36}
BT=${BT:-36.0.0}
SRC=
for c in "${ANDROID_HOME:-}" /opt/android-sdk "$HOME/android-sdk"; do
  if [ -n "$c" ] && [ -d "$c/platforms/android-$API" ] && [ -d "$c/build-tools/$BT" ]; then
    SRC=$c
    break
  fi
done
if [ -d "sdk/platforms/android-$API" ]; then
  echo "sdk is already in place"
  exit 0
fi
if [ -z "$SRC" ]; then
  echo "no installed SDK with platform $API and build-tools $BT: build.sh will download its own"
  exit 0
fi
mkdir -p sdk/platforms sdk/build-tools || exit 0
cp -al "$SRC/platforms/android-$API" sdk/platforms/ 2>/dev/null || cp -a "$SRC/platforms/android-$API" sdk/platforms/
cp -al "$SRC/build-tools/$BT" sdk/build-tools/ 2>/dev/null || cp -a "$SRC/build-tools/$BT" sdk/build-tools/
echo "linked the installed SDK into ./sdk"
exit 0
