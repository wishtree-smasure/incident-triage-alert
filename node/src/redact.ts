/**
 * PII and secret redaction. Applied to the alert text and to every tool result before any of it
 * reaches the LLM: emails, IPv4/IPv6 addresses, bearer tokens / API keys / AWS keys, JWTs,
 * credit-card-like numbers and GUID user ids in user= fields are replaced by typed placeholders.
 */

const RULES: [RegExp, string | ((...m: string[]) => string)][] = [
  // JWTs: three base64url parts, the first starting with {" (eyJ).
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, "<SECRET>"],
  // "Authorization: Bearer abc..." / "Basic abc...": keep the scheme, hide the credential.
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 <SECRET>"],
  // Well-known key formats: Stripe, Anthropic/OpenAI style, GitHub, Slack, Google, AWS access key ids.
  [/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}/g, "<SECRET>"],
  [/\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}/g, "<SECRET>"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "<SECRET>"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "<SECRET>"],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, "<SECRET>"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "<SECRET>"],
  // key=value / key: value pairs whose name says secret (password, api_key, aws_secret_access_key...).
  [
    /\b([A-Za-z_-]*(?:password|passwd|secret|api[_-]?key|access[_-]?key|token|credential)s?)(["']?\s*[=:]\s*["']?)([^\s"',;&]{4,})/gi,
    (_m: string, name: string, sep: string) => `${name}${sep}<SECRET>`,
  ],
  // Emails.
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "<EMAIL>"],
  // GUID user ids in user= / user_id= / principalId= / uid= fields.
  [
    /\b(user(?:_?id)?|principal_?id|uid|oid)(["']?\s*[=:]\s*["']?)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    (_m: string, name: string, sep: string) => `${name}${sep}<USER_ID>`,
  ],
  // IPv6 (full form, or compressed with "::"). Clock times like 06:42:46 have no "::" and too few groups.
  [/(?<![\w:])(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}(?![\w:])/gi, "<IP>"],
  [/(?<![\w:])(?:[0-9a-f]{1,4}:){1,6}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,5})?(?![\w:])/gi, "<IP>"],
  // IPv4, each octet 0-255; not part of a longer dotted number (so versions like 1.2.3.4.5 stay).
  [/(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\d.])/g, "<IP>"],
];

/** Card-like numbers: 13-19 digits (spaces or dashes allowed) that pass the Luhn check. */
const CARD = /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g;

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

export function redact(text: string): string {
  let out = text;
  for (const [pattern, replacement] of RULES) {
    out = out.replace(pattern, replacement as string);
  }
  return out.replace(CARD, (m) => (luhn(m.replace(/[ -]/g, "")) ? "<CARD>" : m));
}

/** Redact every string inside a JSON-like value (keys stay as they are). */
export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as T;
  if (value && typeof value === "object" && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)])) as T;
  }
  return value;
}
