# Setting Up Antigravity & Personal Hub on Linux

A recovery-grade guide for running **Antigravity** and **Personal Hub (`v2.0.0`)** 24/7 on a 64-bit Linux server (verified on Ubuntu `24.04 LTS` `x86_64`), recommending a **single unified setup** (`Connect over SSH` + native `personal-hub` plugin) for full Desktop UX parity, with an optional headless CLI-only alternative for servers without Antigravity Desktop access.

---

## 1. Recommended Setup vs. Headless CLI Alternative

Run **only one** Antigravity / Personal Hub setup per Linux host so daemons never compete for `:4189` or `hub.sock`:

- **Recommended — Option A: Antigravity App `Connect over SSH` + Native `personal-hub` Plugin (Full Desktop UX Parity):**
  Connect from macOS/Windows/Linux Antigravity App (`Cmd+Shift+P` -> **Connect to SSH Host…** -> `<linux-host>`). Antigravity automatically deploys `~/.antigravity-hub-server/` on the Linux host (`glibc >= 2.26`, `AllowTcpForwarding yes`) and runs the full `language_server --enable_sidecars --persistent_mode` directly on Linux.
  - Native Personal Hub sidebar & Aux Pane UI relayed over SSH (`~/.gemini/config/plugins/personal-hub -> /srv/personal-hub/plugins/antigravity`)
  - Native `antigravity` adapter (`agentapi` live session spawn, wake, archive, and rename)
  - Built-in Web Remote Control (`Settings -> Application -> Enable Remote Control` inside the `(SSH: <linux-host>)` window)
  - Agents and sidecars keep running 24/7 on Linux even after you close the window or sleep your laptop
- **Alternative — Option B: Headless `agy` CLI + Standalone `personal-hub.service` (No Desktop App):**
  Use only when you have no Antigravity Desktop App to connect over SSH. Uses standalone `systemd` `personal-hub.service` (`adapter: command`) + `agy remote-control start` + `agy mcp add` + 5 symlinked skills.

| Capability | Option A: `Connect over SSH` + Native Plugin *(Recommended)* | Option B: Headless `agy` CLI + `personal-hub.service` |
|---|---|---|
| **Client** | Antigravity App `(SSH: <linux-host>)` + built-in Web Remote Control | Browser/mobile Web Remote Control (`antigravity.google.com/r/...`) |
| **Agents run 24/7 when laptop sleeps** | **Yes** (`--persistent_mode` on Linux) | **Yes** (`systemd` + `Linger=yes`) |
| **Personal Hub Sidebar / Aux Pane UI** | **Native Sidecar** (relayed over SSH) | **Not supported on CLI** (use peer Desktop sidebar or SSH tunnel `:3777`) |
| **Live Session Appearance (`spawn` / `wake`)** | **Instant** (`antigravity` adapter / `agentapi`) | Web UI sessions live; external `agy -p` spawns require daemon restart |
| **Personal Hub MCP Tools (18) & 5 Skills** | Bundled via `~/.gemini/config/plugins/personal-hub` | Manual `agy mcp add` + 5 symlinks in `~/.gemini/config/skills/` |
| **Runtime Data Directory** | `~/.gemini/antigravity/personal-hub` | `~/.personal-hub` |
| **Cross-Machine Federation (`:4189`)** | Built-in (`personal-hub/hub` sidecar) | Built-in (`personal-hub.service`) |

---

## 1B. Option A Setup (Recommended): `Connect over SSH` + Native `personal-hub` Plugin

