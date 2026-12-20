#!/bin/bash
# Task 40 — provision the Android build toolchain in the sandbox for the
# in-sandbox verification build (JDK 17, cmdline-tools + SDK 36 pieces,
# Gradle 8.11.1). Idempotent; everything lands under /home/z/my-project/android-<name>.
set -euo pipefail
ROOT=/home/z/my-project
JDK=$ROOT/android-jdk17
SDK=$ROOT/android-sdk
GRADLE=$ROOT/android-gradle

# ── 1. Temurin 17 JDK (system has a JRE-only 21; AGP wants javac) ──────
if [ ! -x "$JDK/bin/javac" ]; then
  echo "[jdk] downloading Temurin 17…"
  rm -rf "$JDK" "$JDK.tgz"
  curl -fsSL -o "$JDK.tgz" \
    "https://api.adoptium.net/v3/binary/latest/17/ga/linux/x64/jdk/hotspot/normal/eclipse"
  mkdir -p "$JDK"
  tar -xzf "$JDK.tgz" -C "$JDK" --strip-components=1
  rm -f "$JDK.tgz"
fi
"$JDK/bin/javac" -version

# ── 2. Android cmdline-tools + SDK pieces ──────────────────────────────
if [ ! -d "$SDK/cmdline-tools/latest" ]; then
  echo "[sdk] downloading cmdline-tools…"
  rm -rf "$SDK" "$SDK.zip"
  curl -fsSL -o "$SDK.zip" \
    "https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip"
  mkdir -p "$SDK/cmdline-tools"
  unzip -q "$SDK.zip" -d "$SDK/cmdline-tools"
  mv "$SDK/cmdline-tools/cmdline-tools" "$SDK/cmdline-tools/latest"
  rm -f "$SDK.zip"
fi
export JAVA_HOME=$JDK
if [ ! -d "$SDK/platforms/android-36" ] || [ ! -d "$SDK/build-tools/36.0.0" ]; then
  echo "[sdk] accepting licenses + installing platform 36 / build-tools…"
  yes | "$SDK/cmdline-tools/latest/bin/sdkmanager" --sdk_root="$SDK" --licenses >/dev/null 2>&1 || true
  "$SDK/cmdline-tools/latest/bin/sdkmanager" --sdk_root="$SDK" \
    "platform-tools" "platforms;android-36" "build-tools;36.0.0" >/dev/null
fi
echo "[sdk] platform: $(ls "$SDK/platforms")"
echo "[sdk] build-tools: $(ls "$SDK/build-tools")"

# ── 3. Gradle 8.11.1 ──────────────────────────────────────────────────
if [ ! -x "$GRADLE/bin/gradle" ]; then
  echo "[gradle] downloading 8.11.1…"
  rm -rf "$GRADLE" "$GRADLE.zip"
  curl -fsSL -o "$GRADLE.zip" "https://services.gradle.org/distributions/gradle-8.11.1-bin.zip"
  mkdir -p "$GRADLE"
  unzip -q "$GRADLE.zip" -d "$GRADLE" 2>/dev/null || (python3 -m zipfile -e "$GRADLE.zip" "$GRADLE.tmp" && mkdir -p "$GRADLE.tmp2" && true)
  # the zip contains gradle-8.11.1/ — flatten if present
  if [ -d "$GRADLE/gradle-8.11.1" ]; then
    mv "$GRADLE/gradle-8.11.1" "$GRADLE.inner" && rmdir "$GRADLE" 2>/dev/null || true
    mv "$GRADLE.inner" "$GRADLE"
  fi
  rm -f "$GRADLE.zip"
fi
"$GRADLE/bin/gradle" --version | head -6

echo "TOOLCHAIN READY: JDK=$JDK SDK=$SDK GRADLE=$GRADLE"
