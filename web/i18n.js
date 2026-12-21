// App language (the interface, not people's messages).
//
// Translations are written in advance and shipped with the app (web/i18n/<code>.json,
// one entry per English string in en.json, same order). Default: the browser's
// language. Once someone picks a language it is remembered on this device.
// For a language we don't ship, the browser's own on-device translator is used when
// it has one; otherwise the app stays in English.
//
// The page is translated by matching whole pieces of English text, so people's
// messages, names, file names and codes are never touched.

export const LANGS = [
  ["en", "English"], ["vi", "Tiếng Việt"], ["zh-CN", "简体中文"], ["zh-TW", "繁體中文"], ["es", "Español"],
  ["fr", "Français"], ["pt", "Português"], ["de", "Deutsch"], ["it", "Italiano"], ["nl", "Nederlands"],
  ["pl", "Polski"], ["ro", "Română"], ["el", "Ελληνικά"], ["ru", "Русский"], ["uk", "Українська"],
  ["tr", "Türkçe"], ["ar", "العربية"], ["fa", "فارسی"], ["ur", "اردو"], ["he", "עברית"],
  ["hi", "हिन्दी"], ["bn", "বাংলা"], ["ta", "தமிழ்"], ["ja", "日本語"], ["ko", "한국어"],
  ["th", "ไทย"], ["km", "ខ្មែរ"], ["id", "Bahasa Indonesia"], ["ms", "Bahasa Melayu"], ["fil", "Filipino"],
  ["sw", "Kiswahili"], ["cs", "Čeština"], ["sk", "Slovenčina"], ["hu", "Magyar"], ["sv", "Svenska"],
  ["da", "Dansk"], ["nb", "Norsk"], ["fi", "Suomi"], ["bg", "Български"], ["sr", "Српски"],
  ["hr", "Hrvatski"], ["lt", "Lietuvių"], ["ne", "नेपाली"], ["te", "తెలుగు"], ["mr", "मराठी"], ["mn", "Монгол"], ["af", "Afrikaans"],
];
const CODES = LANGS.map(([c]) => c);
const RTL = new Set(["ar", "fa", "ur", "he"]);
const KEY = "bc.uiLang";

let dict = null; // Map: English -> translation
let current = "en";
const norm = (s) => String(s).replace(/\s+/g, " ").trim();

/** Translates one piece of English text; {0}, {1}… are filled from the arguments. */
export function tr(s, ...args) {
  let out = (dict && dict.get(norm(s))) || s;
  args.forEach((v, i) => { out = out.split(`{${i}}`).join(String(v)); });
  return out;
}

export function uiLang() { return current; }
export function savedChoice() { try { return localStorage.getItem(KEY) || "auto"; } catch { return "auto"; } }

/** Which supported language fits a browser language tag, or null. */
function match(tag) {
  const t = String(tag || "").toLowerCase();
  if (!t) return null;
  if (t.startsWith("zh")) return /hant|tw|hk|mo/.test(t) ? "zh-TW" : "zh-CN";
  if (t === "tl" || t.startsWith("tl-") || t.startsWith("fil")) return "fil";
  if (t === "iw" || t.startsWith("he")) return "he";
  if (t === "in" || t.startsWith("id")) return "id";
  if (t === "no" || t.startsWith("nb") || t.startsWith("nn") || t.startsWith("no-")) return "nb";
  const exact = CODES.find((c) => c.toLowerCase() === t);
  if (exact) return exact;
  const base = t.split("-")[0];
  return CODES.find((c) => c.toLowerCase() === base) || null;
}

function pick() {
  const saved = savedChoice();
  if (saved !== "auto") return saved;
  const wanted = navigator.languages?.length ? navigator.languages : [navigator.language];
  for (const l of wanted) { const m = match(l); if (m) return m; }
  return String(wanted[0] || "en").split("-")[0].toLowerCase(); // not shipped: try on-device translation
}

let keys = null;
async function englishKeys() {
  if (!keys) keys = await fetch("/i18n/en.json").then((r) => r.json());
  return keys;
}

