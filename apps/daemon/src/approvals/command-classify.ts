// Fail-closed classification for read-only CLI commands that can be reliably identified by
// HTTP method (currently `gh api` GET/HEAD requests with no write/input flags or shell chaining).

// Fail-closed: reject shell chaining, redirects, command substitution, and backslashes
// (backslashes desync between POSIX sh and Windows PowerShell quoting rules).
const SHELL_CHAIN_OR_REDIRECT = /[;&|><`\r\n\\]|\$\(/;

const WRITE_OR_INPUT_FLAGS = new Set([
  '-f',
  '--raw-field',
  '-F',
  '--field',
  '--input',
  '-d',
  '--data',
]);

const FLAGS_WITH_VALUE = new Set([
  '-H',
  '--header',
  '-q',
  '--jq',
  '-t',
  '--template',
  '--cache',
  '-p',
  '--preview',
]);

function tokenizeShell(command: string): string[] | undefined {
  const tokens: string[] = [];
  let current = '';
  let quote: "'" | '"' | undefined;
  let escape = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (quote || escape) return undefined;
  if (current.length > 0) tokens.push(current);
  return tokens;
}

/**
 * Returns true ONLY when `command` is a single, unchained `gh api` invocation whose HTTP method
 * is guaranteed to be read-only (`GET` or `HEAD`), with no body/field/input flags and not `graphql`.
 * Fail-closed: any shell chaining, redirection, unknown write flags, or parse ambiguity returns false.
 */
export function isReadOnlyGhApiCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed || SHELL_CHAIN_OR_REDIRECT.test(trimmed)) return false;

  const tokens = tokenizeShell(trimmed);
  if (!tokens || tokens.length < 3) return false;

  const bin = tokens[0]!.toLowerCase();
  if (bin !== 'gh' && bin !== 'gh.exe') return false;
  if (tokens[1] !== 'api') return false;

  let method: string | undefined;
  let endpoint: string | undefined;

  for (let i = 2; i < tokens.length; i++) {
    const tok = tokens[i]!;

    if (tok === '--') {
      const rest = tokens.slice(i + 1);
      if (rest.length !== 1) return false;
      endpoint = rest[0];
      break;
    }

    if (tok === '-X' || tok === '--method') {
      const next = tokens[++i];
      if (!next) return false;
      method = next.toUpperCase();
      continue;
    }
    if (tok.startsWith('--method=')) {
      method = tok.slice('--method='.length).toUpperCase();
      continue;
    }
    if (tok.startsWith('-X') && tok.length > 2) {
      method = tok.slice(2).toUpperCase();
      continue;
    }

    const eqIdx = tok.indexOf('=');
    const flagName = eqIdx >= 0 ? tok.slice(0, eqIdx) : tok;
    if (WRITE_OR_INPUT_FLAGS.has(flagName)) return false;
    // Short combined forms like -fKey=val or -Fkey=val
    if ((tok.startsWith('-f') || tok.startsWith('-F')) && tok.length > 2) return false;

    if (FLAGS_WITH_VALUE.has(flagName)) {
      if (eqIdx < 0) {
        if (i + 1 >= tokens.length) return false;
        i++;
      }
      continue;
    }

    if (tok.startsWith('-')) {
      // Allow known read-only boolean flags only; fail closed on anything else.
      if (
        tok === '-i' ||
        tok === '--include' ||
        tok === '--paginate' ||
        tok === '--slurp' ||
        tok === '--silent' ||
        tok === '--verbose'
      ) {
        continue;
      }
      return false;
    }

    if (endpoint !== undefined) return false;
    endpoint = tok;
  }

  if (!endpoint) return false;
  // Never allow absolute URLs or protocol-relative URLs (prevents arbitrary-host exfiltration).
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(endpoint) || endpoint.startsWith('//')) {
    return false;
  }
  const normalizedPath = endpoint.toLowerCase().split(/[?#]/, 1)[0]!.replace(/\/+$/, '');
  if (normalizedPath === 'graphql' || normalizedPath.endsWith('/graphql')) {
    return false;
  }
  if (method !== undefined && method !== 'GET' && method !== 'HEAD') {
    return false;
  }
  return true;
}
