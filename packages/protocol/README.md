# packages/protocol

The single source of the API and event spec, written in TypeSpec (`main.tsp`). `scripts/generate.ts` compiles it to an ephemeral OpenAPI 3 document in a temporary directory and generates the TypeScript types in `src/api.ts`; `src/index.ts` gives the main schemas names. Clients import the types from here.

After editing `main.tsp`:

```sh
pnpm --filter @quokka/protocol generate
```

The tests fail when the committed generated files are out of date.

- This package has its own TypeScript 5.9 as a dev dependency: openapi-typescript builds its output with the TypeScript compiler API, which TypeScript 7 no longer provides. The rest of the repository uses TypeScript 7.
- Still to come: a CI check that rejects changes that break an existing client.
