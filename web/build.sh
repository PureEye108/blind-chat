#!/usr/bin/env sh
# Builds the web app into web/dist (served by the Worker as static assets).
set -e
cd "$(dirname "$0")"
( cd ../crates/blind-core && wasm-pack build --release --target web --out-dir ../../web/pkg --out-name blind_core -- --features wasm )
rm -rf dist && mkdir -p dist/pkg
cp index.html style.css app.js avatar.js i18n.js pages.css terms.html privacy.html child-safety.html delete-account.html about.html how-it-works.html safety.html compare.html pricing.html faq.html teams.html developers.html 404.html robots.txt sitemap.xml _redirects og.png manifest.webmanifest icon.svg icon-192.png icon-512.png _headers dist/
cp pkg/blind_core.js pkg/blind_core_bg.wasm dist/pkg/
mkdir -p dist/i18n && cp i18n/*.json dist/i18n/
echo "web/dist ready"
mkdir -p dist/.well-known && cp .well-known/assetlinks.json dist/.well-known/