1. **Install Node.js `>= 22.5` LTS on Linux** (required for `node:sqlite`) and expose it on `PATH` (e.g., `/usr/local/bin/node -> /usr/local/node22/bin/node`; the plugin sidecar `launch.sh` automatically selects Node `>= 22.5` even if `/usr/bin/node` is older).
2. **Verify OpenSSH forwarding:** Ensure `AllowTcpForwarding yes` (or `local`) in `/etc/ssh/sshd_config` and passwordless `ssh <linux-host>` works from your Desktop machine.
3. **Connect from Antigravity Desktop App:** Press `Cmd+Shift+P` (or `Ctrl+Shift+P`) -> **Connect to SSH Host…** -> `<linux-host>` (or `--ssh-host=<linux-host>`). Sign in inside the `(SSH: <linux-host>)` window (supports a dedicated separate Google account).
4. **Install the native `personal-hub` plugin on the Linux host:**
   ```bash
   mkdir -p ~/.gemini/config/plugins ~/.gemini/antigravity/personal-hub
   ln -sfn /srv/personal-hub/plugins/antigravity ~/.gemini/config/plugins/personal-hub
   ```
   Ensure there are **no** duplicate standalone services or loose manual configs competing with the plugin:
   - Do not run standalone `personal-hub.service` or `antigravity-cli-daemon.service`.
   - Keep `~/.gemini/config/mcp_config.json` free of a manual `personal_hub_mcp` entry and remove any loose Personal Hub symlinks in `~/.gemini/config/skills/` (the plugin provides all 18 MCP tools, 5 skills, rules, and sidecar UI).
5. **Optional — Enable Web Remote Control on `(SSH: <linux-host>)`:** Open **Settings -> Application -> Enable Remote Control** inside the `(SSH: <linux-host>)` window to also reach this Linux server from https://antigravity.google.com on mobile/web without needing a separate CLI daemon.
6. **Optional — CLI Quota Hook & Standalone `agy` CLI:** If other host services invoke `~/.local/bin/agy` directly, keep the binary installed (without `antigravity-cli-daemon.service`) and point `statusline-personal-hub.sh` at `~/.gemini/antigravity/personal-hub` so quota snapshots flow into the native plugin UI.
7. **Pair over `:4189`:** Use the Personal Hub sidebar (**Pair New Machine** / **Join Nearby Hub**) or `peer pair` / `peer join` with `--data-dir ~/.gemini/antigravity/personal-hub`.

---

## 2. Option B (Alternative): Headless `agy` CLI + Standalone `personal-hub.service`

*(Use Sections 2–6 only on Linux hosts where you do not use Antigravity App `Connect over SSH`.)*

### Prerequisites

1. **Linux Host:** Ubuntu `20.04+` / Debian `10+` / Fedora `36+` (`glibc >= 2.28`, `x86_64` or `arm64`).
2. **Node.js `>= 22.5` LTS** (required for built-in `node:sqlite`, zero npm dependencies):
   - Keep system `/usr/bin/node` untouched if other services rely on it; install an official Node 22 tarball at `/usr/local/node22/bin/node` (symlinked as `/usr/local/bin/node22`).
   - Verify: `/usr/local/node22/bin/node -v` (`v22.5+`) and `/usr/local/node22/bin/node -e "import('node:sqlite').then(() => console.log('OK'))"`.
3. **Dedicated Workspace & Data Dirs:**
   - Code: `/srv/personal-hub` (or your preferred workspace path)
   - Hub runtime data: `/home/<user>/.personal-hub` (`chmod 700` — keep path short because Linux caps Unix domain socket `hub.sock` paths at 108 bytes).

---

## 3. Install & Configure Antigravity CLI (`agy`) + Remote Control

### 3.1 Install Binary
```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc && source ~/.bashrc
~/.local/bin/agy --version
```

### 3.2 Headless Sign-In (Supports Dedicated Separate Account)
```bash
~/.local/bin/agy login --no-browser
```
1. Open the printed Google OAuth URL in an incognito window or browser profile signed into the target Google account.
2. Paste the authorization code back into the terminal.
3. Verify auth and models:
   ```bash
   ~/.local/bin/agy login --status
   ~/.local/bin/agy models
   ```

