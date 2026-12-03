# Contributing

Thanks for helping improve OpenTunnel for OpenChamber. For a bug report, describe what happened, what you expected, your OpenChamber version and OS, the OpenTunnel CLI version, and reproduction steps. Redact account details, tunnel URLs, and credentials from logs and screenshots. For security concerns, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

Before a substantial change, open an issue to discuss its scope. Keep changes focused and include tests for service behavior and parsing changes where practical. This extension exposes local services to the internet, so preserve the explicit **Confirm public exposure** switch: OpenTunnel URLs are public, and the unguessable hostname is not authentication. Keep local targets HTTP-only and do not add sign-in flows — OpenTunnel needs no account. The first start is asynchronous and cancel-safe; keep that behavior when touching the service. Keep the approval list limited to `opentunnel`.

## Local development

Install [Bun](https://bun.sh/) and run:

```bash
bun install --frozen-lockfile
bun run test
bun run typecheck
bun run build
bun run check
```

Commit changes to `panel/main.js` and `service/main.js` alongside their TypeScript sources; users install those bundles directly. Rebuild the bundles after any panel or service change so the committed JavaScript stays in sync with the TypeScript. You can test the extension by adding the repository folder under **Settings → Extensions** in OpenChamber. The `opentunnel` CLI is needed on the OpenChamber server for integration testing. Never commit CLI credentials, local tunnel state, or `.env` files.

Contributions are submitted under the repository's [MIT license](LICENSE).
