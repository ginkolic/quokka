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

/** Programs that only read and print, whatever their arguments, short of a redirect. */
const READ_ONLY_PROGRAMS = new Set([
  'basename',
  'cat',
  'cd',
  'cmp',
  'column',
  'comm',
  'cut',
  'diff',
  'dirname',
  'du',
  'echo',
  'egrep',
  'fgrep',
  'file',
  'grep',
  'head',
  'jq',
  'less',
  'ls',
  'md5',
  'md5sum',
  'nl',
  'printf',
  'pwd',
  'readlink',
  'realpath',
  'sha256sum',
  'shasum',
  'stat',
  'tail',
  'test',
  'tr',
  'true',
  'type',
  'uname',
  'wc',
  'which',
  'whoami',
]);

const READ_ONLY_GIT = new Set([
  'blame',
  'cat-file',
  'describe',
  'diff',
  'grep',
  'log',
  'ls-files',
  'ls-tree',
  'merge-base',
  'rev-list',
  'rev-parse',
  'shortlog',
  'show',
  'status',
]);

/** Programs that only read unless one of these options is given. */
const READ_ONLY_UNLESS: Record<string, RegExp> = {
  // A bare value sets the clock on some systems; `+%F` only formats it.
  date: /^(?:[^+-]|-s|--set)/,
  tree: /^-o/,
  find: /^-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/,
  rg: /^--(?:pre|hostname-bin)(?:=|$)/,
  sort: /^(?:-[a-zA-Z]*o|--output|--compress-program)/,
  // `sed` can also write from its script (`w file`, `s///w file`, `e`), so only printing is allowed.
  sed: /^(?:-[a-zA-Z]*[if]|--in-place|--file)/,
};
const SED_PRINT = /^(?:\d+|\$)?(?:,(?:\d+|\$))?p$/;

/** A command line as its simple commands, or undefined for anything that is not plainly a list. */
function simpleCommands(command: string): string[][] | undefined {
  const commands: string[][] = [[]];
  let token: string | undefined;
  const endToken = () => {
    if (token !== undefined) commands.at(-1)!.push(token);
    token = undefined;
  };
  // Printing nothing, or errors with the output, writes no file.
  const text = command.replace(/(?<=\s|^)(?:[12&]?>\s*\/dev\/null|2>&1)(?=$|[\s;|&])/g, ' ');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "'" || ch === '"') {
      let quoted = '';
      for (i++; i < text.length && text[i] !== ch; i++) {
        if (ch === '"' && (text[i] === '`' || text.startsWith('$(', i))) return undefined;
        if (ch === '"' && text[i] === '\\') quoted += text[i++]!;
        quoted += text[i] ?? '';
      }
      if (i >= text.length) return undefined;
      token = (token ?? '') + quoted;
    } else if (ch === '\\') {
      if (i + 1 >= text.length) return undefined;
      token = (token ?? '') + text[++i]!;
    } else if (/[<>`(){}]/.test(ch)) {
      return undefined;
    } else if (ch === ';' || ch === '\n' || ch === '|' || ch === '&') {
      if (ch === '&' && text[i + 1] !== '&') return undefined;
      if (text[i + 1] === ch && ch !== ';' && ch !== '\n') i++;
      endToken();
      commands.push([]);
    } else if (/\s/.test(ch)) {
      endToken();
    } else {
      token = (token ?? '') + ch;
    }
  }
  endToken();
  return commands.filter((words) => words.length > 0);
}

/**
 * Whether a shell command only looks at things: every part of it is a known reading program, and
 * nothing is redirected to a file or substituted. This names what a worker already ran in the
 * record; it never decides what may run, and anything it does not know counts as writing.
 */
export function isReadOnlyShellCommand(command: string): boolean {
  if (isReadOnlyGhApiCommand(command)) return true;
  const commands = simpleCommands(command);
  if (!commands || commands.length === 0) return false;
  return commands.every(([program = '', ...args]) => {
    if (READ_ONLY_PROGRAMS.has(program)) return true;
    if (program === 'git') {
      const rest = args[0] === '-C' ? args.slice(2) : args;
      return (
        READ_ONLY_GIT.has(rest[0] ?? '') &&
        !rest.some((arg) => /^--(?:output|ext-diff|textconv|open-files-in-pager)|^-O/.test(arg))
      );
    }
    const writes = READ_ONLY_UNLESS[program];
    if (!writes || args.some((arg) => writes.test(arg))) return false;
    if (program !== 'sed') return true;
    const script = args.find((arg) => !arg.startsWith('-'));
    return args.includes('-n') && script !== undefined && SED_PRINT.test(script);
  });
}
