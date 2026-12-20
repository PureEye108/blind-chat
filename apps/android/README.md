# Blind Chat for Android

A Trusted Web Activity: the app opens https://blindchat.org full screen in the phone's browser
engine, so every website update reaches the app with no new upload.

- Package name: `org.blindchat.app`
- Target: Android 16 (API 36), minimum Android 7 (API 24)
- Signed with the upload key in `keys/` (see `keys/README.txt`)

## Build

```
export ANDROID_HOME=/path/to/android-sdk     # platform 36 + build-tools 36
./gradlew bundleRelease                      # -> app/build/outputs/bundle/release/app-release.aab
./gradlew assembleRelease                    # -> app/build/outputs/apk/release/app-release.apk (to test on a phone)
```

Before each new upload, raise `versionCode` (and `versionName`) in `app/build.gradle`.

## Full screen (no address bar)

Android checks https://blindchat.org/.well-known/assetlinks.json. It must list the SHA-256
fingerprint of the key that signs the installed app:
- the upload key (already listed) for the test APK, and
- the **Play App Signing key** from Play Console > Setup > App signing, once the app is created.
