/**
 * Shared deterministic secret-pattern detectors used across both committed
 * evidence validation (`lib/evidence.ts`) and transcript digest redaction
 * (`commands/distill.ts`). Keeping one canonical list prevents token formats
 * from drifting between the two write surfaces.
 */

export const SHARED_SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY( BLOCK)?-----/g, label: 'private key' },
  // Truncated PEM blocks (e.g. clipped tool logs lacking an END marker):
  // scrub the header AND any trailing PEM base64 / header lines up to a blank line or EOF.
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----(?:[\r\n]+(?:[A-Za-z0-9+/=]{16,}|[A-Za-z-]+:\s*[^\r\n]+))*/g, label: 'private key' },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, label: 'AWS access key id' },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, label: 'GitHub token' },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, label: 'GitHub fine-grained token' },
  { pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g, label: 'Anthropic API key' },
  { pattern: /\bsk-[A-Za-z0-9]{32,}\b/g, label: 'OpenAI-style API key' },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, label: 'Slack token' },
  { pattern: /\bnpm_[A-Za-z0-9]{36}\b/g, label: 'npm token' },
  { pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/g, label: 'GitLab token' },
];

/** Additional redaction-only patterns for free-form transcript prose (high-recall, too broad for binary/code evidence refusal). */
export const TRANSCRIPT_EXTRA_REDACT_PATTERNS: readonly RegExp[] = [
  /\b(sk|pk)-[A-Za-z0-9_-]{16,}\b/g,
  /\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, // JWT
  /\b(password|passwd|secret|token|api[_-]?key)\s*[=:]\s*['"]?[^\s'"]{8,}/gi,
  /\bBearer\s+[A-Za-z0-9._-]{20,}\b/g,
];

/** First matching secret label in `text`, or undefined when clean. */
export function detectSecretLabel(text: string): string | undefined {
  for (const { pattern, label } of SHARED_SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(text)) return label;
  }
  return undefined;
}

/** Replace every secret-shaped token in `text` with `[REDACTED]`. */
export function redactSecretPatterns(text: string): string {
  let out = text;
  for (const { pattern } of SHARED_SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, '[REDACTED]');
  }
  for (const re of TRANSCRIPT_EXTRA_REDACT_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, '[REDACTED]');
  }
  return out;
}