> **Critical Linux Headless Auth Detail (`SSH_CONNECTION=1`):**
> On headless Linux without a D-Bus keyring (`org.freedesktop.secrets`), `agy`'s `composite_token_storage` reads its file-backed OAuth token (`~/.gemini/antigravity-cli/antigravity-oauth-token-unified`) when `SSH_CONNECTION` is set. Any `systemd` service that invokes `agy` (`personal-hub.service`, etc.) **must** set:
> ```ini
> Environment=HOME=/home/<user>
> Environment=SSH_CONNECTION=1
> ```

### 3.3 Start Persistent Remote Control Daemon
```bash
~/.local/bin/agy remote-control start --name linux-server
~/.local/bin/agy remote-control status
loginctl show-user "$USER" -p Linger   # expect Linger=yes
```
This installs `~/.config/systemd/user/antigravity-cli-daemon.service`, enables systemd user lingering so it starts at boot without an interactive login, and exposes `linux-server` in the instance switcher at `https://antigravity.google.com`.

### 3.4 Desktop-Parity CLI Settings, Quota Hook & Workspace Rules
Create `~/.gemini/antigravity-cli/statusline-personal-hub.sh` (`chmod +x`) to mirror Desktop quota tracking into `~/.personal-hub/quota-snapshot.json`:
```bash
cat > ~/.gemini/antigravity-cli/statusline-personal-hub.sh <<'EOF'
#!/usr/bin/env bash
set -u
export NODE_NO_WARNINGS=1
exec /usr/local/node22/bin/node -e '
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
try {
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) process.exit(0);
  const d = JSON.parse(raw);
  const dataDir = process.env.PERSONAL_HUB_DATA_DIR || path.join(os.homedir(), ".personal-hub");
  fs.mkdirSync(dataDir, { recursive: true });
  const target = path.join(dataDir, "quota-snapshot.json");
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(target, "utf8")); } catch {}
  const maskEmail = (email) => {
    const s = String(email || "").trim();
    const at = s.indexOf("@");
    if (at <= 0) return null;
    return `${s[0]}***${s.slice(at)}`;
  };
  const accountHint = maskEmail(d.email);
  const incomingQuota = d.quota && typeof d.quota === "object" && Object.keys(d.quota).length > 0 ? d.quota : null;
  const keepPrevQuota = !incomingQuota && prev && prev.quota && (!accountHint || !prev.accountHint || prev.accountHint === accountHint);
  const snapshot = {
    source: "antigravity-cli-statusline",
    updatedAt: Date.now(),
    quotaUpdatedAt: incomingQuota ? Date.now() : (keepPrevQuota ? (prev.quotaUpdatedAt || prev.updatedAt || Date.now()) : null),
    planTier: d.plan_tier || (keepPrevQuota ? prev.planTier : null) || null,
    accountHint: accountHint || (prev ? prev.accountHint : null) || null,
    quota: incomingQuota || (keepPrevQuota ? prev.quota : null),
    model: d.model || null,
    version: d.version || null,
    agentState: d.agent_state || null,
  };
  const tmp = `${target}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, target);
} catch {}
'
EOF
chmod +x ~/.gemini/antigravity-cli/statusline-personal-hub.sh
```

Create `~/.gemini/antigravity-cli/settings.json` for Desktop-like `auto` mode and trusted workspaces:
```json
{
  "agentMode": "auto",
  "statusLine": {
    "type": "command",
    "command": "/home/<user>/.gemini/antigravity-cli/statusline-personal-hub.sh",
    "enabled": true,
    "stack_with_default": true
  },
  "trustedWorkspaces": [
    "/srv/workspace",
    "/home/<user>"
  ]
}
```

Place a Linux-adapted `GEMINI.md` in your main workspace (e.g., `/srv/workspace/GEMINI.md`) matching your Desktop scheduling rules, flat team structure (`chief-of-staff` -> `lead` -> `worker`), External Communications Gate, and calm tone (omitting Desktop-only `sidecar://` links).

---

