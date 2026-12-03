/** PII and secret redaction (FR6): typed placeholders, nothing useful lost. */

import { describe, expect, it } from "vitest";
import { redact, redactDeep } from "../src/redact.js";

describe("replaces", () => {
  for (const [what, input, expected] of [
    ["emails", "customer jane.doe@gmail.com wrote", "customer <EMAIL> wrote"],
    ["IPv4", "from 203.0.113.45 via 10.0.3.17", "from <IP> via <IP>"],
    ["IPv6 (full)", "peer 2001:0db8:85a3:0000:0000:8a2e:0370:7334 ok", "peer <IP> ok"],
    ["IPv6 (compressed)", "peer 2001:db8::8a2e:370:7334 and fe80::1", "peer <IP> and <IP>"],
    ["bearer tokens", "Authorization: Bearer abc.def-123_456xyz", "Authorization: Bearer <SECRET>"],
    ["Stripe-style keys", "key sk_live_51HxQ8bKzT2mVwPq9RtY3uL", "key <SECRET>"],
    ["Anthropic-style keys", "ANTHROPIC key sk-ant-api03-abcdefghijklmnop", "ANTHROPIC key <SECRET>"],
    ["AWS access key ids", "using AKIAIOSFODNN7EXAMPLE now", "using <SECRET> now"],
    ["secret key=value pairs", "aws_secret_access_key=wJalrXUtnFEMI/K7MDENG and password=Spring2026!", "aws_secret_access_key=<SECRET> and password=<SECRET>"],
    ["JWTs", "token eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJuLnBhdGVsIn0.c2lnbmF0dXJlLXNhbXBsZQ end", "token <SECRET> end"],
    ["card numbers (Luhn-valid)", "card 4111 1111 1111 1111 and 5500-0000-0000-0004", "card <CARD> and <CARD>"],
    ["GUID user ids in user= fields", "user=3f2b9c1e-7a4d-4e8b-9c2f-1a2b3c4d5e6f principalId=7c1e2d3a-0b4c-4d5e-8f60-718293a4b5c6", "user=<USER_ID> principalId=<USER_ID>"],
  ]) it(what, () => expect(redact(input)).toBe(expected));
});

describe("keeps", () => {
  for (const [what, input] of [
    ["version numbers", "Deployed v2.14.0 and 1.2.3.4.5"],
    ["clock times", "at 06:42:46 and 12:30"],
    ["ordinary ids that are not user ids", "request_id=req-7f2c trace=3f2b9c1e-7a4d-4e8b-9c2f-1a2b3c4d5e6f"],
    ["numbers that fail the Luhn check", "order 1234567890123456"],
    ["words that only mention secrets", "Key Vault Secrets User role; token cache miss rate 38%"],
    ["out-of-range dotted numbers", "build 300.1.2.3"],
  ]) it(what, () => expect(redact(input)).toBe(input));
});

it("redacts every string inside JSON, keys untouched", () => {
  expect(redactDeep({ email: "a@b.io", nested: [{ ip: "8.8.8.8" }], n: 3 })).toEqual({ email: "<EMAIL>", nested: [{ ip: "<IP>" }], n: 3 });
});
