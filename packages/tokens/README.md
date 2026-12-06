# packages/tokens

Design tokens, from [docs/DESIGN.md](../../docs/DESIGN.md) sections 5 to 8 and 11. `tokens.json` is the only source: color (both themes, each with its role), fonts, the type scale, weights, space, radius, motion, breakpoints and sizes.

After editing `tokens.json`:

```sh
pnpm --filter @quokka/tokens generate
```

It writes, and the tests keep in sync:

- `generated/tokens.css`: CSS variables (`--qk-color-surface-card` and so on), light by default and dark under `prefers-color-scheme: dark`.
- `generated/tailwind.css`: the Tailwind theme, built only from the tokens. Tailwind's own colors, fonts, sizes, radii and shadows are cleared, so `bg-surface-card` exists and `bg-gray-100` does not; spacing is the 4px grid.
- `generated/theme.ts`: the same values for the Expo app.

The tests also check that every color has both values and a role, and that text and meaningful marks meet WCAG AA on every surface in both themes.
