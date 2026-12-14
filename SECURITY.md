# Security Policy

Quokka runs a local daemon with isolated task workspaces, device pairing, and an approval gate for its own actions. Security issues in any of these boundaries are treated seriously.

Quokka has no OS sandbox of its own. Tasks run in the agent CLIs you installed (`agy`, `pi`, `codex`, `claude`), under each CLI's own sandbox and approval mode. `pi` has neither and runs its tools directly, and `claude` has no sandbox by default. A git worktree keeps a task's changes apart from your checkout; it does not stop a program from reading or writing elsewhere on the machine.

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Instead, use GitHub's private vulnerability reporting form:

- [Report a vulnerability privately](https://github.com/ginkolic/quokka/security/advisories/new)

Please include:

- A clear description of the issue and the affected component (`daemon`, `desktop`, `web`, `mobile`, or a plugin)
- Steps to reproduce or a minimal proof of concept
- Your OS and Node.js version

You can expect an initial acknowledgement within a few days, and we will coordinate a fix and disclosure timeline with you once confirmed.

## Scope

Security-relevant areas include:

- Approval gate bypasses (a Quokka, plugin or MCP action that runs without the approval it needs, or a confirm-floor action that runs without being confirmed)
- A worker's permission request that is answered without the user, or a worker CLI started in a more permissive mode than the one chosen in Settings
- Pushes that send anything other than the approved commits to the approved place
- Access to the MCP gateway from another machine, or with a token whose task turn has ended
- Credential, token, or secret leakage (daemon API token, paired device sessions, plugin credentials, log redaction)
- Local mount path traversal or sensitive host directory exposure
- Remote access / pairing authentication issues
