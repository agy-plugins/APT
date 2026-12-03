# APT CLI (`@agy-plugins/apt`)

Zero-dependency ESM bootstrap installer, environment doctor, and status CLI for **APT (Antigravity Project Threads)**.

> Runs on **Node.js >= 18.0.0** so pre-flight diagnostics work even before you upgrade Node.js to **>= 22.13.0** (required by the APT plugin's native `node:sqlite` storage, or via Antigravity 2.0's bundled `agy-node`).

## Quick Start

```bash
# Install APT (stable channel -> main branch)
npx @agy-plugins/apt

# Install Dev / Pre-release channel (-> dev branch)
npx @agy-plugins/apt install --channel dev

# Preview install plan without touching disk
npx @agy-plugins/apt install --dry-run

# Run non-destructive diagnostics (git, Node >= 22.13.0 / agy-node, dual-install check)
npx @agy-plugins/apt doctor

# Read-only status check (version, branch, commit SHA, updateChannel, conflict guard)
npx @agy-plugins/apt status
```

## Commands & Options

| Command | Description |
| :--- | :--- |
| `install` (default) | Clones `https://github.com/agy-plugins/APT.git` into `~/.gemini/config/plugins/apt` with full `.git` history for the built-in updater. Never overwrites existing installs. |
| `doctor` | Checks `git`, Node.js `>= 22.13.0` / Antigravity `agy-node`, plugin directory integrity, and `project-threads` dual-install conflicts. |
| `status` | Inspects `plugin.json`, Git branch / short SHA, `settings.json` `updateChannel`, and dual-install status without side effects. |

| Option | Description |
| :--- | :--- |
| `--channel <stable\|dev>` | Track `main` (`stable`, default) or `dev` (`dev`). |
| `--dry-run` | Print planned `git clone` command and environment checks without writing to disk. |
| `--dir <path>` | Override target installation directory. |
| `--json` | Output structured JSON. |
| `--lang <en\|zh>` | Force English or Chinese output. |
| `-h, --help` | Show CLI help. |
| `-v, --version` | Show CLI version. |

## Safety Guarantees

- **Zero runtime dependencies**: `"dependencies": {}`, pure Node.js ESM (`type: "module"`).
- **Non-destructive**: Never deletes or overwrites existing `apt` or legacy `project-threads` directories; dual-install conflicts emit copy-pasteable manual commands instead.
- **Strict argument handling**: `execFileSync` / `spawnSync` with argument arrays and `shell: false`, `--` option termination for `git clone`, and channel allowlisting.

## Environment Overrides

- `ANTIGRAVITY_GEMINI_DIR`: Override base `.gemini` directory.
- `ANTIGRAVITY_APP_DATA_DIR`: Override Antigravity AppData directory.
- `ANTIGRAVITY_AGY_NODE`: Explicit path to `agy-node` for runtime fallback probing.
