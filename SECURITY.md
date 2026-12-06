# Security Policy

Quokka runs a local daemon with OS-level sandboxing, device pairing, and an approval gate for side effects outside isolated workspaces. Security issues in any of these boundaries are treated seriously.

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Instead, use GitHub's private vulnerability reporting form:

- [Report a vulnerability privately](https://github.com/ginkolic/quokka/security/advisories/new)

Please include:

- A clear description of the issue and the affected component (`daemon`, `sandbox`, `desktop`, `web`, `mobile`, or a plugin)
- Steps to reproduce or a minimal proof of concept
- Your OS and Node.js version

You can expect an initial acknowledgement within a few days, and we will coordinate a fix and disclosure timeline with you once confirmed.

## Scope

Security-relevant areas include:

- OS sandbox bypasses (Linux `bubblewrap`, macOS `sandbox-exec`, Windows ProcessContainer)
- Approval gate / mandate bypasses (unauthorized writes, pushes, or external network access)
- Credential, token, or secret leakage (daemon API token, paired device sessions, plugin credentials, log redaction)
- Local mount path traversal or sensitive host directory exposure
- Remote access / pairing authentication issues
