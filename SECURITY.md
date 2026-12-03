# Security policy

Every OpenTunnel URL is public: anyone who has the URL can reach the local HTTP service behind it. The unique hostname is unguessable, but it is **not** authentication. Do not expose applications that contain secrets or sensitive data without your own access controls at the application level. The **Confirm public exposure** switch is required in the create form so this is an explicit choice.

OpenTunnel forwards plaintext HTTP to the local target and is supported on Linux and macOS servers only. The extension never asks for an OpenTunnel account or credential; the only executable it requests approval to run is `opentunnel`.

If you find a vulnerability, **do not post exploit details or credentials in a public issue**. Use the repository's private vulnerability-reporting feature, if enabled. If it is unavailable, contact the maintainers privately before publishing details. This repository does not yet publish a dedicated security contact or a guaranteed response timeline.

Include affected versions, reproduction steps, impact, and a suggested fix if available. Redact tunnel URLs, tokens, secrets, and personal information from reports. Please allow time to investigate and coordinate a fix before public disclosure.
