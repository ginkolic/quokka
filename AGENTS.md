# Quokka

## Before you change anything

- Read [docs/VISION.md](docs/VISION.md) and [docs/PRODUCT.md](docs/PRODUCT.md). Design new work against them; if a change needs them to change, change them in the same PR and say why.
- Each document has one job: PRODUCT.md says what the product does, DESIGN.md how it looks and reads, and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) how it works inside (protocols, command lines, endpoints, limits). Say a thing once, in the document it belongs to. Keep section numbers: code comments cite them.
- Before changing any UI, read [docs/DESIGN.md](docs/DESIGN.md). Follow its numbered rules, name the rules you followed in the PR, and include screenshots (desktop and phone, light and dark).

## Ground rules

- The main assistant never operates the computer; side effects happen in workers or in product tools.
- Subscriptions are used through each vendor's official CLI, or through pi's own subscription sign-in when the user starts it themselves in Settings, after being told it may break the vendor's terms. Never sign in on the user's behalf, and never add a sign-in of our own beyond pi's.
- Every Quokka-side action with an effect (main assistant and plugins/MCP) goes through the approval gate. Confirm-floor actions (sending on the user's behalf, payments, deleting cloud data, public posting, credential changes) can never be pre-authorized. External worker CLIs (`agy`, `claude`, `codex`, `pi`) follow their own native approval mechanisms configured in Settings → Workers, with permission requests surfaced as once-only approval cards (`once` / `deny`).
- All user-facing copy comes from the string catalog; all colors, sizes and fonts come from tokens.

## Repository

- pnpm workspace: `apps/*` and `packages/*`.
- Record significant architecture or product decisions in `docs/` or GitHub Issues/Discussions.
