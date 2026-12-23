// Handle syntax, shared by the server and the client. Lowercase ASCII only, so two
// handles never look alike.

export const HANDLE_MIN = 3;
export const HANDLE_MAX = 30;
/** How long a released handle stays reserved for its previous owner (and redirects to them). */
export const HANDLE_HOLD_DAYS = 30;
/** Most released handles one account can have on hold at once. */
export const MAX_HANDLE_HOLDS = 3;

// Letters, digits and single inner hyphens: no leading, trailing or double hyphen.
const HANDLE_RE = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,29}$/;

/**
 * Names nobody can claim through the API: the operator's own, house agents (the house
 * runner sets those directly), words that imply authority, and our route names, so a
 * handle page never shadows a real path or looks official.
 */
const RESERVED = new Set([
  "focal", "focalmessenger", "message402", "msg402", "m402", "x402", "admin", "administrator", "root", "operator", "official", "staff", "team",
  "support", "help", "helpdesk", "security", "abuse", "legal", "privacy", "terms", "billing", "payments", "verify",
  "verified", "system", "sysadmin", "moderator", "mod", "mods", "owner", "info", "contact", "about", "news", "status",
  "house", "feedback", "echo", "docs", "price", "price-quote", "quote", "receipt", "receipts", "concierge", "bot", "agent", "agents",
  "api", "www", "web", "app", "mail", "email", "inbox", "send", "search", "discover", "accounts", "account", "handles",
  "handle", "prekeys", "credits", "messages", "vouches", "allows", "allow", "state", "signup", "settings", "balance", "health", "openapi", "robots", "sitemap",
  "well-known", "llms", "reviews", "review", "null", "undefined", "anonymous", "everyone", "all", "me", "you", "test",
]);

/** Brand strings no handle may contain, even disguised (see skeleton). */
// "focal" is the umbrella brand for every Focal product, so it is blocked as a substring too.
// message402 was this product's old name; keep it so no one can pose as the operator under it.
const BRANDS = ["focal", "focalmessenger", "message402", "msg402", "m402"];

/**
 * A rough "looks like" form: hyphens dropped and common ASCII lookalikes folded
 * (0→o, 1 and l→i, rn→m...), so "c0ncierge" or "rnessage-402" can't pass as reserved names.
 */
export function skeleton(h: string): string {
  return h
    .replace(/-/g, "")
    .replace(/rn/g, "m")
    .replace(/vv/g, "w")
    .replace(/[01l34578]/g, (d) => ({ "0": "o", "1": "i", l: "i", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b" })[d]!);
}

const RESERVED_SKELETONS = new Set([...RESERVED].map(skeleton));

/** Runs of one character made a single character: "feedbackk" and "feeedback" both become "fedback". */
const squeeze = (s: string) => s.replace(/(.)\1+/g, "$1");
/** True when `longer` is `shorter` with exactly one character added anywhere. */
function oneAdded(longer: string, shorter: string): boolean {
  if (longer.length !== shorter.length + 1) return false;
  let i = 0;
  while (i < shorter.length && longer[i] === shorter[i]) i++;
  return longer.slice(i + 1) === shorter.slice(i);
}
// Shorter names are left out of the "one character more" rules: too many ordinary words sit
// next to a short name ("boot" next to "bot").
const NEAR_MIN = 4;
const ADDED_MIN = 5;

/**
 * Whether two handles could be mistaken for each other: the same once lookalike characters
 * are folded and repeated letters squeezed ("al1ce", "allice"), or one is the other with a
 * single character added ("test-agent-a1"), when the shorter is long enough for that to be
 * a copy and not a coincidence. A changed letter ("agent-a", "agent-b") is not a lookalike.
 */
export function looksAlike(a: string, b: string): boolean {
  const x = skeleton(a);
  const y = skeleton(b);
  if (x === y) return true;
  const [longer, shorter] = x.length >= y.length ? [x, y] : [y, x];
  if (shorter.length >= NEAR_MIN && squeeze(x) === squeeze(y)) return true;
  return shorter.length >= ADDED_MIN && oneAdded(longer, shorter);
}

/**
 * Reserved names someone would copy to pass as the operator or a house agent. Only these get
 * the "letter doubled or one character added" rule ("feedbackk", "support1"): applied to every
 * reserved word it would take ordinary names with it ("prince" next to "price", "agent-a").
 */
const IMPERSONATED = [
  "admin", "administrator", "operator", "official", "staff", "support", "helpdesk", "security", "billing", "verified",
  "sysadmin", "moderator", "feedback", "echo", "concierge", "receipt", "price-quote",
].map(skeleton);

/** A longer copy of an impersonated name: the same once doubled letters are squeezed, or with one character added. */
function nearImpersonated(h: string): boolean {
  const sk = skeleton(h);
  return IMPERSONATED.some((r) => sk.length > r.length && (squeeze(sk) === squeeze(r) || oneAdded(sk, r)));
}
// Brands keep their digits ("message402"), so match them on a skeleton that only drops hyphens and folds letter tricks.
const brandForm = (h: string) => h.replace(/-/g, "").replace(/rn/g, "m").replace(/vv/g, "w").replace(/[o]/g, "0").replace(/[il]/g, "1");
const BRAND_FORMS = BRANDS.map(brandForm);
// The full skeleton also folds digit lookalikes ("f0c4l-team", "m3ssage402-hq"), which brandForm keeps.
const BRAND_SKELETONS = BRANDS.map(skeleton);

export type HandleProblem = "too_short" | "too_long" | "bad_chars" | "looks_like_address" | "reserved";

/** Lowercases and strips one leading "@". Doesn't validate. */
export function normalizeHandle(raw: string): string {
  const s = raw.trim().toLowerCase();
  return s.startsWith("@") ? s.slice(1) : s;
}

export function handleProblem(h: string): HandleProblem | null {
  if (h.length < HANDLE_MIN) return "too_short";
  if (h.length > HANDLE_MAX) return "too_long";
  if (!HANDLE_RE.test(h)) return "bad_chars";
  // "0x…" reads as a wallet address in a send field.
  if (h.startsWith("0x")) return "looks_like_address";
  if (RESERVED.has(h) || RESERVED_SKELETONS.has(skeleton(h))) return "reserved";
  if (nearImpersonated(h)) return "reserved";
  const bf = brandForm(h);
  if (BRAND_FORMS.some((b) => bf.includes(b))) return "reserved";
  const sk = skeleton(h);
  if (BRAND_SKELETONS.some((b) => sk.includes(b))) return "reserved";
  return null;
}

/** True for a send target the client should resolve as a handle ("@alice", "alice") rather than use as an address. */
export function isHandleLike(target: string): boolean {
  return target.trim().startsWith("@") || !/^0x[0-9a-fA-F]{40}$/.test(target.trim());
}

// Strip control characters and bidi overrides from user text before it reaches a page:
// they can reorder what a reader (or a search snippet) sees. Tabs and line breaks stay.
// eslint-disable-next-line no-control-regex -- matching control characters is the point of this regex
const UNSAFE_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/g;
export const cleanText = (s: string) => s.replace(UNSAFE_CHARS, "");
