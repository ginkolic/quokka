// Ported from ginkolic/devbot@24976df src/shared/redact.ts.
// Best-effort removal of credentials from text before it is shown or stored.
export function redact(text: string): string {
  return (
    text
      .replace(
        /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
        '[REDACTED]',
      )
      .replace(/(\bAuthorization["']?\s*:\s*["']?)[^\r\n]+/gi, '$1[REDACTED]')
      .replace(/(\bquokka_session=)[^\s;,"'\r\n]+/gi, '$1[REDACTED]')
      .replace(
        /(\bBearer\s+|(?:^|\s)(?:-u|--user|--password)(?:\s+|=))("[^"\r\n]*"|'[^'\r\n]*'|[^\s"'&,;}]+)/gi,
        (_match, prefix: string, value: string) => {
          const quote = value.startsWith('"') || value.startsWith("'") ? value.charAt(0) : '';
          return `${prefix}${quote}[REDACTED]${quote}`;
        },
      )
      .replace(/(\b[a-z][a-z\d+.-]*:\/\/)[^\s/<>]+@/gi, '$1[REDACTED]@')
      .replace(
        /(?<![a-z\d-])(?:qkd_[a-z\d_-]{8,}|sk-[a-z\d_-]{8,}|gh[pousr]_[a-z\d_]{8,}|github_pat_[a-z\d_]{8,}|glpat-[a-z\d_-]{8,}|(?:npm|hf|gsk)_[a-z\d_]{8,}|xox[baprs]-[a-z\d-]{8,}|AKIA[A-Z\d]{16}|AIza[a-z\d_-]{30,})\b/gi,
        '[REDACTED]',
      )
      .replace(/\beyJ[a-z\d_-]+\.[a-z\d_-]+\.[a-z\d_-]+\b/gi, '[REDACTED]')
      // An optional closing quote after the key also covers JSON, such as MCP tool arguments,
      // and preserves matching quotes around multi-word secret values.
      .replace(
        /(\b(?:access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|app[_-]?secret|password)["']?\s*[=:]\s*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s"'&,;}]+)/gi,
        (_match, prefix: string, value: string) => {
          const quote = value.startsWith('"') || value.startsWith("'") ? value.charAt(0) : '';
          return `${prefix}${quote}[REDACTED]${quote}`;
        },
      )
  );
}
