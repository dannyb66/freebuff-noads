# freebuff-noads

Run the installed Freebuff CLI without showing ads.

`freebuff-noads` is a small wrapper. It starts the same `freebuff` command and forwards every argument, working directory, terminal interaction, and exit code. It runs the official CLI and does not call Freebuff servers directly. Login, models, tools, history, settings, and updates stay the same.

## Requirements

- Node.js 20 or newer
- Git (to download this repo)
- Freebuff CLI installed and logged in (`npm install -g freebuff`)

If Freebuff is not installed yet, follow [Fresh machine setup](#fresh-machine-setup-linux-and-macos).

## Fresh machine setup (Linux and macOS)

These steps start from a new Linux or macOS computer with internet access. They install Freebuff, log in, and then install `freebuff-noads`.

### 1. Install Git and Node.js 20 or newer

Install Git and curl first if they are missing:

- Ubuntu or Debian: `sudo apt update && sudo apt install -y git curl`
- Fedora: `sudo dnf install -y git curl`
- macOS: `xcode-select --install` installs Git. curl is built in.

Install nvm, then Node.js 20:

```bash
curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
export NVM_DIR="$HOME/.nvm"
. "$NVM_DIR/nvm.sh"
nvm install 20
nvm alias default 20
```

Check that Node.js and npm work:

```bash
node --version   # should print v20 or newer
npm --version
```

nvm writes its setup lines to your shell profile. Open a new terminal after setup if `node` is not found later.

### 2. Install Freebuff

```bash
npm install -g freebuff
```

The first run downloads the Freebuff binary.

### 3. Log in to Freebuff

```bash
freebuff
```

Complete the login steps shown on screen, then exit the Freebuff UI.

### 4. Install and start freebuff-noads

```bash
npm install -g git+https://github.com/dannyb66/freebuff-noads.git
freebuff-noads
```

`freebuff-noads` forwards all arguments to Freebuff and hides ads. Check the version:

```bash
freebuff-noads --version
```

## Install and use

If Freebuff and Node.js 20 or newer are already installed, install the wrapper from this public repo:

```bash
npm install -g git+https://github.com/dannyb66/freebuff-noads.git
freebuff-noads
```

For a local checkout instead:

```bash
git clone https://github.com/dannyb66/freebuff-noads.git
cd freebuff-noads
npm link
freebuff-noads
```

Or run it directly from the checkout:

```bash
node bin/freebuff-noads.js --version
node bin/freebuff-noads.js
```

All arguments go to Freebuff. For example:

```bash
freebuff-noads --cwd ~/my-project
freebuff-noads --continue
```

### Environment variables

- `FREEBUFF_BIN`: path to the Freebuff launcher or binary. Default: find `freebuff` on `PATH`.
- `FREEBUFF_NOADS_TRACE`: optional file path. The wrapper appends one JSON line for each blocked request, with method, host, and path only. It never logs headers, tokens, or bodies.

## How it works

1. The wrapper finds the installed `freebuff` CLI.
2. It adds `--preload=<preload.cjs>` to `BUN_OPTIONS` and starts Freebuff with a real terminal. The equals form matters: Bun reads `BUN_OPTIONS` before the command line, and a space-separated `--preload <file>` makes child `bun test`, `bun run`, and `bun install` commands misread the subcommand as a script name.
3. The preload runs before Freebuff app code. It removes its own startup entry and cache entry and restores `BUN_OPTIONS`, so Freebuff does not print a preload warning.
4. The preload wraps `fetch` only in the Freebuff process. It returns empty results for ad routes and passes all other requests through unchanged.
5. A guard checks that the running program is the Freebuff executable. Other Bun processes that inherit `BUN_OPTIONS` load the preload, return immediately, and keep normal behavior.

### Blocked routes

Routes are matched only on Freebuff, Codebuff, and loopback hosts.

| Method | Path | Result |
|---|---|---|
| `POST` | `/api/ads` or `/api/v1/ads` | `200 {"ads":[],"provider":"first_party"}` |
| `GET` | `/api/v1/ads/proposal` | `200 {"proposal":null}` |
| `POST` | `/api/v1/ads/agentic/offer` | `200 null` |

Everything else goes to the original `fetch`. `/api/v1/ads/policy` is left alone because it holds placement settings, not ad content. Other ad-related endpoints in Freebuff, such as impression, click, engagement, and report routes, also pass through; they carry no ads when the serving routes return empty.

## Loop support

Loop support is parked for now. `freebuff-noads loop` is not implemented, and this repo does not plan to add it in the current version.

Freebuff CLI has no `/loop` command, no prompt flag, and no headless mode. Research notes and a possible design are kept in [docs/claude-code-loop.md](docs/claude-code-loop.md) for later review. That design is not part of this release.

## Tested version

Checked with the Freebuff `0.2.40` cached binary and the installed `0.2.39` npm launcher on macOS on December 31, 2026. The npm registry listed `0.2.40` on that date. Ad routes may change in later Freebuff versions. The tests make route updates small.

## Checks

```bash
npm test              # unit and process tests
npm run check         # syntax check plus tests
npm run verify:real   # compare wrapper and installed Freebuff --version and --help
npm run smoke:tui     # render the TUI in a terminal and check the screen for ads and warnings
npm run pack:check    # show files that would be published
```

`verify:real` and `smoke:tui` need the real Freebuff CLI and a logged-in account. `smoke:tui` uses the current folder unless you pass `--cwd`, renders the Freebuff screen, then stops the UI with Ctrl+C. It writes a report, the saved UI screen, the raw capture, and the trace file to a temp folder.

## CI and release

- `.github/workflows/ci.yml` runs on Ubuntu and macOS with Node 20 and 24. It runs `npm ci`, `npm run check`, and `npm run pack:check`.
- `.github/workflows/compat.yml` runs daily or on demand. It installs the latest Freebuff and runs `npm run verify:real`.
- Release steps: update the version in `package.json`, run all checks, tag the commit, and publish only after review. Nothing in this repo publishes automatically.

## Rollback and maintenance

- Rollback: stop using `freebuff-noads`, use `freebuff` directly, or delete this repo. Freebuff itself is never changed.
- If an ad appears after a Freebuff update: run with `FREEBUFF_NOADS_TRACE=/tmp/freebuff-noads-trace.jsonl`, inspect the request path, add it to `TARGETS` in `lib/preload.cjs`, and add a test.
- If Freebuff changes its preload handling or stops supporting `BUN_OPTIONS`, the wrapper may need an update. `npm run verify:real` and `npm run smoke:tui` catch the warning case.

## Limits and terms

- Freebuff is funded by ads. Ads are part of its designed behavior: Freebuff's public product spec says ads are always enabled and cannot be disabled. This wrapper changes that behavior.
- Freebuff's Terms of Service (effective December 26, 2026) provide free access only "through the normal interfaces and intended functionality" of its products. They also say you may not reach model inference other than through normal use of an official product, including "through scripts, custom clients, wrappers, integrations, or third-party software," and they require a human to start each session. Hiding ads or injecting code into the CLI may conflict with these terms and can lead to account suspension or termination. Read https://freebuff.com/terms-of-service and use this project at your own risk. This is not legal advice. Check the terms before sharing or redistributing this project.
- `freebuff-noads` does not bypass login, usage limits, or paid-plan checks.
- It hides display ads and sponsored-task offers only. Other UI, such as the streak and referral box, stays unchanged.
- Child Bun commands started by Freebuff may briefly load a no-op preload because Bun passes the startup environment to children. The executable guard prevents any effect outside Freebuff, and `--preload=<path>` keeps child `bun` commands working.
- Windows is best-effort and not verified. macOS and Linux are the supported targets.

## License

MIT
