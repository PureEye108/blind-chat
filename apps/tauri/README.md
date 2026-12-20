# Blind Chat desktop (Windows, macOS, Linux)

A small native window (Tauri 2) around the same web app and Rust/WebAssembly encryption that runs
on blindchat.org. It talks to the same server, so desktop users can chat with phone and web users.

- App ID: `org.blindchat.desktop` · version 1.0.0
- The web app is bundled inside, so the code can't be changed by anyone on the network.
  After changing the web app, build a new desktop version.

## Ready-made builds

`release/desktop/` holds the Linux packages (.deb for Ubuntu/Debian, .rpm for Fedora/openSUSE).

## Building Windows and Mac versions (free, on GitHub)

Windows and Mac apps must be built on Windows and Mac machines. GitHub does this for free:

1. Put this project in a GitHub repository (private is fine). Copy `ci/desktop-apps-workflow.yml`
   to `.github/workflows/desktop.yml` in the repository (GitHub only runs workflows from that folder).
2. Open the repository's **Actions** tab, pick **Desktop apps**, press **Run workflow**.
3. After about 20 minutes, open **Releases**: a draft release holds the Windows installer
   (.msi and -setup.exe), Mac apps (.dmg, Apple Silicon and Intel) and Linux packages
   (.AppImage, .deb, .rpm). Publish the draft when you're happy.


## Warnings on first open, and how to remove them

Unsigned apps work, but the computer warns people the first time:

- **Mac:** "can't be opened because Apple cannot check it". People right-click the app, choose
  Open, then Open again. To remove the warning, join the Apple Developer Program ($99/year) and add
  the APPLE_* secrets listed in the workflow, so the app is signed and notarized.
- **Windows:** SmartScreen shows "Windows protected your PC". People click More info, then
  Run anyway. A code-signing certificate removes it, or publish through the Microsoft Store
  (a one-time free individual developer account), which signs the app for you.
- **Linux:** no warning.

## Build on your own computer

Install Rust, Node.js and the Tauri prerequisites (https://tauri.app/start/prerequisites/), then:

```
./web/build.sh                       # build the web app into web/dist
cd apps/tauri/src-tauri
npx @tauri-apps/cli build            # installers appear in target/release/bundle/
```
