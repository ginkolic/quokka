// main.tsp -> ephemeral OpenAPI 3 spec (tmpdir) -> src/api.ts. The test checks src/api.ts matches.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compile, NodeHost } from '@typespec/compiler';
import openapiTS, { astToString } from 'openapi-typescript';

const root = fileURLToPath(new URL('..', import.meta.url));

const HEADER = '// Generated from main.tsp by scripts/generate.ts. Do not edit.\n\n';

/** The generated files' contents, by path relative to the package. */
export async function generate(): Promise<Record<string, string>> {
  const out = mkdtempSync(join(tmpdir(), 'quokka-protocol-'));
  try {
    const program = await compile(NodeHost, join(root, 'main.tsp'), {
      emit: ['@typespec/openapi3'],
      options: {
        '@typespec/openapi3': { 'emitter-output-dir': out, 'output-file': 'openapi.yaml' },
      },
    });
    const errors = program.diagnostics.filter((d) => d.severity === 'error');
    if (errors.length) throw new Error(errors.map((d) => d.message).join('\n'));
    const ast = await openapiTS(pathToFileURL(join(out, 'openapi.yaml')));
    return { 'src/api.ts': HEADER + astToString(ast) };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  for (const [path, content] of Object.entries(await generate())) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}
