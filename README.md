# anpan-os

A self-hosted home server dashboard in a single binary, built with **Bun**, **ElysiaJS** and **React**: Docker Compose apps, a desktop-like file manager, an app store, backups and a music player, from one web UI.

## Screenshots

| Dashboard | File manager | File manager options |
| :-: | :-: | :-: |
| ![Dashboard](showcases/dashboard.webp) | ![File manager](showcases/files.webp) | ![File manager options](showcases/files-options.webp) |
| **Music player** | **Server settings** | |
| ![Music player](showcases/music.webp) | ![Server settings](showcases/settings.webp) | |

## Features

**Apps (Docker Compose)**
- Install, start, stop, restart, update and delete stacks; a Monaco YAML editor with templates; per-stack env files
- Installs, updates and migrations run as server jobs that keep going when the tab closes (**Jobs** menu)
- Port clashes stop an install before it starts; a failed install cleans up after itself
- Live container logs, one-click image updates (one stack or all), compose drift doctor and repair
- Tiles can open a different URL per host (LAN IP vs. a domain behind a reverse proxy)

**App Store** — browse and install from any CasaOS-compatible GitHub repo; `$PUID`/`$PGID`/`$TZ` and data folders filled in. Pin external links on the dashboard too.

**Backups** — the system and each app's stack and data into a folder or a downloadable `.tar`; apps stop while copied (or copy live, per app); restore per app, with rollback if it fails.

