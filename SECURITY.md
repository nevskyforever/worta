# Security of worta

## Reporting a security issue

Use **Security → Report a vulnerability** in the [official repository](https://github.com/nevskyforever/worta/security) if the option is available. If it is unavailable, open an issue asking only for a private security contact. Keep details out of public issues, pull requests, screenshots and build logs until a fix is available.

Include the affected version or commit, operating system, whether you used Web or Desktop, the expected behavior and what you observed. Use a disposable profile and synthetic documents. Remove passwords, tokens, recovery keys, private signing keys, manuscripts, database copies and personal information.

## Trust boundaries for contributors

- Treat every client and every value supplied by a client as public and modifiable. The API must authenticate each request and enforce session scope, resource ownership, limits and allowed operations. A hidden route or a disabled control is not an authorization check.
- Web encrypts private content on the client. Keep unwrapped encryption keys out of server requests, telemetry, persistent browser storage and support material. Authenticated content still needs safe rendering and size limits. A server that stores opaque ciphertext cannot certify the honesty of an offline game balance.
- Treat bundled JavaScript, Desktop binaries, static assets and all Vite client variables as public. Keep credentials outside the repository and public asset directories. Use placeholders in examples. If a secret is published, revoke or rotate it immediately and notify maintainers privately. Removing a file does not remove copies in history or forks.
- Keep untrusted contributions separate from jobs that can publish releases or access secrets. Use read-only permissions for validation, pin actions to full commit hashes and review workflow and dependency changes. Preserve the existing updater signature and artifact checks. Only the updater verification key belongs in the client.

The stable standalone Desktop line is developed on `main`. Cloud and Web development on `6.0` remains closed. Public access to the code does not grant authorization to test deployed services, other people's accounts or documents.
