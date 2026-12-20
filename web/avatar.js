// Avatars: drawn characters, never photos.
// An avatar is a short code, so it can be shared without any image:
//   "p:fox"      a ready-made icon
//   "c:213042"   a custom character: skin, hair, hair colour, hat, glasses, mouth (one digit each)

export const PRESETS = ["fox", "owl", "cat", "bear", "ghost", "robot", "moon", "alien"];
export const PARTS = {
  skin: { label: "Skin", options: ["#f6d7c3", "#eac0a0", "#d49a6a", "#b07246", "#7d4f2c", "#4f3220"] },
  hair: { label: "Hair", options: ["None", "Short", "Long", "Bun", "Curly", "Mohawk"] },
  hairColor: { label: "Hair colour", options: ["#1b1b1b", "#5a3825", "#b5793d", "#e8c26a", "#c94f3d", "#9aa3ad", "#7d5bd6", "#3aa7a3"] },
  hat: { label: "Hat", options: ["None", "Beanie", "Cap", "Top hat", "Hood", "Crown"] },
  glasses: { label: "Glasses", options: ["None", "Round", "Square", "Shades", "Mask"] },
  mouth: { label: "Mouth", options: ["Smile", "Grin", "Calm", "Smirk"] },
};
const ORDER = ["skin", "hair", "hairColor", "hat", "glasses", "mouth"];
export const AVATAR_RE = /^(p:[a-z]{2,10}|c:[0-9]{6})$/;

export function isValid(code) {
  if (typeof code !== "string" || !AVATAR_RE.test(code)) return false;
  if (code.startsWith("p:")) return PRESETS.includes(code.slice(2));
  return ORDER.every((k, i) => Number(code[2 + i]) < PARTS[k].options.length);
}

export function decode(code) {
  const d = {};
  ORDER.forEach((k, i) => (d[k] = Number(code[2 + i]) || 0));
  return d;
}
export function encode(d) {
  return "c:" + ORDER.map((k) => d[k] || 0).join("");
}
export function randomCustom() {
  const r = crypto.getRandomValues(new Uint8Array(6));
  const d = {};
  ORDER.forEach((k, i) => (d[k] = r[i] % PARTS[k].options.length));
  return encode(d);
}

// ---------------------------------------------------------------------------
const INK = "#16181c";
const EYES = `<circle cx="41" cy="55" r="3.2" fill="${INK}"/><circle cx="59" cy="55" r="3.2" fill="${INK}"/>`;