## 4. Install & Wire Personal Hub (`v2.0.0`) on Linux

### 4.1 Sync Code & Prepare Directories
From your workstation (or via `git clone` directly on Linux):
```bash
ssh <linux-host> 'mkdir -p /srv/personal-hub ~/.personal-hub ~/.gemini/config/skills && chmod 700 ~/.personal-hub'
rsync -avz --exclude='.git' ~/workspace/personal-hub/ <linux-host>:/srv/personal-hub/
```

### 4.2 Register MCP Server & Symlink 5 Portable Skills in `agy`
On `<linux-host>`:
```bash
for s in personal-hub chief-of-staff team-lead agent-home handoff; do
  ln -sfn "/srv/personal-hub/skills/$s" "$HOME/.gemini/config/skills/$s"
done

~/.local/bin/agy mcp add personal_hub_mcp -- \
  /usr/local/node22/bin/node /srv/personal-hub/mcp/server.mjs \
  --data-dir "$HOME/.personal-hub"

~/.local/bin/agy mcp list
```

### 4.3 Create `personal-hub.service` (`systemd`)
Install `/etc/systemd/system/personal-hub.service`:
```ini
[Unit]
Description=Personal Hub Daemon (MCP IPC + Local UI + LAN Federation)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=<user>
Group=<user>
WorkingDirectory=/srv/workspace
ExecStart=/usr/local/node22/bin/node /srv/personal-hub/core/daemon.mjs --http-port=3777 --data-dir /home/<user>/.personal-hub
Environment=HOME=/home/<user>
Environment=SSH_CONNECTION=1
Environment=PERSONAL_HUB_ADAPTER=command
Environment=PERSONAL_HUB_DATA_DIR=/home/<user>/.personal-hub
Environment=PERSONAL_HUB_TIMEZONE=America/New_York
Environment=PERSONAL_HUB_HTTP_HOST=127.0.0.1
Environment=PERSONAL_HUB_HTTP_PORT=3777
Environment=PERSONAL_HUB_FEDERATION_NAME=linux-server
Environment=PERSONAL_HUB_FEDERATION_URL=http://<linux-host-ip>:4189
Environment='PERSONAL_HUB_CMD_SPAWN=["/home/<user>/.local/bin/agy","-p","{{PROMPT}}","--output-format","json","--dangerously-skip-permissions"]'
Environment='PERSONAL_HUB_CMD_SEND=["/home/<user>/.local/bin/agy","--conversation","{{SESSION_ID}}","-p","{{MESSAGE}}","--output-format","json","--dangerously-skip-permissions"]'
Environment=PERSONAL_HUB_CMD_TIMEOUT_MS=300000
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```
Enable and start:
```bash
sudo systemctl daemon-reload
sudo systemctl enable --now personal-hub.service
sudo systemctl status personal-hub.service
```
Key invariants:
- Keep `WorkingDirectory` consistent so `agy` spawn and `--conversation <id>` resumes share the same CWD.
- Keep `PERSONAL_HUB_HTTP_HOST=127.0.0.1` so the unauthenticated local UI (`:3777`) stays loopback-only; open TCP `4189` (Bearer-authenticated federation) only to your trusted LAN / Tailscale subnet if UFW or firewalld is active.
- Pin `PERSONAL_HUB_FEDERATION_URL=http://<linux-host-ip>:4189` so macOS peers do not depend on Linux `.local` mDNS resolution.

---

## 5. Pair & Verify Multi-Host Federation (`:4189`)

### 5.1 Mutual 6-Digit PIN Handshake
1. On **Linux (`linux-server`)**, open a 3-minute single-use PIN window:
   ```bash
   /usr/local/node22/bin/node /srv/personal-hub/core/daemon.mjs peer pair \
     --data-dir "$HOME/.personal-hub" --json
   ```