async function loadDict(code) {
  if (code === "en") return null;
  const en = await englishKeys();
  if (CODES.includes(code)) {
    const arr = await fetch(`/i18n/${code}.json`).then((r) => r.json());
    return new Map(en.map((k, i) => [norm(k), arr[i]]).filter(([, v]) => typeof v === "string" && v));
  }
  // Not shipped: ask the browser's on-device translator (Chrome/Edge), and keep the result.
  const cacheKey = "bc.uiMT." + code;
  try { const c = JSON.parse(localStorage.getItem(cacheKey) || "null"); if (c?.n === en.length) return new Map(c.pairs); } catch {}
  if (!("Translator" in self)) return null;
  try {
    const ok = await self.Translator.availability({ sourceLanguage: "en", targetLanguage: code });
    if (ok === "unavailable") return null;
    const tx = await self.Translator.create({ sourceLanguage: "en", targetLanguage: code });
    const pairs = [];
    for (const k of en) pairs.push([norm(k), await tx.translate(k)]);
    try { localStorage.setItem(cacheKey, JSON.stringify({ n: en.length, pairs })); } catch {}
    return new Map(pairs);
  } catch { return null; }
}

// ---- translating the page ----
const SKIP = ".redact, .brand, li.msg:not(.file-card), [data-notr], [data-username], [data-peer-name], [data-incoming-from], .who2, .f-name, .from, textarea, script, style";
const seen = new WeakMap(); // text node or element -> what we last wrote, and its English
const ATTRS = ["placeholder", "aria-label", "title"];

function translatedOf(en) {
  const n = norm(en);
  const v = dict && dict.get(n);
  if (!v) return en;
  const m = en.match(/^(\s*)[\s\S]*?(\s*)$/);
  return m[1] + v + m[2];
}
function english(key, cur) {
  // If the text is still what we wrote, its English is known; otherwise the app put new English there.
  const rec = seen.get(key);
  return rec && rec.out === cur ? rec.en : cur;
}
function doText(node) {
  const p = node.parentElement;
  if (!p || p.closest(SKIP)) return;
  const cur = node.nodeValue;
  if (!cur || !cur.trim()) return;
  const en = english(node, cur);
  const out = translatedOf(en);
  seen.set(node, { en, out });
  if (out !== cur) node.nodeValue = out;
}
function doAttrs(el) {
  if (el.closest?.(SKIP)) return;
  let recs = seen.get(el);
  for (const a of ATTRS) {
    if (!el.hasAttribute(a)) continue;
    const cur = el.getAttribute(a);
    recs = recs || {};
    const rec = recs[a];
    const en = rec && rec.out === cur ? rec.en : cur;
    const out = translatedOf(en);
    recs[a] = { en, out };
    if (out !== cur) el.setAttribute(a, out);
  }
  if (recs) seen.set(el, recs);
}
function apply(root) {
  if (root.nodeType === 3) return doText(root);
  if (root.nodeType !== 1) return;
  doAttrs(root);
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let n = w.nextNode(); n; n = w.nextNode()) n.nodeType === 3 ? doText(n) : doAttrs(n);
}

let observer = null;
function watch() {
  if (observer) return;
  observer = new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === "characterData") doText(m.target);
      else if (m.type === "attributes") doAttrs(m.target);
      else for (const n of m.addedNodes) apply(n);
    }
  });
  observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS });
  // Dialog boxes get translated too.
  const c = window.confirm.bind(window), a = window.alert.bind(window), p = window.prompt.bind(window);
  window.confirm = (m) => c(tr(m));
  window.alert = (m) => a(tr(m));
  window.prompt = (m, d) => p(tr(m), d);
}

/** Switches the interface language ("auto" follows the browser). */
export async function setLang(choice) {
  try { localStorage.setItem(KEY, choice); } catch {}
  const code = choice === "auto" ? pick() : choice;
  dict = await loadDict(code).catch(() => null);
  current = dict ? code : "en";
  document.documentElement.lang = current;
  document.documentElement.dir = RTL.has(current) ? "rtl" : "ltr";
  apply(document.body);
}

export async function initI18n() {
  watch();
  const code = pick();
  if (code === "en") return;
  dict = await loadDict(code).catch(() => null);
  current = dict ? code : "en";
  document.documentElement.lang = current;
  document.documentElement.dir = RTL.has(current) ? "rtl" : "ltr";
  apply(document.body);
}