function customSVG(code) {
  const d = decode(code);
  const skin = PARTS.skin.options[d.skin];
  const hc = PARTS.hairColor.options[d.hairColor];
  const hood = d.hat === 4;
  let back = "", front = "";
  // hair behind the head
  if (d.hair === 2 && !hood) back += `<path d="M23 50 Q21 24 50 22 Q79 24 77 50 L80 88 Q66 84 69 60 L31 60 Q34 84 20 88Z" fill="${hc}"/>`;
  if (hood) back += `<path d="M12 100 Q10 26 50 16 Q90 26 88 100Z" fill="#2b3038"/><path d="M22 100 Q20 40 50 32 Q80 40 78 100Z" fill="#1d2127"/>`;
  // head
  const head = `<circle cx="24.5" cy="57" r="5" fill="${skin}"/><circle cx="75.5" cy="57" r="5" fill="${skin}"/><circle cx="50" cy="56" r="26" fill="${skin}"/>`;
  // hair in front
  if (!hood) {
    const fringe = `<path d="M24 52 Q25 27 50 27 Q75 27 76 52 Q70 38 50 37 Q30 38 24 52Z" fill="${hc}"/>`;
    if (d.hair === 1 || d.hair === 2) front += fringe;
    if (d.hair === 3) front += fringe + `<circle cx="50" cy="23" r="9" fill="${hc}"/>`;
    if (d.hair === 4) for (let x = 27; x <= 73; x += 7.6) front += `<circle cx="${x.toFixed(1)}" cy="${36 - Math.sin((x - 27) / 46 * Math.PI) * 6}" r="8.5" fill="${hc}"/>`;
    if (d.hair === 5) front += `<path d="M44 14 L56 14 L58 40 L42 40Z" fill="${hc}"/>`;
  }
  // face
  let face = EYES;
  face += [
    `<path d="M42 66 Q50 73 58 66" stroke="${INK}" stroke-width="2.6" fill="none" stroke-linecap="round"/>`,
    `<path d="M41 65 Q50 76 59 65Z" fill="${INK}"/><path d="M44 66.5 Q50 70 56 66.5Z" fill="#fff"/>`,
    `<path d="M43 68 H57" stroke="${INK}" stroke-width="2.6" stroke-linecap="round"/>`,
    `<path d="M43 68 Q52 70 58 64" stroke="${INK}" stroke-width="2.6" fill="none" stroke-linecap="round"/>`,
  ][d.mouth];
  // glasses
  face += [
    "",
    `<g stroke="${INK}" stroke-width="2.2" fill="rgba(255,255,255,.18)"><circle cx="41" cy="55" r="7.5"/><circle cx="59" cy="55" r="7.5"/><path d="M48.5 55 H51.5"/></g>`,
    `<g stroke="${INK}" stroke-width="2.2" fill="rgba(255,255,255,.18)"><rect x="32.5" y="49" width="15" height="11" rx="2"/><rect x="52.5" y="49" width="15" height="11" rx="2"/><path d="M47.5 54 H52.5"/></g>`,
    `<g fill="${INK}"><rect x="31.5" y="49" width="16" height="10" rx="4"/><rect x="52.5" y="49" width="16" height="10" rx="4"/><rect x="46" y="51.5" width="8" height="2.5"/></g>`,
    `<path d="M27 50 Q50 42 73 50 L71 60 Q60 63 53 57 Q50 55 47 57 Q40 63 29 60Z" fill="${INK}"/><circle cx="40" cy="55" r="3" fill="${skin}"/><circle cx="60" cy="55" r="3" fill="${skin}"/>`,
  ][d.glasses];
  // hat
  let hat = "";
  if (d.hat === 1) hat = `<path d="M23 45 Q24 17 50 17 Q76 17 77 45Z" fill="#c94f3d"/><rect x="22" y="40" width="56" height="9" rx="4" fill="#a63c2d"/><circle cx="50" cy="14" r="5" fill="#f2efe8"/>`;
  if (d.hat === 2) hat = `<path d="M24 44 Q25 20 50 20 Q75 20 76 44Z" fill="#3a7bd5"/><path d="M60 42 Q84 38 92 46 Q78 48 60 47Z" fill="#2c5fa8"/>`;
  if (d.hat === 3) hat = `<rect x="33" y="6" width="34" height="30" rx="2" fill="#1b1b1b"/><rect x="33" y="27" width="34" height="5" fill="#c94f3d"/><rect x="22" y="34" width="56" height="6" rx="3" fill="#1b1b1b"/>`;
  if (d.hat === 5) hat = `<path d="M30 38 L32 18 L41 29 L50 14 L59 29 L68 18 L70 38Z" fill="#f2b441"/><circle cx="50" cy="14" r="2.5" fill="#e04f6a"/>`;
  return back + head + front + face + hat;
}

