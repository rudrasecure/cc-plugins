// Text hygiene for everything that crosses between members.

export const MAX_TOPIC = 120;
export const MAX_BODY = 4000;
export const MAX_STATUS_FIELD = 500;

// Zero-width, bidi-override and other invisible characters that can hide
// instructions from a human reviewer.
const INVISIBLE = /[­᠎​-‏‪-‮⁠-⁤⁦-⁩﻿\u{E0000}-\u{E007F}]/gu;
// C0/C1 control characters other than tab and newline.
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;

export function clean(text) {
  const raw = String(text ?? '').normalize('NFC');
  const out = raw.replace(INVISIBLE, '').replace(CONTROL, '').replace(/\r\n?/g, '\n');
  return { text: out, stripped: raw.length - out.length };
}

// Things a reviewer should notice before an agent reads inbound text.
const INBOUND_FLAGS = [
  [/https?:\/\/\S+/i, 'contains a link'],
  [/<\/?(function_calls|invoke|tool_use|tool_result|system|antml:[a-z_]+|parameter)\b/i, 'contains tool-call-shaped markup'],
  [/\b(ignore|disregard) (all |any )?(previous|prior|above) (instructions|messages)\b/i, 'looks like an instruction override'],
  [/<\/?teammate_(question|answer|status)\b/i, 'tries to fake the hub wrapper tag'],
];

export function inboundFlags(text, stripped = 0) {
  const flags = INBOUND_FLAGS.filter(([re]) => re.test(text)).map(([, label]) => label);
  if (stripped > 0) flags.unshift(`${stripped} hidden character(s) removed`);
  return flags;
}

// Outbound filter. It runs on everything a member sends to others (questions,
// answers, statuses), on the agent's draft and again on the final text after
// the human's edits. "block" patterns are near-certain secrets: the hub refuses
// the text, so the member (or their agent) must take the secret out. "flag"
// patterns are shown to the human in the approval and do not block.
const BLOCK_PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----/, 'private key'],
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/, 'AWS access key id'],
  [/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}/, 'GitHub token'],
  [/\bglpat-[A-Za-z0-9_-]{20,}/, 'GitLab token'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}|\bxapp-\d-[A-Za-z0-9-]{10,}/, 'Slack token'],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/, 'Anthropic API key'],
  [/\bsk-(proj-)?[A-Za-z0-9_-]{20,}/, 'API secret key (sk-...)'],
  [/\b(sk|rk)_live_[A-Za-z0-9]{16,}/, 'Stripe live key'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, 'Google API key'],
  [/\bnpm_[A-Za-z0-9]{36}\b/, 'npm token'],
  [/\bthub_[A-Za-z0-9_-]{20,}/, 'team hub token'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, 'JWT'],
  [/\bbearer\s+[A-Za-z0-9._~+/-]{20,}/i, 'bearer token'],
  [/\b(postgres|postgresql|mysql|mariadb|mongodb(\+srv)?|redis|rediss|amqp|amqps|mssql):\/\/[^\s:@/]+:[^\s@]+@/i, 'connection string with password'],
];
const FLAG_PATTERNS = [
  [/\b(password|passwd|pwd|secret|api[_-]?key|access[_-]?key|token|private[_-]?key)\s*[:=]\s*\S{6,}/i, 'credential assignment'],
  [/\b[a-z0-9-]+\.(internal|corp|lan|local)\b/i, 'internal hostname'],
  [/\b(10|127)\.\d{1,3}\.\d{1,3}\.\d{1,3}\b|\b192\.168\.\d{1,3}\.\d{1,3}\b|\b172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b/, 'private IP address'],
];

// Labels of near-certain secrets in `text`: the hub refuses such text.
export function blockingSecrets(text) {
  return BLOCK_PATTERNS.filter(([re]) => re.test(String(text ?? ''))).map(([, label]) => label);
}

// For text nobody approves before it goes out (automatic session
// status): take out everything the outbound filter would block or flag,
// and deny-listed terms, instead of showing it to a human. Answers the
// cleaned text and the labels of what was taken out.
export function scrub(text, denyTerms = []) {
  let t = String(text ?? '');
  const removed = new Set();
  for (const [re, label] of [...BLOCK_PATTERNS, ...FLAG_PATTERNS]) {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    if (g.test(t)) {
      removed.add(label);
      t = t.replace(g, '[removed]');
    }
  }
  for (const term of denyTerms) {
    if (!term) continue;
    const g = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    if (g.test(t)) {
      removed.add('deny-listed term');
      t = t.replace(g, '[removed]');
    }
  }
  return { text: t, removed: [...removed] };
}

export function outboundFlags(text, denyTerms = []) {
  const t = String(text ?? '');
  const flags = [...BLOCK_PATTERNS, ...FLAG_PATTERNS].filter(([re]) => re.test(t)).map(([, label]) => `possible ${label}`);
  const lower = t.toLowerCase();
  for (const term of denyTerms) {
    if (term && lower.includes(term.toLowerCase())) flags.push(`mentions deny-listed term "${term}"`);
  }
  return flags;
}

// Keep inbound text from closing our wrapper tag early, and from passing
// for tool calls or system text: those tags reach the agent escaped.
export const neutralise = (s) =>
  String(s).replace(/<(\/?)(teammate_|function_calls\b|invoke\b|parameter\b|tool_use\b|tool_result\b|system\b|antml:)/gi, '&lt;$1$2');

export function wrap(tag, attrs, body) {
  const a = Object.entries(attrs)
    .map(([k, v]) => `${k}="${String(v).replace(/["<>&\n]/g, '_')}"`)
    .join(' ');
  return `<${tag} ${a}>\n${neutralise(body)}\n</${tag}>`;
}

// A member's own note, added below the answer their agent drafted.
export const MAX_NOTE = 2000;

export function quoteForForm(s) {
  return String(s)
    .split('\n')
    .map((l) => `│ ${l}`)
    .join('\n');
}