2. On **macOS / workstation**, join using the 6-digit PIN:
   ```bash
   node ~/workspace/personal-hub/core/daemon.mjs peer join \
     http://<linux-host-ip>:4189 <6-DIGIT-PIN> \
     --name linux-server \
     --data-dir ~/.gemini/antigravity/personal-hub --json
   ```
   *(If Linux cannot resolve the workstation's `.local` hostname, Personal Hub's inbound `pair-pin` handler automatically falls back to the caller's reachable TCP socket IP.)*

### 5.2 Verify End-to-End Health & MCP Roundtrip
```bash
# Bidirectional federation ping (expect ok: true on both sides)
ssh <linux-host> '/usr/local/node22/bin/node /srv/personal-hub/core/daemon.mjs peer ping --data-dir "$HOME/.personal-hub" --json'
node ~/workspace/personal-hub/core/daemon.mjs peer ping linux-server --data-dir ~/.gemini/antigravity/personal-hub --json

# Verify agy CLI on Linux can call personal_hub_mcp tools
ssh <linux-host> 'env -i HOME="$HOME" PATH="$HOME/.local/bin:/usr/bin:/bin" SSH_CONNECTION=1 \
  "$HOME/.local/bin/agy" -p "Call hub_status and hub_peers (op: list) and print a one-line JSON summary." \
  --output-format json --model flash --dangerously-skip-permissions < /dev/null'
```

---

## 6. Daily Remote Control UX Workflows & Troubleshooting

### Keeping the Remote Control Sidebar Clean & Live
- **Best UX for interactive work:** Start new interactive sessions directly in the Web Remote Control UI (`https://antigravity.google.com/r/<instance-id>`). They stream live immediately and already have all 18 `personal_hub_mcp` tools and 5 skills loaded.
- **Surfacing out-of-band `agy -p` sessions:** `antigravity-cli-daemon.service` reconciles `conversation_summaries.db` at startup. After spawning a brand-new durable background agent via `hub_spawn_session`, run a manual reload when you want it in the Web UI sidebar:
  ```bash
  systemctl --user restart antigravity-cli-daemon.service
  ```
  *(Leave daemon restarts manual rather than hooking `spawn`, so active WebRTC Remote Control sessions are never disconnected.)*
- **Pruning test/throwaway conversations:**
  ```bash
  ~/.local/bin/agy conversations list
  ~/.local/bin/agy conversations clean --yes <conversation-id...>
  systemctl --user restart antigravity-cli-daemon.service
  ```
- **Viewing the Linux host's Personal Hub Web UI:**
  - From macOS Desktop: open the Personal Hub sidebar (federated `linux-server:<agent>` entries appear automatically).
  - Direct full UI for Linux: run `ssh -L 3777:127.0.0.1:3777 <linux-host>` and open `http://127.0.0.1:3777`.

### Common Issues & Fixes
| Symptom | Root Cause | Fix |
|---|---|---|
| `agy` fails in systemd with `Failed to load stored token from keyring... org.freedesktop.secrets` | Headless Linux systemd has no D-Bus keyring and `SSH_CONNECTION` is unset | Add `Environment=SSH_CONNECTION=1` and `Environment=HOME=/home/<user>` to the systemd unit (or child env). |
| `CLI Project: No conversations yet` in Web Remote Control | Daemon started before external `agy -p` conversations were written to SQLite | Run `systemctl --user restart antigravity-cli-daemon.service` and refresh the browser tab. |
| `Cannot find module 'node:sqlite'` | System `/usr/bin/node` is Node 18/20 instead of Node 22.5+ | Explicitly invoke `/usr/local/node22/bin/node` in `ExecStart`, `agy mcp add`, and CLI commands. |
| `agy -p` hangs in non-interactive scripts | Waiting on open stdin pipe | Pass `< /dev/null` when invoking `agy -p` over SSH or scripts. |
| `hub.sock` bind error (`EINVAL`) | Unix socket path > 108 bytes | Keep `--data-dir` short (e.g., `/home/<user>/.personal-hub`). |
