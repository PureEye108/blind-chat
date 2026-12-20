# Blind Chat for LG TV (webOS)

`org.blindchat.tv_1.0.0_all.ipk` is the TV app. It opens https://blindchat.org full screen, so it
always runs the latest version. Use the TV remote's on-screen keyboard, or plug a USB keyboard into the TV.

## Try it on your own LG TV

1. On the TV, install **Developer Mode** from the LG Content Store and sign in with an LG developer
   account (free at webostv.developer.lge.com). Turn Dev Mode on and note the TV's IP address and passphrase.
2. On your computer: `npm i -g @webos-tools/cli`, then
   `ares-setup-device` (add the TV) and `ares-install --device tv org.blindchat.tv_1.0.0_all.ipk`.

## Publish in the LG Content Store

Upload the .ipk at seller.lgappstv.com (LG Seller Lounge, free). LG asks for the same things as Google Play:
an 18+ age rating, the privacy policy (https://blindchat.org/privacy), screenshots at 1920x1080, and an icon.

## Rebuild

`ares-package app` (from this folder) creates a new .ipk. Raise "version" in app/appinfo.json first.
