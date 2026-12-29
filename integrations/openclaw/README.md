# Local Muse provider for OpenClaw (experimental)

This optional adapter uses the Muse Gadget device connection via the TypeScript client in this repository. It does not automate a browser, require a paid model API, or execute tool requests itself. The OpenClaw gateway retains its usual tool execution and approval policies. It is not an official Meta or OpenClaw integration.

## Install on macOS or Linux/NixOS

Requirements: Node.js >=22.18, Bun (for the locked dependency install), Python >=3.10, and an already-authorized personal Muse Gadget pairing. No account data is shipped. Install without root in a user-owned checkout:

```sh
bun install --frozen-lockfile
npm run build
cd integrations/openclaw
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
umask 077
export MUSE_BRIDGE_STATE_DIR="$HOME/.local/state/muse-openclaw"
mkdir -p "$MUSE_BRIDGE_STATE_DIR/pairing"
chmod 700 "$MUSE_BRIDGE_STATE_DIR" "$MUSE_BRIDGE_STATE_DIR/pairing"
```

On NixOS make Node, Bun and Python available in a shell or system package set. For a permanent service, use their actual executable paths from your Nix configuration and set `MUSE_BRIDGE_NODE` to the Node binary. The bridge does not depend on Homebrew, AppleScript, Chromium or launchd. Linux pairing differs from macOS pairing: use the [official Linux Gadget SDK](https://github.com/meta/muse-gadget-sdk) or the macOS pairing CLI in the repository root with `--credentials "$MUSE_BRIDGE_STATE_DIR/pairing"`. Pair yourself with your own account. Place the resulting `identity.json`, `pairing.json`, and `sdk_token` in the private pairing directory, mode 0600. The SDK may rotate credentials; never use the same copied pairing simultaneously from two processes or computers. Stop the previous instance before moving it, or create a fresh authorized pairing.

Start one process per state directory:

```sh
export MUSE_BRIDGE_NODE="$(command -v node)"
export MUSE_BRIDGE_PORT=8788
.venv/bin/python bridge.py
```

The bridge generates a random 64-character local bearer key in `$MUSE_BRIDGE_STATE_DIR/key` on its first start. It binds **only to 127.0.0.1**. The state directory must be owned by the service account and private. Use an absolute state directory outside the git checkout, never check in this key, pairing files, mail passwords, the SQLite ledger or logs. Start the server before enabling the OpenClaw plugin. If 8788 is occupied choose another port and update both the provider URL and environment. Do not expose the port to the network. The request deadline is 300 seconds; streaming emits the verified completed response in SSE chunks, rather than forwarding unverified intermediate tokens.

## OpenClaw configuration

The provider plugin in `router/` derives an opaque request session identity from the OpenClaw session ID and the local bearer key. It uses `X-Muse-Session`; the bridge rejects requests without an explicit 64-hex session identity. Configure the gateway and the bridge with the same absolute `MUSE_BRIDGE_STATE_DIR` (the default is the user's `~/.local/state/muse-openclaw`). Load the `router/` directory as a local plugin, enable `muse-direct-router`, and register the `muse-direct` provider. The example below is a **fragment**, not a replacement for existing OpenClaw configuration. Put your actual generated key in the gateway's private configuration or use its supported secret reference. Use the actual absolute checkout path instead of the example path. Preserve existing providers, agents, plugins and permissions.

```json
{
  "plugins": {
    "load": { "paths": ["/absolute/path/to/muse-client/integrations/openclaw/router"] },
    "entries": { "muse-direct-router": { "enabled": true } }
  },
  "models": {
    "providers": {
      "muse-direct": {
        "baseUrl": "http://127.0.0.1:8788/v1",
        "apiKey": "REPLACE_LOCALLY_WITH_GENERATED_KEY",
        "api": "openai-completions",
        "timeoutSeconds": 300,
        "models": [{"id":"muse-personal","name":"Muse Direct","reasoning":false,"input":["text"],"contextWindow":32768,"maxTokens":4096}]
      }
    }
  }
}
```

Select `muse-direct/muse-personal` for a dedicated agent, not as a global default. The router uses the provider transport hook available in the OpenClaw version this integration was developed against; verify that your installed version supports it. The 32768 setting is an estimate, not a provider guarantee. Use a lightweight agent profile and restrict the tools it is allowed to use. The bridge preserves instruction messages and tool results, validates returned JSON and schemas, and passes tool requests to OpenClaw; it never grants permissions. A database records session bindings and request markers before sending. A retry of an uncertain send only queries the original session's history. Exact-prefix continuations can send only the new messages; changed instructions, schemas or large accumulated context create a new remote chat. Pending/duplicate requests are rejected rather than replayed. Keep the state directory across restarts. One request at a time, with a bounded 60-second wait for the busy bridge inside the original 300-second total deadline. A closed local HTTP connection is detected while waiting and checked immediately before dispatch; cancelled queued requests are not sent. Cancellation after dispatch does not imply the remote action was undone, and the request ledger is preserved. If the gateway does not propagate a mobile-client cancellation by closing the local HTTP connection, this mechanism cannot detect that cancellation. No automatic replay of operations or bypass of quotas.

## Optional email activation

Disabled by default. Only enable if your own Muse account has an email address and you have independently authorized the Gmail sender in Muse. An ordinary wake request uses the configured fixed message, never the user's query. The code only tries email following official device-wake permission rejection and a freshly verified suspended VM. It sends at most one fixed email for the held request, polls the VM state for up to 90 seconds, and honors a persisted ten-minute cooldown on uncertain activation. No background keepalive, quota bypass, mailbox reading, or automated repeat after an uncertain send. Actual email delivery and wake behavior depend on Meta and Gmail.

Copy `mail-wake.example.json` to `$MUSE_BRIDGE_STATE_DIR/mail-wake.json` using mode 0600. Replace both example addresses locally with your own allowed Gmail and Muse addresses. Set `enabled` to `true` only once you want mail sent. Choose one credential source:

- `password_source: "file"` (Linux/NixOS): create `$MUSE_BRIDGE_STATE_DIR/smtp-app-password` with mode 0600 using a local editor or interactive secret prompt. It contains only the Gmail app password for the verified sending account. The file is unencrypted; protect your user account and disk, or provision it through your own secret manager. Never enter it in a command-line argument, git, or logs.
- `password_source: "keychain"` (macOS): create a generic password in the unlocked login Keychain, with the sender as account and service `local.muse.direct.mail-wake` (or specify `keychain_service` in the private config). No password is stored in this repository. A locked Keychain can prevent activation; do not weaken its settings.

Check SMTP authentication without sending an email:

```sh
.venv/bin/python gadget/mail-wake.py --check
```

## Autostart and migration

Run the Python entry point as your ordinary user, not root. On macOS use a LaunchAgent; on NixOS/Linux use a user systemd service. Example systemd unit is provided in `muse-openclaw.service.example`; adjust executable paths for your installation, particularly on NixOS. Set the same state directory in OpenClaw's gateway environment. Enable services only after validating the configuration. Back up the *private state separately* and securely, not in this repository. The public fork contains software; it cannot recreate your account's device identity or mail credentials. For an existing installation, stop the old provider before reusing its pairing, and start with a new state directory and gateway session mappings.

## Tests

From the repository root, build and run `npm run typecheck`, `npm test`, `npm run build`. Then from `integrations/openclaw`:

```sh
.venv/bin/python -m unittest -v test_bridge test_mail_wake test_http test_queue
node --test gadget/test-*.mjs router/test-router.mjs
```

These tests exercise local HTTP authentication, tool validation, session isolation, deduplication, final-history selection, context deltas and mocked email activation without using a real account. This portable packaging has been tested on macOS; a clean NixOS installation and live account reactivation through this refactored adapter still need real verification. Do not replace a working service merely to validate the example.
