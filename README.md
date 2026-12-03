# OpenTunnel for OpenChamber

Expose a local HTTP service through [OpenTunnel](https://github.com/anomalyco/opentunnel) from OpenChamber. Create and start tunnels in the OpenTunnel panel on desktop or mobile, and check their state and URLs in Work Status. This is an independent extension; OpenTunnel is a third-party service.

## Install

Requires OpenChamber 2.7.1 or newer. In **Settings → Extensions**, paste this repository's URL and click **Add**, or clone the repository and add its absolute path **on the OpenChamber server**. The panel and service ship prebuilt; no build is needed to install.

Approve the requested permissions to **run a local service** and execute `opentunnel` — it is the only command in the approval list. Install the `opentunnel` CLI on the **OpenChamber server** (a browser-only client cannot host local services). The **Accounts** tab has install commands for Linux and macOS, a re-check button, and links to the docs. Restart OpenChamber if its `PATH` changed. OpenTunnel supports Linux and macOS servers only.

## Use

1. In **Accounts**, confirm that OpenTunnel shows **Ready**. No account, sign-in, or token is needed.
2. In **Tunnels**, choose **New tunnel**, enter a name and the local port your HTTP service listens on, and turn on **Confirm public exposure**. OpenTunnel URLs are public: anyone with the URL can reach the local target, and the unguessable hostname is **not** authentication.
3. Start the tunnel. The first start is asynchronous and can take a few minutes while the certificate is verified; the card shows **Starting** and you can **Cancel start** at any time.
4. Use **Stop** when finished. **Remove locally** stops the tunnel and deletes only the extension entry — it does **not** delete the remote tunnel or its hostname.

**Keep running after OpenChamber exits** detaches the tunnel process so it stays up when OpenChamber closes. It does not guarantee uptime after a reboot or extension removal. The saved definition remains available when the process stops. Local targets must speak plaintext HTTP.

## Development and support

Run `bun install --frozen-lockfile`, `bun run test`, `bun run typecheck`, `bun run build`, and `bun run check` before contributing. The generated bundles are committed so downloaded checkouts work without a build. See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidance and [SECURITY.md](SECURITY.md) for private vulnerability reporting.

Licensed under [MIT](LICENSE).