function presetSVG(id) {
  switch (id) {
    case "fox":
      return `<path d="M22 22 L40 40 L30 48Z M78 22 L60 40 L70 48Z" fill="#e07a2e"/><path d="M50 84 L22 46 Q24 32 50 32 Q76 32 78 46Z" fill="#ee8a3a"/><path d="M50 84 L32 56 Q50 64 68 56Z" fill="#fff3e6"/>${EYES}<circle cx="50" cy="74" r="3.5" fill="${INK}"/>`;
    case "owl":
      return `<ellipse cx="50" cy="58" rx="30" ry="32" fill="#8a5a3b"/><path d="M24 34 L34 42 L22 46Z M76 34 L66 42 L78 46Z" fill="#6e4630"/><circle cx="39" cy="52" r="11" fill="#fff"/><circle cx="61" cy="52" r="11" fill="#fff"/><circle cx="39" cy="52" r="5" fill="${INK}"/><circle cx="61" cy="52" r="5" fill="${INK}"/><path d="M46 62 L54 62 L50 70Z" fill="#f2b441"/>`;
    case "cat":
      return `<path d="M24 22 L42 36 L26 46Z M76 22 L58 36 L74 46Z" fill="#8f98a3"/><circle cx="50" cy="56" r="28" fill="#a3acb7"/>${EYES}<path d="M47 64 L53 64 L50 67Z" fill="#e07a9a"/><g stroke="${INK}" stroke-width="1.6"><path d="M20 62 H38 M20 68 H38 M62 62 H80 M62 68 H80"/></g>`;
    case "bear":
      return `<circle cx="28" cy="32" r="10" fill="#7a5032"/><circle cx="72" cy="32" r="10" fill="#7a5032"/><circle cx="50" cy="56" r="28" fill="#8b5d3b"/><ellipse cx="50" cy="66" rx="13" ry="10" fill="#d7b48f"/>${EYES}<ellipse cx="50" cy="62" rx="4.5" ry="3.2" fill="${INK}"/>`;
    case "ghost":
      return `<path d="M24 86 L24 50 Q24 22 50 22 Q76 22 76 50 L76 86 Q70 80 63 86 Q57 80 50 86 Q43 80 37 86 Q30 80 24 86Z" fill="#eceff3"/><ellipse cx="41" cy="50" rx="4" ry="6" fill="${INK}"/><ellipse cx="59" cy="50" rx="4" ry="6" fill="${INK}"/><ellipse cx="50" cy="64" rx="5" ry="4" fill="${INK}"/>`;
    case "robot":
      return `<path d="M50 14 V24" stroke="#9aa3ad" stroke-width="3"/><circle cx="50" cy="13" r="4" fill="#e04f6a"/><rect x="24" y="26" width="52" height="48" rx="10" fill="#9aa3ad"/><rect x="31" y="40" width="14" height="10" rx="3" fill="#3ad6c8"/><rect x="55" y="40" width="14" height="10" rx="3" fill="#3ad6c8"/><g stroke="${INK}" stroke-width="2"><path d="M38 62 H62 M42 58 V66 M50 58 V66 M58 58 V66"/></g><rect x="18" y="44" width="6" height="14" rx="2" fill="#7d858f"/><rect x="76" y="44" width="6" height="14" rx="2" fill="#7d858f"/>`;
    case "moon":
      return `<circle cx="50" cy="50" r="28" fill="#f2d16b"/><circle cx="62" cy="42" r="24" fill="#1d2127"/><circle cx="74" cy="22" r="2" fill="#fff"/><circle cx="82" cy="40" r="1.5" fill="#fff"/><circle cx="68" cy="72" r="1.8" fill="#fff"/><circle cx="36" cy="54" r="2.6" fill="${INK}"/><path d="M33 64 Q38 68 43 64" stroke="${INK}" stroke-width="2.2" fill="none" stroke-linecap="round"/>`;
    case "alien":
      return `<ellipse cx="50" cy="52" rx="27" ry="32" fill="#7fd36a"/><ellipse cx="39" cy="52" rx="8" ry="11" fill="${INK}" transform="rotate(-20 39 52)"/><ellipse cx="61" cy="52" rx="8" ry="11" fill="${INK}" transform="rotate(20 61 52)"/><path d="M45 72 Q50 75 55 72" stroke="${INK}" stroke-width="2.2" fill="none" stroke-linecap="round"/>`;
  }
  return "";
}

const BG = { fox: "#2a2116", owl: "#22201c", cat: "#1d2229", bear: "#241d18", ghost: "#1e2027", robot: "#1a2326", moon: "#1d2127", alien: "#1a241c" };

/** Returns SVG markup for a (validated) avatar code. Unknown codes get a plain silhouette. */
export function avatarSVG(code, size = 40, title = "") {
  let inner;
  let bg = "#20242a";
  if (isValid(code) && code.startsWith("p:")) { inner = presetSVG(code.slice(2)); bg = BG[code.slice(2)] || bg; }
  else if (isValid(code)) inner = customSVG(code);
  else inner = `<circle cx="50" cy="42" r="16" fill="#4a505a"/><path d="M20 90 Q22 62 50 62 Q78 62 80 90Z" fill="#4a505a"/>`;
  const t = title ? `<title>${title.replace(/[<>&"]/g, "")}</title>` : "";
  return `<svg class="avatar" width="${size}" height="${size}" viewBox="0 0 100 100" role="img" aria-label="${title ? title.replace(/[<>&"]/g, "") : "avatar"}">${t}<defs><clipPath id="ac"><circle cx="50" cy="50" r="50"/></clipPath></defs><g clip-path="url(#ac)"><rect width="100" height="100" fill="${bg}"/>${inner}</g></svg>`;
}