**File manager**
- Click to select, double-click to open, Ctrl/Shift ranges, rectangle selection, drag files onto a folder to move them (with a confirmation)
- Columns you can resize, move, show and hide (incl. Created, Permissions, Owner); sort by any column; group by kind, date, size or first letter; settings per browser
- Rename and batch rename with live preview; Copy to… / Move to… through a folder browser; Wrap in new folder; Copy Path
- Archives as background jobs with safety limits: create and extract zip, tar and tar.gz (here, or into a folder named after the archive); with [7-Zip](https://www.7-zip.org) installed, also extract RAR and 7z, create 7z, and set or enter a password (zip AES-256 or 7z)
- Copy and move with a progress list per item; chmod/chown UI; folder sizes
- Work in a folder a user owns runs as that user, not root

**Music player** — keeps playing across pages; queue, playlists, media keys; ID3 tag editor.

**Security and settings**
- Passkeys, two-factor sign-in (TOTP + recovery codes), OpenID Connect (Pocket ID, Authelia, Authentik, Keycloak…)
- Password sign-in everywhere or only on the local network; changed in the browser, no restart
- Your own login screen (title, logo, background) and wallpaper; System, Light and Dark themes
- API keys with scopes, an OpenAPI description, and an MCP server for AI agents
- Browser terminal behind the system login; Samba shares; port scanner; system monitor; HTTPS and optional HTTP/2

## Requirements

- Linux (systemd) or macOS 11+ (launchd), x86-64 or arm64
- Docker with the Compose plugin
- Optional: 7-Zip 25.01+ (`7z`, or `7zz` on macOS) for 7z and password-protected archives; RAR also needs its RAR decoder (Debian/Ubuntu: `apt install 7zip-rar`)
- **Runs as root** (Docker, the file manager, CasaOS migration)
- [Bun](https://bun.sh) ≥ 1.5 only to build from source; release binaries need nothing

**macOS notes:** Docker Desktop, OrbStack, Colima and Rancher Desktop are found automatically. Samba shares need `brew install samba`. AirPlay holds port 5000, so the installer picks the next free port. Protected folders need Full Disk Access for `/usr/local/bin/anpan-os` (System Settings → Privacy & Security), granted again after an update.

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/deckyfx/anpan-os/main/install.sh | sudo bash
```

Downloads the binary for your platform, checks its SHA-256, writes a config and installs a service (systemd on Linux, a LaunchDaemon on macOS). Open `http://<server>:5000` and finish the setup wizard. Re-running it updates; options go after `bash -s --`:

| Option | Effect |
| --- | --- |
| `-l, --list` | List releases (no root needed) |
| `-r, --release TAG` | Install a specific release; going back asks first (config and database are not downgraded) |
| `-y, --yes` | Never prompt |
| `-f, --force` | Reinstall even if identical |

| | Linux | macOS |
| --- | --- | --- |
| Config | `/var/lib/anpan-os/config.toml` | `/usr/local/var/anpan-os/config.toml` |
| Logs | `journalctl -u anpan-os -f` | `tail -f /usr/local/var/anpan-os/anpan-os.log` |

<details>
<summary>Manual download</summary>

```bash
case "$(uname -s)" in Linux) OS=linux ;; Darwin) OS=darwin ;; esac
case "$(uname -m)" in x86_64|amd64) ARCH=x64 ;; aarch64|arm64) ARCH=arm64 ;; esac
ASSET="anpan-os-${OS}-${ARCH}"; BASE="https://github.com/deckyfx/anpan-os/releases/latest/download"
curl -fsSL "$BASE/$ASSET" -o "$ASSET" && curl -fsSL "$BASE/$ASSET.sha256" -o "$ASSET.sha256"
if [ "$OS" = darwin ]; then shasum -a 256 -c "$ASSET.sha256"; else sha256sum -c "$ASSET.sha256"; fi || exit 1
chmod +x "$ASSET" && sudo mv "$ASSET" /usr/local/bin/anpan-os
[ "$OS" = darwin ] && sudo xattr -d com.apple.quarantine /usr/local/bin/anpan-os 2>/dev/null
sudo anpan-os
```
</details>

### Upgrading

- **Web UI:** version dialog → **Update now** (runs on the server; reloading doesn't stop it)
- **Terminal:** `sudo anpan-os --upgrade` (`--check` to only look)
- **Script:** re-run the one-liner, or `--release` to pick a version

Config and database are kept; migrations run on the next start.

## CLI

`anpan-os` with no arguments starts the server. These run one task and exit:

| Flag | Purpose |
| --- | --- |
| `--upgrade [--check]` | Install the latest release and restart |
| `--doctor` | Check required system binaries |
| `--compose-doctor [--all]` | Report stacks whose containers point at the wrong compose file |
| `--compose-repair <stack…> \| --all` | Re-anchor them onto the managed compose folder |
| `--reset-user` | Start the account over (setup wizard on next start) |
| `-v, --version` / `-h, --help` | Version / help |

## API and MCP

Create a key in **Account → API keys**, then call the same API the UI uses (`/api/openapi.json` lists every route):

```bash
curl -H "Authorization: Bearer $ANPAN_API_KEY" https://anpan.local:5000/api/docker/stacks
```

| Scope | Allows |
| --- | --- |
| `read` | GET requests, except files |
| `operate` | `read` + install, start, stop and update stacks, App Store, bookmarks (no delete, files, Samba or shutdown) |
| `full` | Everything except account settings, backups and API keys |

Treat an `operate` or `full` key like a root password: a compose file can mount any host path. Keys never reach account or server settings, and changing your password revokes them all.

**MCP** (Claude Code and other MCP clients), tools limited by the key's scope:

```bash
claude mcp add --transport http anpan https://anpan.local:5000/api/mcp \
  --header "Authorization: Bearer $ANPAN_API_KEY"
```

## Configuration

```toml
[server]
port = 3000
bind = "local"        # "local" = 127.0.0.1 | "public" = 0.0.0.0
# tls_cert = "/path/to/cert.pem"
# tls_key  = "/path/to/key.pem"
# http2 = false       # needs TLS

[compose]
# folder = "/var/lib/anpan-os/composes"

[apps]
# data_root = "/DATA/AppData"   # one data folder per app
# puid = 1000
# pgid = 1000
# tz = "Europe/Berlin"

[files]
root = "/"
# extract_max_gb = 10

[terminal]
# enabled = true
# record_commands = true

[auth]
# disable_login_method = []     # "form" and/or "passkey", off for good
```

All runtime data (config, database, compose files) lives under `/var/lib/anpan-os/` by default.

> With password sign-in limited to the local network, don't put a header-less TCP relay in front of anpan-os that makes outside connections arrive from a private address; a router's port forward is fine.

## Development

```bash
git clone git@github.com:deckyfx/anpan-os.git && cd anpan-os
bun install
sudo bun run migrate
sudo bun run dev        # http://localhost:3000
```

| Command | Description |
| --- | --- |
| `bun run dev` | Start with hot reload |
| `bun run build` | Build the binaries |
| `bun run typecheck` | Type check |
| `bun run test` | Run the tests |
| `bun run db:generate` | New migration from schema changes |

## Changelog and license

Changes per release: [ROADMAP.md](ROADMAP.md). License: MIT, see [LICENSE](LICENSE).
