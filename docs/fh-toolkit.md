# Flux Hub Operator Toolkit

Reference for the two commands an operator types: **`fh-toolkit`** (scaffold, sign,
validate, assemble) and **`fh-agent`** (the long-running agent, plus its preflight).

This is a *reference*, not a runbook. It answers "what does this flag do, what does this
command read and write, what happens if I get it wrong". For the ordered from-zero
walkthrough, see [`operator-onboarding.md`](operator-onboarding.md). For what each file in
your operator directory *is*, see [`FluxHub-overview.md`](FluxHub-overview.md).

> **On the names.** The platform is **Flux Hub**, and the toolkit is **`fh-toolkit`**
> (renamed from `mt-manifest`: only two of its commands were ever about manifests).
> The agent is still **`fh-agent`**, and the environment variables are still `MT_*`
> (`MT_BASE_URL`, `MT_PUBKEY`) — that is deliberate, not an oversight. They point at an
> unchanged endpoint and are read across three repos, so renaming them would buy nothing
> and cost a coordinated migration. **Every command in this document is literal** — type
> it exactly as written.

---

## The two tools at a glance

| | `fh-toolkit` | `fh-agent` |
|---|---|---|
| Image | `ghcr.io/w2vy/fh-toolkit:latest` | `ghcr.io/w2vy/fh-agent:latest` |
| Lifetime | one-shot, run by hand | long-running daemon |
| Runs where | your agent host, in your operator directory | same host, via `compose.yaml` |
| Holds secrets | no — your key is generated into the mounted directory, never baked in | yes — Proxmox token, manifest key |
| Network | offline by default; only the `--check-*` flags reach out | outbound only, always |

`fh-toolkit` produces the files. `fh-agent` consumes two of them (`.env.operator`,
`data/inventory.json`) and does the work.

---

## Running them

### `fh-toolkit` — define it as a shell function

⚠️ **A function, not an alias.** An alias does not expand when it appears as an argument
to another command, so wrapping it (in a script, `time`, `sudo`, `watch`, a capture
harness) fails with `command not found`.

```sh
docker run --rm ghcr.io/w2vy/fh-toolkit:latest wrapper > ~/.fh-toolkit.sh
echo '[ -f ~/.fh-toolkit.sh ] && . ~/.fh-toolkit.sh' >> ~/.bashrc
. ~/.fh-toolkit.sh
```

**The image emits the wrapper**, so the two can never drift: a change like the guarded
`-t` ships with the same build that needs it, and `fh-toolkit --update-wrapper` reinstalls
both functions later. This is not a curl-to-shell — it is the tool you already run,
printing the invocation it wants, and the file is plain text you can read first.

⚠️ It replaces `~/.fh-toolkit.sh` wholesale, so put anything of your own in your rc file
rather than in it. The header says as much.

It defines **two** functions, `fh-toolkit` and `fh-agent`. `fh-toolkit wrapper` prints
them without installing anything (`--toolkit` or `--agent` for one), which is how the
block below stays honest — a test asserts these are the same bytes the image emits:

```sh
fh-toolkit() {
  local img=ghcr.io/w2vy/fh-toolkit:latest
  local stamp="${XDG_CACHE_HOME:-$HOME/.cache}/fh-toolkit.pulled"
  # `--refresh` and `--update-wrapper` are consumed HERE, never passed on: the CLI runs
  # inside the container and can neither replace its own image nor write to your home
  # directory. Alone each does its job and stops; followed by a command it runs that too.
  if [ "$1" = "--refresh" ]; then
    shift
    docker pull "$img" || return 1
    mkdir -p "$(dirname "$stamp")" && touch "$stamp"
    [ $# -eq 0 ] && return 0
  fi
  if [ "$1" = "--update-wrapper" ]; then
    shift
    local rc="${FH_TOOLKIT_RC:-$HOME/.fh-toolkit.sh}"
    docker pull "$img" || return 1
    mkdir -p "$(dirname "$stamp")" && touch "$stamp"
    # Write a temp file and mv only on success. A bare `> "$rc"` truncates BEFORE docker
    # runs, so one failed pull would leave you with an empty wrapper and no way to
    # regenerate it — the one unrecoverable state this command could have had.
    local tmp
    tmp="$(mktemp "${rc}.XXXXXX")" || return 1
    if docker run --rm "$img" wrapper > "$tmp" && [ -s "$tmp" ]; then
      mv "$tmp" "$rc" && echo "wrapper updated: $rc"
    else
      rm -f "$tmp"
      echo "error: could not generate the wrapper — $rc left as it was" >&2
      return 1
    fi
    # Redefining a function while it is running is fine: bash already parsed this body.
    # The new definitions take effect from the next call.
    . "$rc" || return 1
    [ $# -eq 0 ] && return 0
  fi
  # Refresh the image at most once every 15 minutes, tracked by a stamp file.
  if [ ! -e "$stamp" ] || [ -n "$(find "$stamp" -mmin +15 2>/dev/null)" ]; then
    if docker pull -q "$img" >/dev/null 2>&1; then
      mkdir -p "$(dirname "$stamp")" && touch "$stamp"
    else
      echo "note: could not refresh $img — using the cached image" >&2
    fi
  fi
  # -t only when both ends really are a terminal. With it, `init`'s prompts and the
  # interactive session behave; without the guard, the same function inside a script or
  # a pipeline dies with "the input device is not a TTY". Unquoted on purpose — quoted,
  # it would pass an empty argument to docker.
  local tty=""
  [ -t 0 ] && [ -t 1 ] && tty="-t"
  # FH_WRAPPER lets the container tell a current wrapper from a stale one; `doctor`
  # reports the mismatch. /etc/hosts read-only so hostnames resolve inside the container
  # as they do at your prompt — see operator-onboarding.md Step 0.5 for the loopback edge.
  # `diagnose` needs what only this side can see: the container has no Docker socket, so
  # the agent's logs and running version are collected here and handed in. The temp file
  # sits in $PWD because that is the one directory the container shares, and mktemp makes
  # it private to you. A failed collection leaves it empty, which diagnose reports.
  local -a diag=()
  local diag_logs=""
  if [ "$1" = "diagnose" ]; then
    diag_logs="$(mktemp .fh-diagnose-logs.XXXXXX)" || return 1
    docker compose logs --no-color --no-log-prefix --timestamps --tail 20000 agent > "$diag_logs" 2>/dev/null
    diag=(-e "FH_DIAGNOSE_LOGS=$diag_logs")
    if type fh-agent-running-version >/dev/null 2>&1; then
      diag+=(-e "FH_AGENT_RUNNING=$(fh-agent-running-version)")
    fi
  fi
  docker run --rm -i $tty -e FH_WRAPPER=12 "${diag[@]}" -v "$PWD:/work" \
    -v /etc/hosts:/etc/hosts:ro -u "$(id -u):$(id -g)" "$img" "$@"
  local rc=$?
  [ -n "$diag_logs" ] && rm -f "$diag_logs"
  return $rc
}
```

`fh-toolkit --refresh` forces the pull the stamp would otherwise defer — alone it pulls
and stops, and followed by a command (`fh-toolkit --refresh doctor --check-hub`) it pulls
and then runs it. `fh-toolkit --update-wrapper` does the same for the wrapper itself:
pulls, regenerates, and re-sources. Both have to live in the wrapper, because the CLI runs
*inside* the container and can neither replace its own image nor write to your home
directory. (Reaching the CLI with either flag is itself the diagnosis, and it says so.)
The agent's counterpart is `fh-agent update`: it pulls the *agent's* tag and restarts the
loop onto it — see [`fh-agent`](#fh-agent--compose-written-for-you) below for what it
prints. (`fh-toolkit --update-agent` was an alias for it; retired with wrapper v5.)

Five things in that wrapper are load-bearing:

- **`-i`** — without it the container gets no stdin and `init`, the only subcommand that
  asks questions, prints its first prompt and exits at EOF with no error. Every other
  subcommand still works, so the tool looks half-broken rather than mis-invoked.
- **the guarded `-t`** — `-i` gives the container stdin; `-t` gives it a *terminal*, which
  is what makes prompts redraw, input echo sanely and the interactive session usable. It
  is guarded because `-t` on something that is not a terminal fails outright with "the
  input device is not a TTY" — so the same function keeps working inside a script or a
  pipeline, where it silently drops to `-i` alone.
- **`-v "$PWD:/work"`** — the container's `/work` *is* your operator directory. Every
  path default below (`.`) resolves there, which is why the commands take no arguments
  when you run them in the right place.
- **`-e FH_WRAPPER=4`** — how the container tells a current wrapper from a stale one, or
  from none at all. It exists because on 2026-09-06 the tool was renamed, published, and
  changed nothing for its only operator: his shell still defined `mt-manifest()` against
  an image name that no longer publishes, and *neither side could say so*. `fh-toolkit
  doctor` now reports it (`WRAPPER_STALE` / `WRAPPER_UNKNOWN`) and a session says it once
  in the banner — not on every command, because a warning printed every time is a warning
  nobody reads.
- **the stamp file** — `docker run` never re-pulls, so without it you keep running
  whatever image you first pulled, indefinitely, while the docs describe a newer one.
  15 minutes, measured: a `docker pull` of an image that is already current costs about a
  second and moves no layers — it fetches the manifest, matches the digest and stops. A
  redundant pull *is* the cheap check, so there is nothing cheaper to write instead. To
  pull every time, drop the block and add `--pull always` to the `docker run`.

  `fh-toolkit version` says which build is actually answering:

  ```console
  $ fh-toolkit version
  fh-toolkit 0.1.0
    build   9c6f819c8600429701eeb50640cf3ca30ae1fe41
    built   2026-08-24T19:42:00Z
  ```

  The SHA is a commit in `moltentech-operator`, so `git log 9c6f819` says exactly what is
  and is not in the CLI you just ran — paste it into any bug report. A build with no
  image metadata reports `source checkout` instead of guessing.

### `fh-agent` — compose, written for you

`fh-toolkit init` writes `compose.yaml` (pinned image, `./data` mounted read-only, its
own project name, no published ports), and the same `~/.fh-toolkit.sh` that defines
`fh-toolkit` defines an `fh-agent` function that drives it. Run everything from your
operator directory:

```sh
fh-agent doctor      # the credentialed preflight — run it before the first start
fh-agent dry-run     # Flux Hub connectivity and auth, without touching Proxmox
fh-agent start       # run the loop in the background
fh-agent status      # is it running, which version, and is a newer one waiting
fh-agent logs        # follow the log (Ctrl-C stops watching, not the agent)
fh-agent logs --tail 50
fh-agent restart     # APPLY a change to .env.operator or data/inventory.json
fh-agent stop        # stop and remove the container
fh-agent update      # pull the newest build and restart onto it
fh-agent version     # running vs pulled vs published, no credentials needed
```

Each verb is one `docker compose` command underneath (`start` = `up -d`, `stop` = `down`,
`status` = `ps`, `restart` = `up -d --force-recreate`, `update` = `pull` then that), so
`docker compose …` in the directory does the same thing if you prefer it. The verbs exist
so you never have to remember which compose command re-reads your settings:

⚠️ **After editing `.env.operator`, `fh-agent restart`.** The agent reads its settings only
when the container is *created*, and `docker compose restart` (like `docker restart`)
re-reads nothing — the agent comes back on the old values and the fix "doesn't work".
`fh-agent restart` is deliberately `up -d --force-recreate`, so the obvious word does the
right thing. This is the single most common reason a corrected key keeps returning 401.

⚠️ **All three images track `:latest`, and nothing re-pulls on its own.** `docker run` and
`docker compose up -d` both use the image already on the host, so you keep running whatever
you first pulled — indefinitely. `fh-agent update` takes the newer build; the `fh-toolkit`
function above does the same for itself with its 15-minute stamp file; the Coalition does
neither. Because the tag moves, **your files no longer record which build is live** —
`fh-toolkit doctor --check-hub` reports the deployed Coalition build, and that is what
replaces a version pin. For a run you need to reproduce byte-for-byte, deploy a digest
(`w2vy/coalition@sha256:…`) instead of a tag.

The one-shot checks can also go direct, which is all the function does for them:

```sh
docker run --rm --env-file .env.operator -v "$PWD/data:/data:ro" \
  ghcr.io/w2vy/fh-agent:latest npm run doctor      # :staging if you onboarded against staging
docker run --rm --env-file .env.operator -v "$PWD/data:/data:ro" \
  -e AGENT_DRY_RUN=1 ghcr.io/w2vy/fh-agent:latest  # = fh-agent dry-run
```

One thing the function adds: it runs them on the network the loop runs on (a throwaway one if the
loop is stopped), so a host name in `PROXMOX_URL` resolves as it does for the loop. On Docker's
default network, which the direct commands above use, a name from the host's `/etc/hosts` can fail
with `ENOTFOUND` although the agent is fine. Needs wrapper v12 (`fh-toolkit --update-wrapper`).

⚠️ **`npm run doctor`, not a bare `doctor`.** The image sets `CMD` but no `ENTRYPOINT`, so
it inherits node's: a bare subcommand is handed to `node` and dies
`MODULE_NOT_FOUND: /app/agent/doctor`. `doctor` is genuinely the image's CLI — it is only
unreachable as a bare `docker run` argument. The `fh-agent` shell function does this for
you, and picks the tag out of your `compose.yaml`.

⚠️ **Bare `fh-agent` is the one place a wrapper disagrees with the tool it wraps.** The
image's own CLI reads `fh-agent [doctor]`, where no argument means *run the main loop in
the foreground*. Through the function that is a footgun — compose is already running one,
and a second agent for one provider is a real failure mode — so the function refuses and
lists its verbs. Run the loop with `fh-agent start`, never through the bare function.

⚠️ **An unknown word gets usage, not a stack trace** (wrapper v8). For the same reason as
`npm run doctor` above, a bare word handed to the image gets `node` prepended and dies
`MODULE_NOT_FOUND: /app/agent/<word>` — which reads like a broken *image*. It was: on
2026-09-13 an operator who had upgraded `fh-toolkit` in a shell that had been open since
09-11 typed `fh-agent restart` against the older function still loaded in that shell, which
had no `restart` branch. The function now prints its verbs instead, and — because the file
on disk carries its own `wrapper format vN` in the header — says so when the wrapper file
is newer than the function your shell has loaded:

```console
$ fh-agent restart
fh-agent: unknown command 'restart'
usage: fh-agent <doctor|dry-run|version|start|stop|restart|status|logs|update>
...
note: /home/op/.fh-toolkit.sh on disk is wrapper v8; the fh-agent() your shell has loaded is v7.
  you upgraded fh-toolkit in a shell that was already open, so bash kept the old
  definition. Reload it and try again:
    . /home/op/.fh-toolkit.sh          (or just open a new terminal)
```

That check costs one `sed` over one local file and only ever runs on the error path — no
`docker`, no network. Running something else *inside* the image still works, spelled as a
command the image really has: `fh-agent npm run <script>`, `fh-agent node -p '<expr>'`,
`fh-agent sh -c '<cmd>'`, or any path or `-flag`. (A stale function cannot fix itself, so
the note only appears from v8 forward — a shell still holding a v7 `fh-agent()` gets the
old stack trace until it is re-sourced.)

⚠️ **The function never pulls the agent.** `fh-toolkit` refreshes itself because it is the
thing you are invoking; pulling the *agent* would mean `fh-agent doctor` validated a build
your running loop is not on — passing here and failing in production. Instead `fh-agent
doctor` compares what is **running** against what is **on the host**, and what is on the
host against what is **published**, and tells you:

```
note: a newer ghcr.io/w2vy/fh-agent:latest is ON THIS HOST than the one your agent is running.
  take it with:  fh-agent update
```

It reports; it never acts, and it says nothing at all when it cannot tell. The first of
those two comparisons is the one that catches `docker compose pull` without
`--force-recreate` — a build downloaded and never run.

Acting is a separate, explicit verb:

```sh
fh-agent update
```

runs `docker compose pull && docker compose up -d --force-recreate` in your operator
directory and prints the running agent version before and after, so you can see whether
anything moved. Flux Hub shows the same running version on your listing page (agents ≥ 0.11.11
report it on every call) and flags one older than the hub was built against — that flag is
the cue to run this.

---

# `fh-toolkit`

```
fh-toolkit <keygen|init|slug|proxmox|stripe|inventory|level|doctor|diagnose|sign|env|verify> [options]   # one command, then exit
fh-toolkit                                                  # an interactive session
```

`fh-toolkit help` (also `--help` or `-h`) prints the whole command list, `doctor`'s
live-check flags, and a pointer back to this document — exit 0. An unknown subcommand
prints the same list and exits 1.

**With no arguments at all it opens an interactive session** — see
[Interactive session](#interactive-session) below.

**Every path option defaults to the file `init` wrote in the current directory.** Standing
in your operator directory, `doctor`, `sign` and `env` take no arguments at all.

| Command | One line | Reads | Writes |
|---|---|---|---|
| `keygen` | make your permanent signing identity | — | `manifest-key.pem`, `manifest-pubkey.txt` |
| `init` | interview → the whole scaffold, signed | `manifest-key.pem` | 8 files (see below) |
| `slug` | your slug, VM name prefix and hub — checked with Flux Hub | `config.env` (if any) | `config.env`; re-signs `manifest.json` when present |
| `level` | show or change Supporter ⇄ Operator | `config.env`, `secrets.env` | those two, and only those |
| `doctor` | prove every file agrees; optionally prove the live wiring | all of them | — |
| `diagnose` | a support file with secrets removed, and on your yes an AI answer from Flux Hub | all of them, agent logs | `fh-diagnose-<slug>-<time>.json` |
| `sign` | re-sign after a `config.env` edit | `config.env`, key | `manifest.json` |
| `env` | assemble the Flux environment blob | config + secrets + manifest | `env.json` |
| `verify` | re-check a signature you were handed | a manifest | — |
| `help` | the whole command list | — | — |

---

## Interactive session

```
fh-toolkit          # no arguments, and a terminal
```

Opens a session that runs the same commands, in one container, keeping state between
them:

```console
$ fh-toolkit
fh-toolkit 0.1.0
  build   4de297f…  built 2026-09-06T14:02:11Z
directory: /work
`help` lists the commands. `exit` or Ctrl-D leaves.

fh-toolkit> keygen
Wrote manifest-key.pem (KEEP SECRET — this signs your manifest).
...

fh-toolkit> init
...

fh-toolkit> doctor
...

fh-toolkit> exit
bye
```

**What it is for.** Three things a one-shot invocation cannot do:

- **A real terminal.** `init` is the only command that asks questions, and it needs a TTY
  to ask them properly. One `docker run -it` per session settles that once.
- **State carried between commands.** The tier minimums are fetched from Flux Hub once
  per base URL instead of once per command, so `init` then `doctor` makes one network
  call, not two.
- **One mount decision** instead of one per command.

**What it is not.** It is the same commands with state, not a shell. There is no `cd`,
no shell-out, no `!` escape, no globbing. The directory is **pinned** at start — the
mount *is* the directory — and every path option still defaults to it, so the commands
read exactly as they do at your prompt.

A command that fails ends the *command*, not the session: you get `error: …` and the next
prompt. That is the point of a session — a typo in `sign` should not throw away a fetched
tier table and make you re-enter the container.

`--refresh` is not a session command. It belongs to the shell function, because the CLI
runs inside the container and cannot replace its own image; run `fh-toolkit --refresh`
from your prompt instead.

**History** is kept in `.fh-toolkit-history` in the pinned directory, mode 0600, most
recent last. It holds only the commands typed at `fh-toolkit>`, never the answers to a
command's questions: a password or token secret typed into `init` is not saved. Commands
hold no secrets either — every option that takes a value takes a *path* (`--key`,
`--secrets`, `--in`, `--out`), never key material — so type secrets at the prompts, never
as arguments. It is per-machine scratch, so both `.gitignore` and `.dockerignore` exclude it.

⚠️ Up to 0.6.56 the history also saved prompt answers, hidden ones included (root@pam
password, Proxmox token secret, a pasted `COALITION_SIGNING_KEY`). 0.6.57 deletes a history
file written before it the first time a session opens. That file stayed on this machine
(mode 0600, never sent by `diagnose`); if anyone else can read that directory, change the
passwords and token secrets you typed into a session before 0.6.57.

⚠️ **No arguments and no terminal is an error, not a session.** It prints usage and exits
1. Opening a session on a pipe would read EOF and vanish, which is how a wrapper missing
`-t` used to make `init` look half-broken rather than mis-invoked. If you see it, your
wrapper predates the guarded `-t` — re-paste it from the top of this document.

---

## `keygen`

```
fh-toolkit keygen [--dir <dir>] [--force]
```

Generates an ed25519 keypair. Writes `manifest-key.pem` (mode 0600 — **KEEP SECRET**;
this signs your manifest) and `manifest-pubkey.txt`, and prints the public half.

⚠️ **This key is a once-ever identity.** Flux Hub pins its public half at first ingest.
Replacing it means re-onboarding — and silently overwriting it orphans you with no error
anywhere: the manifest simply stops matching what FH holds. So `keygen` **refuses to
overwrite** an existing `manifest-key.pem`. `--force` is only for a deliberate rotation.

It also backfills `MANIFEST_PUBKEY` in `.env.operator` if that file exists **and the slot
is empty**. On a first run there is no `.env.operator` yet, so this is a no-op; it earns
its place on the rotation path. A non-empty slot is a deliberate pin and is left alone —
silently repointing it is how a rotation loses the old key.

| Option | Default | Meaning |
|---|---|---|
| `--dir <dir>` | `.` | where to write the key and pubkey (`--out` is accepted as a synonym) |
| `--force` | off | overwrite an existing key — rotation only |

⚠️ **`--out` means a FILE on `sign` and `env`, and a DIRECTORY here.** `keygen` and `init`
accept `--dir` for that reason, and both refuse an option they do not know — until
2026-09-10 `keygen --dir somewhere` was taken as a bare argument and the key landed in the
current directory, reported as a success.

---

## `init`

```
fh-toolkit init [--dir <dir>] [--answers <answers.json>] [--force]
```

The installation interview. Roughly eight questions, then it writes and **signs** the
whole scaffold. `init` and `slug` are the two commands that need `-i` on the `docker run`.

The questions come in four blocks, in this order: **who you are** (hub, level, slug, VM
name prefix, display name, owner wallet, Flux app name — the same block `slug` asks on
its own), **Proxmox** (token, verified against the cluster), **what you sell** (prices and
Stripe — Operators only), then **your hardware** (hosts, storage, slots). Selling is asked
before hardware on purpose: each slot picks its tier from the list you priced.

### The first question is which hub

Production or staging — asked **first**, because everything that goes to the network from
then on has to know which registry it is talking to: the tier floors, and the checks below.
The two are separate registries with separate floors and separate names.

### Names are checked with Flux Hub as you type them

Your **slug** and your **VM name prefix** are permanent — the hub pins both at first ingest
— so `init` asks the hub whether each is free at the prompt where you can still change it,
instead of letting a collision surface as a rejected manifest (or, for a slug someone else
already holds, as the misleading `pubkey does not match`). A taken or reserved name is
re-asked on the spot. Your display name, host names and VM names are checked too; a
look-alike display name is a warning (the hub flags it for an admin), a VM name another
provider already uses is re-asked.

All of it is **advisory** — nothing is reserved, ingest re-checks and wins — and
**fail-soft**: if the hub cannot be reached you get one `could not reach … names are
checked again at ingest` note and the wizard carries on. The `--answers` path makes one
combined check after validation and prints what it finds, never refusing: it is the
scripted route, and ingest is the authority.

### The VM name prefix

Every VM name you declare starts with your prefix — `mt-` for `mt-187-c2`. The rule is
**2–8 lowercase letters/digits, starting with a letter, ending in `-`**, no hyphen inside
(`mt-c-` would emit names that also start with `mt-`). `fh-` is the Foundation's and is
refused. The wizard suggests one from your slug's initials and asks the hub whether it is
free; it lands in `config.env` as `PROVIDER_VM_PREFIX` and in your signed manifest as
`provider.vmNamePrefix`.

The slot prompts then ask only for the part **after** the prefix — `VM name suffix (after
"mt-")`, defaulting to `<host>-c<n>` — so a name outside your namespace cannot be typed.
The hub refuses a new slot whose name is outside the declared prefix; `doctor` reports the
same thing offline as `VMNAME_OUTSIDE_PREFIX`.

**Run `keygen` first.** `init` requires the key and checks for it **before the first
question** — it fills `MANIFEST_KEY` in two files from it and pins `MANIFEST_PUBKEY`, and
refuses to run rather than writing files with three holes in them.

### What it writes

| File | Mode | What it is |
|---|---|---|
| `config.env` | 0600 | non-secret configuration; the source the manifest is rendered from |
| `secrets.env` | 0600 | secret skeleton — `/onboard` fills in `COALITION_SIGNING_KEY` |
| `.env.operator` | 0600 | the agent's environment (Proxmox creds land here) |
| `data/inventory.json` | **0644** | your declared hosts and slots — published content, and the only file read from inside the container |
| `flux-app-spec.json` | 0600 | the Flux app definition for the Coalition |
| `compose.yaml` | 0600 | pinned `fh-agent` service, ready to `up -d` |
| `README.txt` | 0600 | your operating card: how to start, stop and watch the agent |
| `manifest.json` | 0600 | **signed** — this is what you paste at `/onboard` |

0600 is the default because a per-file judgement is a rule someone has to get right every
time a file is added, and getting it wrong once means a live Proxmox token readable by
every account on the host. `inventory.json` is the deliberate exception.

⭐ `inventory.json` goes in **`data/`**, not beside the rest. That directory is
bind-mounted into the agent at `/data`, and the mount is the **directory, not the file** —
a single-file mount pins the container to an inode that any atomic editor save detaches,
after which host edits silently stop reaching the agent. Nothing else may go in `data/`:
the agent must never be able to read `.env.operator` or `manifest-key.pem`.

### Refusals and precondition order

Both preconditions fire **before** the first question, which is the point:

1. **No `manifest-key.pem`** → dies telling you to run `keygen`.
2. **Any generated file already present** → refuses, listing them. `--force` replaces
   them: `manifest.json` is re-signed, a **new `SESSION_SECRET`** is generated (logging
   out any open Coalition sessions), and `data/inventory.json` is rewritten — it is
   authoritative over slot edits made anywhere else. `manifest-key.pem` is never touched.

### Derived, never asked

- **`MT_PUBKEY`** — fetched from `{MT_BASE_URL}/api/mt-pubkey`. Leaving it empty is a
  *delayed* failure: onboarding, the agent and provisioning all work without it, and only
  the checkout/manage leg breaks, long after the step that caused it. Fetched on **both**
  the interactive and `--answers` paths.
- **`MANIFEST_KEY`** — `base64 -w0` of the PEM, written into `secrets.env` and
  `.env.operator`.
- **`MANIFEST_PUBKEY`** — from `manifest-pubkey.txt`, or re-derived from the key if that
  file is gone, so a deleted pubkey file cannot leave the pin empty.
- **`SESSION_SECRET`** — 32 random bytes, hex. `--answers` may pin an existing value to
  keep sessions alive.
- **`COALITION_URL`** — derived from the Flux app name you choose
  (`https://<app>.app.runonflux.io`), never asked separately.
- **Tier minimums** — fetched live from the hub you chose in the first question, so the
  wizard quotes that hub's floor; falls back to the bundled table with a note if it is
  unreachable. (`--answers` uses the file's `mtBaseUrl`.)

### Non-interactive: `--answers`

`--answers answers.json` drives the **same** generator as the prompts — there is no second
implementation to drift. This is the CI path and the re-run-after-a-typo path.

Shape (see `Answers` in `protocol/src/scaffold.ts` for the full type):

```jsonc
{
  "providerSlug": "acme",           // required
  "vmNamePrefix": "ac-",            // required — every hosts[].slots[].vmName must start with it
  "providerName": "Acme Hosting",   // required
  "providerLocation": "US-East",    // optional
  "providerContact": "ops@acme.io", // optional
  "ownerAddress": "1L1wz2w…",       // required — the wallet that signs forever after
  "mtBaseUrl": "https://fluxhub.moltentech.us",
  "fluxAppName": "acmecoalition",   // COALITION_URL is derived from this
  "level": "operator",              // or "supporter"
  "selling": true,                  // derived from `level` when omitted
  "tierPricesCents": { "nimbus": 2000 },   // CENTS. 2000 = $20, not 20000
  "hosts": [ /* HostAnswer[] */ ]
}
```

Answers are validated as a set (`validateAnswers`) before anything is written; problems
are listed and nothing is generated.

⚠️ **`level` vs `selling`.** They answer different questions. `level` is what you signed
up as and is **published in the signed manifest**; `selling` is whether *this* scaffold
lists anything. A supporter who later adds a tier changes `selling` without re-declaring
who they are. Changing `level` needs a re-sign and a re-paste.

⚠️ **Selling nothing is an EMPTY price list, never a tier priced at 0.** FH enforces a
per-tier minimum (`minPriceCents`, 250 at the lowest) and 422s anything under it, so 0 is
not expressible. This is unrelated to a *free rental*, which is a rental an admin
**assigns** — it needs no Stripe account whatever the tier costs.

### After it runs

`init` prints what it already did and what is still outstanding. The signed
`manifest.json` is the file you paste at `{MT_BASE_URL}/onboard`.

⚠️ **The signed manifest is a snapshot of `config.env`.** Edit `config.env` afterwards and
it is stale — `doctor` compares the two and says so, which is what makes signing
automatically here safe. The fix is `fh-toolkit sign`.

---

## `slug`

```
fh-toolkit slug [--dir <dir>] [--force]
```

The **who you are** block of `init`, on its own: which hub, your slug, your VM name prefix,
your display name — each checked with Flux Hub as you type it, exactly as `init` does.
Interactive (needs `-i`). Two uses:

- **Before `init`, in an empty directory.** Settle the permanent names with the hub before
  any hardware is typed in. Writes a `config.env` with the identity filled in and the
  stock-take (`HOSTS`, `TIER_PRICES_JSON`) blank; `doctor` reads those as not yet filled,
  and `init --force` fills in the rest (its identity questions default to what you chose).
- **After `init`, in a scaffolded directory.** Re-check your names, move between staging
  and production, or fix a display name — without re-answering the whole wizard. Enter
  keeps each current value; the questions that are not this command's business (owner
  wallet, location, contact, Flux app name) are skipped when `config.env` already has
  them. Only the keys that changed are rewritten, the previous file is kept as
  `config.env.bak`, and when a signed `manifest.json` is present it is **re-signed in
  place** (the slug, prefix and name are manifest fields) — then re-paste it at
  `/onboard`. Changing the hub also refreshes `MT_PUBKEY`, which is per-hub.

Same answers as the file already holds → `Nothing to change`, nothing written. That is
the "just check again" use.

⚠️ **The slug is refused if you try to change it.** It is your identity on the hub; a
different slug is a *new* provider, not a rename. Keep it (Enter), or pass `--force` if a
new provider is what you mean.

⚠️ **The prefix is pinned by the hub at first ingest.** `slug` lets you change it in
`config.env` and warns you when a manifest already exists: if that manifest was ingested,
the hub will refuse the new prefix — a pinned prefix cannot be changed.

---

## `init`, one file at a time: `slug` → `proxmox` → `stripe` → `inventory`

`init` asks four blocks of questions and writes every file at the end. Each block is also
its own command, wired to **one file**, usable instead of `init` on a fresh directory
(`keygen` → `slug` → `proxmox` → `stripe` → `inventory` → `sign` builds the same directory
`init` does, minus README/compose/flux-app-spec, which only `init` renders) or after setup
to change one thing without re-answering the wizard. Every one of them decides its mode by
whether its file exists — **fresh** renders it, **existing** patches it in place, keeps the
previous bytes as `*.bak`, and says `Nothing to change` when the answers match.

| Command | Asks | Writes | Re-signs the manifest? |
|---|---|---|---|
| `slug` | hub, slug, VM prefix, name | `config.env` identity | yes (slug/prefix/name are manifest fields) |
| `proxmox` | URL, token id, token secret — probed | `.env.operator` `PROXMOX_URL/TOKEN_ID/TOKEN_SECRET` | never (not a manifest field) |
| `stripe` | tiers + prices (floors from the hub), Stripe keys | `TIER_PRICES_JSON` in `config.env`, `AGENT_LISTING_JSON` in `.env.operator`, `STRIPE_*` in `secrets.env` | never (price is not a manifest field) — prints the `env` + `fh-agent restart` steps |
| `inventory` | hosts, storage, slots | `data/inventory.json`, `HOSTS` in `config.env`, `PROXMOX_STORAGE_IMAGES/ISO` + listing counts in `.env.operator` | yes (`HOSTS` is `hardware[]`) |

### `proxmox`

```
fh-toolkit proxmox [--dir <dir>] [--host <node>] [--url <u> --token-id <id> --token-secret <s>] [--no-probe] [--yes]
```

The agent's Proxmox token — the three `PROXMOX_*` lines of `.env.operator`, which is the
AGENT's file and the only one it reads. The token is **verified here**, with the same probe
and retry loop as `init` (`skip` goes on unverified). Interactive: the current values are
the defaults and the secret is never echoed (Enter keeps it). Scripted: any flag not given
is taken from the file; a failed probe writes nothing unless `--yes`; `--no-probe` skips it.

Fresh (no `.env.operator`): renders the whole file from `config.env`'s identity, with
`MANIFEST_KEY`/`MANIFEST_PUBKEY` from the key when it is here and the storage lines blank
until `inventory` fills them. Existing: the three lines, in place — then
`fh-agent restart` (the agent reads its env only at start).

`--host pve2` sets a **standalone host's own** three lines (`PROXMOX_URL_PVE2`,
`PROXMOX_TOKEN_ID_PVE2`, `PROXMOX_TOKEN_SECRET_PVE2`) and leaves the plain ones alone. It takes the
node name Proxmox shows, and refuses a login that reaches a host called something else. `doctor
--check-proxmox`, `inventory` and `diagnose` check every login they find.
See [adding-a-proxmox-host.md](adding-a-proxmox-host.md).

### `stripe`

```
fh-toolkit stripe [--dir <dir>] [--price <tier>=<usd>]... [--stripe-key <k>] [--stripe-webhook <k>] [--flux-address <t1…>] [--dry-run] [--yes]
```

What you **sell** — the same questions `init` asks a seller, the same three files
`level --set operator` writes, minus the level itself. Use it to price a tier, change a
price, or paste the webhook secret once Stripe has minted it (`--stripe-webhook whsec_…`
alone touches one line of `secrets.env` and nothing else). Prices are in dollars and
refused below the hub's floor before anything is written; the listing's `availableSlots`
follows `data/inventory.json` for a newly priced tier and keeps a hold-back you set by hand.
No `secrets.env` yet → the `init` skeleton is written first (`MANIFEST_KEY` from the key,
a generated `SESSION_SECRET`) and the Stripe block added to it.

`TIER_PRICES_JSON` is NOT a manifest field (the manifest carries identity and hardware, never
price), so the closing steps are `env` → re-import into the Flux app, then `fh-agent restart`
when the listing changed — no re-sign. On a
Supporter it writes the prices and says so: nothing is for sale until `level --set operator`.

**Pay by Flux.** `--flux-address t1…` (or the prompt after the prices) sets
`PROVIDER_FLUX_PAYOUT_ADDRESS` in `config.env`: your own Flux **chain** address (`t1…`/`t3…`
from the wallet's Flux chain — not your ZelID/SSP login address, which the tool refuses by
name). Customers then pay FLUX straight to it; the hub quotes the tier's USD price in FLUX,
watches the chain for the payment and mints the rental — Flux Hub never holds the coins and
takes no cut. With it set, Stripe is optional (`env` writes `FLUX_PAYMENTS=true` and the
Coalition boots without keys; card payments stay off until you add them). Unlike a price it
IS a manifest field, so the closing steps say `fh-toolkit sign` → `env` + re-import (or paste at `/onboard`).
`--flux-address ""` turns it off. `doctor` errors on a login address
(`FLUX_PAYOUT_IS_ZELID`), a bad checksum (`FLUX_PAYOUT_ADDRESS_INVALID`), and on paid tiers
with no Stripe line and no address (`PAID_TIERS_NO_PAYMENT_RAIL`).

**Foundation rewards.** `init` asks every level for `PROVIDER_REWARD_ADDRESS`: the Flux
**chain** address (`t1…`/`t3…`) the Flux Foundation pays your share of node rewards to, for
the Foundation nodes you host. It is separate from the payout address above — setting it
does not turn on FLUX rentals, so a card-only Operator or a Supporter can still be paid.
Blank = the hub uses `PROVIDER_FLUX_PAYOUT_ADDRESS`; with both blank you cannot be paid. It
is a manifest field: to add or change it later, edit `config.env`, then `fh-toolkit sign` →
`env` + re-import (or paste at `/onboard`).

### `inventory`

```
fh-toolkit inventory [--dir <dir>] [--hosts <hosts.json>] [--dry-run]
```

The stock-take: hosts, storage, slots — with VM names composed from `PROVIDER_VM_PREFIX`
and every host name and VM name checked with the hub, exactly as `init` does. Needs
`config.env` with the slug and prefix (`slug` first); the tier list comes from
`TIER_PRICES_JSON` (`stripe` first — every tier the hub knows is offered when nothing is
priced yet). When `.env.operator` holds a working token the cluster is surveyed so node
names and storage are picked, not typed.

**Over an existing file every prompt defaults to the current answer, in order** — an
unchanged stock-take is Enter all the way through, and adding a host is one typed line at
the first prompt. It **rewrites** `data/inventory.json` from the answers; a host or slot
that is no longer in it is named on the way out, because the agent is upsert-only and the
hub keeps the record until you retire it in the console. `--hosts <file>` takes the
`hosts` array of an `init --answers` file for scripted use.

**A hold-back is asked about.** When `AGENT_LISTING_JSON` offers a tier fewer slots than
it declares, the run asks `Keep holding N back? [y/N]`. Enter lists every declared slot;
`y` keeps the hold-back, clamped to what is declared. `--hosts` cannot ask and keeps it.

**Flux nodes you already run.** With a survey, each host first lists its VMs sized like a
Flux node (not already a slot, not built by the hub; a squeezed VM counts, e.g. a 7424 MB cumulus) and asks which ones you want to keep.
Each one you pick is placed on a slot: give it the WAN IP and API port it already answers on,
and the toolkit asks the node's FluxOS on that WAN address (`/daemon/getfluxnodestatus`) to
pre-fill the tier and collateral. The slot is written with `existingVm` in
`data/inventory.json`. A slot already in the file can take one too when no VM carries its name
(nothing was ever built there); a slot the hub already runs a node on is never asked. The hub never sells, grants or idle-fills that slot, and the agent
refuses to build on it while that VM exists. Click **Adopt** on `/operator/fleet` to rename
the VM to the slot name and take it on as your own node. Nothing is torn down or
re-provisioned. A later `inventory` run drops the mark once the VM carries the slot name
(adopted) or is gone. The token needs `VM.Audit` and `VM.Config.Options`, which are both in the
documented role.

`HOSTS` is `hardware[]` in the signed manifest, so when it changes the manifest is re-signed
in place (key present) and you re-paste it at `/onboard`. The agent re-reads
`data/inventory.json` on its next cycle; only a changed `.env.operator` (storage lines,
listing counts) needs `fh-agent restart`.

---

## `console-auth`

```
fh-toolkit console-auth [--dir <dir>] [--ssh-key <key|file.pub>] [--console-password] [--console-hash <hash>] [--clear]
```

Your login on the nodes the agent provisions: an SSH key, a console password, or both. Two
lines of `.env.operator`, the agent's file:

| Line | Unset | Set by |
|---|---|---|
| `OPERATOR_SSH_PUBKEY` | no key on the node | `--ssh-key` |
| `CONSOLE_PASSWORD_HASH` | `!` — password login **locked** | `--console-password` or `--console-hash` |

With no flags it shows what is set now and asks: paste the `.pub` line (Enter keeps it,
`none` removes it), then `set` / `lock` / Enter for the password. The password is typed
twice, never echoed, and never stored — only its SHA-512 crypt hash (`$6$…`), which the node's
login accepts. A terminal that cannot hide input is refused rather than asked.

Scripted:

```
fh-toolkit console-auth --ssh-key "$(cat ~/.ssh/id_ed25519.pub)"     # key only
fh-toolkit console-auth --console-password                           # prompts, hidden
fh-toolkit console-auth --console-hash "$(mkpasswd -m yescrypt)"     # a hash made elsewhere
fh-toolkit console-auth --clear                                      # back to no key, locked
```

`--ssh-key` takes the key itself or a `.pub` file in the operator directory — the toolkit
runs in a container and does not see `~/.ssh`, hence `"$(cat …)"`. The key is checked the way
the node's installer checks it (a bad one would fail the whole provision); a private key is
refused by name. `--ssh-key ""` removes it.

⚠️ **Only nodes provisioned after `fh-agent restart` get it.** The agent stamps both values
into a node's ArcaneOS config when it builds the VM; nodes already running keep the login
they were built with, until they are reprovisioned.

⚠️ **Both values are written single-quoted** (`CONSOLE_PASSWORD_HASH='$6$…'`). Compose
expands `$` in an `env_file` value, so an unquoted hash reaches the agent cut to `$6`. Edit
by hand only if you keep the quotes.

---

## `level`

```
fh-toolkit level [--dir <dir>]
fh-toolkit level --set <supporter|operator> [--price <tier>=<usd>]… [--stripe-key <k>]
                 [--stripe-webhook <k>] [--dry-run] [--yes]
```

Flux Hub has two levels of participation, declared in your **signed manifest**:

- **supporter** — your own nodes, plus Foundation nodes on your idle capacity. Sells
  nothing, needs no Stripe account. This is the recommended way to start.
- **operator** — the above, plus hardware rented out through the marketplace. You are
  merchant of record on your own Stripe account.

With no flags it reports where you stand and changes nothing:

```console
$ fh-toolkit level
PROVIDER_LEVEL  supporter   (config.env)
signed manifest supporter   (manifest.json — in sync)
tiers for sale  none
Stripe          not configured — a Supporter needs no Stripe account

To sell hardware:  fh-toolkit level --set operator
```

`signed manifest` is the level Flux Hub will actually see, checked with the same rule
`doctor` uses — so a config you edited without re-signing says `MANIFEST_STALE` here too.

### The upgrade

`--set operator` asks which tiers you will offer and at what price (in **dollars**,
against the live floors), then for your Stripe pair. They are `init`'s own selling
questions — the same code, so they cannot drift apart. Answer non-interactively with
`--price cumulus=25 --price nimbus=40 --stripe-key rk_… --stripe-webhook whsec_… --yes`,
and read the diff first with `--dry-run`.

**Your names are checked with the hub before anything is written.** The diff is followed
by the hub's verdict on your slug, VM name prefix, display name, hosts and VM names (the
same check `init` and `doctor` make). A supporter who onboarded before the prefix existed
reaches the operator level through this command, and the re-ingest it ends with is where
the hub pins the prefix — so this is the last moment a wrong one is cheap. A name the hub
refuses stops the upgrade with nothing written; fix it (`slug` for the slug/prefix,
`data/inventory.json` for a VM name) or pass `--yes` to write anyway. `--dry-run` shows
the verdict and stops; an unreachable hub is a note, not a refusal.

An empty Stripe answer is fine. The **webhook secret does not exist yet** — it is minted
when you create the endpoint against your Coalition URL, which is a real wait, and
`doctor` keeps naming it until you fill it in.

⚠️ **It edits `config.env`, `secrets.env` and one line of `.env.operator`. Nothing
else.** Not `manifest.json`, not `SESSION_SECRET`, not the `/onboard`-issued key, not
`data/inventory.json`. That is the whole reason it exists: `init --force` is the other way
to change these fields, and it rewrites all of the above. Previous versions are kept as
`*.bak`, mode 0600.

The `.env.operator` line is `AGENT_LISTING_JSON` — the half of "for sale" your **agent**
asserts to Flux Hub, and the only thing that puts a card on `/providers`. It is derived the
way `init` derives it: every priced tier, offering every slot you declared (a tier you had
already listed keeps its hold-back). The agent reads it **only at start**, so the command
tells you to `fh-agent restart` — a `docker restart` does not reload it. Before 2026-09-10 this line was left at `[]`, and an upgrade could finish with a signed
operator manifest, a priced config, a green `doctor` and nothing for sale; `doctor` now
reports that state as `TIER_PRICED_BUT_NOT_LISTED`.

A below-floor price is refused **before anything is written**, so a typo costs you nothing
rather than leaving a half-applied upgrade behind.

### What you still have to do

`PROVIDER_LEVEL` is in the signed manifest, so the change does not reach Flux Hub until
you re-sign and publish the new manifest. The command prints the steps; they are also here:

1. `fh-toolkit sign`
2. `fh-toolkit env`, re-import `env.json` into the Flux app, redeploy — your Coalition now
   publishes the new manifest (`MANIFEST_JSON`), and Flux Hub's manifest watch ingests it
   within 15 minutes. *Faster:* also paste `manifest.json` at `<MT_BASE_URL>/onboard` and
   sign with your owner wallet; that applies at once.
3. register a Stripe webhook endpoint at `<your coalition>/webhook`, then
   `fh-toolkit doctor --check-stripe` (which catches a key from the wrong account)
4. once the Stripe keys are in: `fh-toolkit env`, re-import `env.json`, redeploy again
5. `fh-agent restart` in your operator directory, so the agent starts asserting the
   new listing

The command performs no network writes and signs nothing, so it reports what it *wrote* —
never what the hub now believes.

`README.txt` moves with the level: its "You are a Flux Hub …" line and the seller-only
price note are edited in place, and the rest of the file (including any notes you added)
is left alone. A README the command does not recognise is left unchanged, and it says so.

### The downgrade

`--set supporter` clears `TIER_PRICES_JSON` and needs the same re-sign and re-paste.

It **leaves your Stripe keys in place**. They are inert while nothing is for sale, and
Stripe only ever shows a webhook secret once — deleting it to tidy up would cost you a
new endpoint to come back.

⚠️ **It cannot see your live rentals, and says so rather than implying it checked.** A
customer renting from you right now keeps their node; what changes is that you cannot
sell anything new. Check your fleet on Flux Hub before you rely on that.

### Two ways the level and your prices can disagree

`doctor` reports both, and neither was visible anywhere before:

| Rule | State | Why it matters |
|---|---|---|
| `LEVEL_OPERATOR_NO_TIERS` | `operator`, empty `TIER_PRICES_JSON` | The half-finished upgrade. Your manifest says you sell hardware; your Coalition lists nothing. From your side everything looks healthy. |
| `LEVEL_SUPPORTER_WITH_PRICES` | `supporter`, prices set | The reverse, and the one that costs money. The prices are right there; the level in the *signed* manifest is what stops anything being listed. |

---

## `diagnose`

```
fh-toolkit diagnose [--dir <dir>] [--vm <name>] [--note "what you see"] [--dry-run]
```

Gathers what support would otherwise ask you to paste into one file, then offers to get you
an answer. Run it at your shell prompt in your operator directory. It writes
`fh-diagnose-<slug>-<time>.json`, readable only by you, prints what went in, and asks:

```
Send this to Flux Hub? The hub keeps it 30 days, plus up to 30 in backups, and passes it to an AI service for an answer. [y/N]
```

On **y** you get the likely cause, the steps to fix it, and a support ID like `DG-0042`. If you
still need help, quote the ID and support can read the same file and answer. The AI service
is Anthropic's Claude. Flux Hub adds its own records for your provider: versions, slots,
failed jobs and open issues.

The answer is saved beside the file as `fh-diagnose-<slug>-<time>.answer.txt`, readable only by you. Flux Hub also keeps it for 30 days in your operator console, under Issues > Diagnose.

Flux Hub deletes the file and the answer after 30 days. Copies can stay in its database backups for up to 30 more days.

On anything else, nothing leaves your box.

Use `--note` to say what is wrong in your own words, such as `--note "node 3 stopped earning yesterday"`. The AI starts from it. A note goes in the file with the rest, up to 1000 characters, and secrets are removed from it. A new note gets a new answer.

If nothing has changed since an answer in the last 24 hours, you get that same answer again, and it uses up no limit. That compares your note, config, inventory, Proxmox, doctor findings, the kinds of lines in your logs, and your slots, jobs and issues on Flux Hub.

Flux Hub support is told about each new answer. Once 3 of your answers are waiting for review, a new send has to wait until support reviews one. There is also a limit of 10 sends a day.

| In the file | Notes |
|---|---|
| Your note | what you passed with `--note`, if anything |
| `doctor` findings | every check except `--check-stripe`; all are read-only |
| Config | values for an approved list of settings; every other key says only `set` or `empty`; `secrets.env` is names only |
| Inventory | hosts, storages, networks and slots |
| Proxmox | nodes, memory, processor (model, sockets, cores, threads), storages with their content types, VMs |
| Agent logs | about a week with timestamps; the newest 20 of any repeated line, the rest counted |
| Versions | toolkit, wrapper and the running agent |

`--vm <name>` adds that VM's Proxmox row and slot at the top. `--dry-run` writes the file and
never asks to send it. A run with no terminal behaves the same way.

The answer is advice from an AI that read your logs. It runs nothing on your box. Read a
suggested command before you run it.

**Secrets.** Every value in your files that is not on the approved list is removed from the
logs and check output by exact match. Patterns then catch keys, tokens, password hashes,
logins in URLs, and email addresses. Each removal reads `[redacted:<kind>]`, and the file
counts them. If a credential is still found anywhere, for example a key typed into
`PROVIDER_NAME`, the command stops, names the field, and writes nothing.

Logs say `NOT INCLUDED` when the command runs inside an interactive `fh-toolkit` session, or
with a wrapper older than v11, because only the wrapper can reach Docker.

## `doctor`

```
fh-toolkit doctor [--dir <dir>] [--check-stripe] [--check-proxmox] [--check-hub]
```

The onboarding "which value must match where" table, executed. Exits **non-zero** on any
error finding, so it works as a gate in a script.

**File-level and offline by default.** It reads `config.env`, `secrets.env`,
`.env.operator`, `manifest.json` and `inventory.json` (looking in both `data/` and the
current directory) and reports where they disagree. No credential leaves the disk unless
you pass a `--check-*` flag. The last line of the report is the command you have to run
next.

Tier price minimums come from Flux Hub live when `MT_BASE_URL` is reachable, falling back
to this tool's bundled copy — the minimum is FH's to set.

`doctor` also asks the hub named in `MT_BASE_URL` about your names — slug, VM name
prefix, display name, hosts and VM names — as the provider you already are, so your own
registered names never come back as taken. Same fail-soft rule: an unreachable hub is
counted as an unproven check, never an error.

### File-level findings

| Rule | What it caught |
|---|---|
| `NOT_YET_FILLED` | a placeholder that was never replaced |
| `VM_PREFIX_NOT_SET` | no `PROVIDER_VM_PREFIX` — the hub will not activate you without one → `slug` |
| `VM_PREFIX_INVALID` | a prefix the hub refuses (rule: 2–8 lowercase, letter first, ends in `-`) |
| `VMNAME_OUTSIDE_PREFIX` | an inventory slot whose name does not start with your prefix → the hub refuses it |
| `SLUG_TAKEN_BY_OTHER` | your slug is registered under a different signing key — ingest will say `pubkey does not match` |
| `VM_PREFIX_TAKEN` / `VM_PREFIX_RESERVED` | another provider's namespace / the Foundation's `fh-` |
| `NAME_CONFUSABLE` | your display name looks like an existing provider's (an admin reviews it) |
| `HOSTNAME_TAKEN` / `VMNAME_TAKEN` | a host or VM name the hub already has under another provider |
| `MANIFEST_STALE` | `config.env` changed after `manifest.json` was signed → re-run `sign` |
| `MANIFEST_SIG_INVALID` / `MANIFEST_UNPARSEABLE` | the manifest does not verify, or is not readable |
| `PRICE_BELOW_FLOOR` | a listed price under FH's per-tier minimum → 422 on listing |
| `PRICE_ZEROS` | a value that looks like dollars where cents were meant |
| `PRICE_NOT_INTEGER_CENTS` / `PRICE_MALFORMED` / `PRICE_UNKNOWN_TIER` | `TIER_PRICES_JSON` shape |
| `PRICE_DISAGREES_ACROSS_FILES` | Coalition price ≠ listing price → 502 at checkout |
| `LISTING_ABOVE_HARDWARE` / `LISTING_HOLDS_BACK` | warn: `availableSlots` above what inventory.json declares (stale), or below it (a throttle — or a forgotten update showing fewer free slots than you have) |
| `HOSTS_UNATTESTED` | an inventory host not named in the signed `HOSTS` list → FH rejects it |
| `LANIP_NO_CIDR` | a bare `lanIp` (silently becomes `/32`) |
| `INVENTORY_MALFORMED` / `LISTING_MALFORMED` / `LISTING_NOT_AN_ARRAY` | shape errors |
| `COURIER_SILENT_OFF` | the courier will disable itself with no warning (see below) |
| `SECRET_IN_NONSECRET_CONFIG` | a secret sitting in a non-secret config file |
| `ENV_DUPLICATED_ACROSS_FILES` | the same key in two files, able to drift |
| `CFG_INLINE_COMMENT` | a trailing `# note` — it becomes part of the value |
| `ENVFILE_QUOTED_VALUE` / `ENVFILE_NO_EXPANSION` | quoting and `$VAR` traps in env-file syntax |

### `--check-proxmox`

Storage is judged only on the nodes in your inventory, using a slot's `storagePool`, then the host's own storages, then `.env.operator`, as the agent does. A default that every slot overrides isn't judged. Doctor prints the nodes it left out. If it can't read your inventory, or none of its hosts are in the cluster, it judges every node.

Reads `PROXMOX_URL` / `PROXMOX_TOKEN_ID` / `PROXMOX_TOKEN_SECRET` from `.env.operator`
and proves the token actually works. Read-only; nothing is created. Skipped with a
message if any of the three is absent.

**Missing role privileges — the one thing it offers to change.** When the token's role
lacks a privilege the agent uses, doctor names it and, at a terminal, asks:

```
The FluxHubAgent role at https://192.168.1.11:8006 is missing: Sys.AccessNetwork.
Add it now? Needs the Proxmox root password once, never saved (y/N) [N]:
```

On a yes it logs in as `root@pam` (or the admin you type) and **adds** the missing
privileges to `FluxHubAgent` (`append`), leaving the rest of the role alone. On a no, or with
no terminal, it prints the line to run yourself:
`pveum role modify FluxHubAgent -privs "…" -append 1`. On a cluster the role is shared, so
one fix covers every node; a standalone host needs its own. `diagnose` runs the same checks
and never offers the fix.

`Sys.AccessNetwork` is reported as a **warning**, not an error: without it nothing fails
until the next FluxLive release, when Proxmox cannot download the new ISO (`HTTP 403:
Permission check failed`) and the host keeps the one it has.

The check that pays for the flag: it resolves `PROXMOX_STORAGE_IMAGES` through its LVM
volume group to the real device and **fails if it is rotational**:

```
DOC_DEFAULT_STORAGE_IS_HDD  Images storage "local-lvm" is ROTATIONAL on pve30
```

⚠️ A pool on spinning media provisions fine and then **fails every benchmark with nothing
in any log to say why**. `init` runs this at the moment the token is typed; the flag is
for re-runs and for a directory filled in by hand.

It also checks that each storage can hold what it is named for — `PROXMOX_STORAGE_ISO` →
`iso`, `PROXMOX_STORAGE_IMAGES` → `images`, `PROXMOX_STORAGE_IMPORT` (default `local`) →
`import`:

```
STORAGE_CANNOT_HOLD_CONTENT  PROXMOX_STORAGE_IMPORT on pve30: "local" is dir and cannot hold import content …
```

A miss on any of the three fails the provision inside arcane-mage with
`Storage type missing on hypervisor`, which does not say which storage.

### `--check-stripe`

The only check that puts a secret in memory and the only one that talks to a third party.
Changes nothing in Stripe: read-only GETs, plus one probe per key permission (a write, or a GET for a Read one) aimed at an ID
that cannot exist (404 = the key has it, 403 = it does not). Needs `STRIPE_SECRET_KEY` (from `secrets.env` or `.env.operator`) and
`COALITION_URL`.

| Finding | Meaning |
|---|---|
| `STRIPE_KEY_IS_MT_PLATFORM_ACCOUNT` | that is Flux Hub's account, not yours |
| `STRIPE_WEBHOOK_FOREIGN_COALITION` | the endpoint points at **someone else's** Coalition — sales fan out to them |
| `STRIPE_WEBHOOK_NOT_REGISTERED` | no endpoint for your Coalition — checkout never completes |
| `STRIPE_KEY_MODE_MISMATCH` | test key against a live endpoint, or the reverse |
| `STRIPE_KEY_PERMISSION_MISSING` | the key lacks a permission the Coalition uses ([list](stripe-setup.md#2-create-a-restricted-api-key)); an error, or a warning for Customers / Payment Methods (only duplicate saved cards depend on them) |
| `STRIPE_KEY_PERMISSION_UNVERIFIED` | a permission probe got an unexpected answer — not verified |
| `STRIPE_KEY_INVALID` / `STRIPE_UNREACHABLE` / `STRIPE_ACCOUNT_UNREADABLE` / `STRIPE_ENDPOINTS_UNREADABLE` | could not complete the check |

⚠️ A well-formed config wired to the **wrong Stripe account** is invisible to any amount
of file comparison, and fails only after a customer has paid.

### `--check-hub`

The only probe that proves a **key** rather than a configuration. Needs `MT_BASE_URL` and
`PROVIDER_SLUG`; uses `MANIFEST_KEY`, `COALITION_URL`, `manifest-pubkey.txt` and
`manifest.json`.

| Check | Proves |
|---|---|
| `MANIFEST_KEY → Flux Hub` | FH accepts a signature from the key your agent authenticates with — the same envelope the agent sends, so this is that credential exercised end to end |
| `Coalition inbound auth` | **always skipped.** Since Phase E your Coalition accepts only a Flux Hub signature on `/checkout` and `/manage`, and you do not hold Flux Hub's key. It is not a check that regressed; it stopped being yours to run |
| `deployed manifest` | what the Coalition actually serves is signed by **your** key, and is not older than your local `manifest.json` |
| `deployed Coalition build` | which build is live |

⚠️ This exists because **every passive signal you have is key-blind.** FH's stats pull is
unauthenticated, so a Coalition holding a dead credential looks exactly like a healthy one
until a customer's checkout fails.

---

## `host-check`

For a host whose RAM is about what its nodes need (two Cumulus on 16 GB, one Nimbus on
32 GB). The Proxmox API cannot show zram, which disk swap is on, or ksmtuned's setting, so
`host-check` prints a **read-only** bash script, filled in with that host's planned VMs
from the inventory, to run on the host itself:

```sh
fh-toolkit host-check pve1 | ssh root@pve1 bash
```

With one host in the inventory the name can be left off. The script prints one line per
step — `OK`, `TODO` (with the commands), `WARN` or `SKIP` — in the order of
[operator-onboarding.md Step 0.6](operator-onboarding.md#06-small-ram-hosts-16-gb--32-gb-desktops):

0. ZFS only: the ARC capped at 1 GB (ZFS otherwise caches in up to half the RAM)
1. zram, 2 GB, priority above any disk swap
2. KSM held on (`KSM_THRES_COEF=50`) — two or more VMs only
3. at least 4 GB of swap on a disk the VMs do not use, named with its kind — `nvme0n1 (NVMe)`
   (`WARN` when it is on the VM disk; `TODO` on a ZFS volume; required for one VM). `TODO`
   when the VM pool's swap sits at a lower priority than the HDD's. Swap only on an HDD is a
   `WARN`: zram takes nearly all the swapping (pve31: the HDD swap carried ~no traffic in six
   burns); add 4 GB of SSD swap at `pri=10` if benchmarks fail on `ddwrite` while the host swaps
4. smaller VMs (`vmMemoryMb`) — last, because it spends the RAM check's margin; or, when even
   the smallest sizes leave under ~200 MB, too many VMs for the RAM

Before the steps it compares the VMs on the host with the inventory: `WARN` for a VM that
runs a different size from the one the inventory rebuilds it at (or has a size change
pending), and `NOTE` for running VMs the inventory does not know, such as a gateway — listed,
and counted in the RAM arithmetic. A host whose VMs leave Proxmox 2 GB or more gets `OK RAM fits` and no steps. It
changes nothing; re-run it after each step.

**Room for one more node** — `--room` asks whether the host could take another slot, and how
big; `--room <tier>` plans one of that tier:

```sh
fh-toolkit host-check pve1 --room | ssh root@pve1 bash
fh-toolkit host-check pve1 --room nimbus | ssh root@pve1 bash
```

`--room nimbus` gives RAM, disk and CPU for that one node; for whatever is short it lists the
fix with its size — a non-node VM (a gateway) above 2 GB shrunk to 2 GB, a larger SSD — and
says whether that closes the gap. Then it prints the steps for the host with the node added,
and ends with everything it takes, in order — e.g. `1. shrink OPNsense-186 to 2048 MB`,
`2. do the steps: 1. zram, 2. KSM, 4. VM sizes` — or why it cannot fit.

It tries stratus, nimbus and cumulus, largest first, against three things: spare RAM (`ok` at
the full size, `tight` at the smallest size with the steps above, or `short`), free space in
the VM storage (slots in the inventory with no VM yet are taken off first; each storage the
slots use is tried), and CPU threads. Each tier gets a `YES` or `NO` line with the reasons, then the largest that fits.

`tight` counts what KSM saves the node VMs already there — what it saves now, or about 900 MB
per VM after the first, whichever is more — but not the new VM's own share, because its first
boot comes before KSM merges it; so a tight answer also says to build it alone. When KSM was
set up under an hour ago and is still saving less than that, it says to run `--room` again in
5 minutes. The summary line shows how settled KSM is: its full scans, how long ksmtuned has
run, and when its config last changed (on its own line under the summary).

**CPU.** Both modes count node VMs at their full vCPUs (a tier's core count is a hard
requirement) and other VMs — a gateway, say — at their busiest 30 minutes of the last month,
from Proxmox's own history. Over the host's threads is a `WARN` that says by how much, e.g.
`CPU: 65.7 of 64 threads (1.7 over, 2.6%)`. In `--room` it is the same warning on the row, never
a `NO` — except one VM wanting more threads than the host has, which Proxmox refuses. Threads
are threads, hyperthreads or not; EPS is not checked — FluxOS benchmarks that, and adding VMs
one at a time shows where a host really stops.

## `burn`

Burn-in for an **empty** host, before its nodes are built: does the host actually hold up
with its planned nodes running flat out? `host-check` does the arithmetic; `burn` loads the
host. It prints a bash script, filled in with the host's planned node VMs from the
inventory, to run on the host itself:

```sh
fh-toolkit burn pve1 | ssh root@pve1 bash
```

The script fetches the fh-burner release this toolkit pins, a small Debian VM image plus
the host controller (`burner/` in this repo), from GitHub and checks both against their
`.sha256`. It then clones one burn VM per planned node, the same memory, cores and
storage, and ramps them: one at a time up to 8 VMs; above 8, up to 4 per step until the
last 4, which go one at a time (16 VMs: 4, 8, 12, 13, 14, 15, 16). At each step the new VMs
fill their memory together, as idle-fill or a host reboot starts them, while every VM
writes 8 GB to disk: on a real host, swap I/O and the nodes' own writes collide,
and that is where `ddwrite` dips come from. Then all of them run a CPU test and a disk
write at the same moment. The host is sampled every second while memory fills.

The verdict is about the **host**; of the scores, only disk is checked, against the tier's floor, as a condition:

| | When |
|---|---|
| `FAIL` | out of memory (kernel OOM kill), hung task or I/O error; a burn VM stops or its guest agent goes silent; the host stalls (a 1-second sample more than 6 s late); under 200 MB free with under 512 MB of swap free; memory pressure over 40% (thrashing) |
| `WARN` | under 1 GB free, any swap-out, or memory pressure over 5% |
| `OK` | none of those |
| `ERROR` | a burn VM could not be created or started. Nothing is known about the host; there is no 90% re-run, and it exits 3 |

The last block turns that into one word, then one line per thing burn measured. Memory
decides `FAIL`; a disk under the floor is a condition:

| Bottom line | When |
|---|---|
| `PASS` | memory `OK`, disk at or over the floor |
| `PASS WITH CONDITIONS` | memory `WARN`, or a disk line under the tier's `ddwrite` floor (cumulus 180, nimbus 180, stratus 400 MB/s, marked `— under the <tier> floor`); each marginal reading is named. Build, and watch each node's first Flux benchmarks closely; with a low disk, burn again first |
| `FAIL` | the full fill `FAIL`ed, with each reason; the 90% line says how far past the edge |
| `NO VERDICT` | `ERROR`: the burn could not run |

```
════ fh-burner verdict for pve31: PASS WITH CONDITIONS ════
  memory, full fill, 1 VMs: WARN — lowest free 59 MB (under 1 GB), 1031 MB swapped out, memory pressure 12.08% (over 5%)
  cpu: 335 EPS per VM with 1 running
  disk: 249 MB/s per VM with 1 running
  disk while memory filled: 143 MB/s per VM with 1 running — under the cumulus floor 180
  do: burn again — one low disk reading can be a passing slowdown (pve31: 143 once, then 251-258 five times)
      if it repeats: host swap is slowing the node disk (Step 0.6 step 3: 4 GB of swap on an SSD at pri=10)
      Flux's own benchmark is the real test: build, and watch each node's first benchmarks closely
```

EPS and MB/s are each step's lowest VM (per tier), shown for the first and the last step
with the drop between them. EPS is not compared with Flux's floor: sysbench has read under
Flux's own EPS on one host and matched it on another. Disk is: if the slowest VM at **any**
step writes under the tier's floor, the line is marked, a low middle step is named
(`(lowest 150 with 2 running)`), and the bottom line is at most `PASS WITH CONDITIONS`. One low
reading can be a passing slowdown — pve31 above wrote 143 once, then 251–258 in five more burns,
whichever disk its swap was on — so `do:` says burn again, and where to look if it repeats:

- only `disk while memory filled` is low: host swap may be slowing the node disk; Step 0.6
  step 3 (4 GB of swap on an SSD at `pri=10`).
- `disk` is low too, with memory free: the node disk itself is slow. Check its SATA link
  (`cat /sys/class/ata_link/*/sata_spd` should show 6.0 Gbps for it): pve30's SATA II ports
  wrote 21 MB/s here with both VMs at once, and Flux failed both its nodes' `ddwrite` (105–127)
  when it benchmarked them together.

`dd` here is not Flux's `ddwrite`: Flux's own benchmark is the real test, and Flux can
benchmark every node behind a WAN at the same moment. `burn-host.sh --summarize
/var/tmp/fh-burn/<run>` reprints a run's bottom line.

By default each burn VM uses **all** its memory, which is where a node's page cache ends
up. When that FAILs, the same ramp runs again at 90%, so the report says how far past the
edge the host is: e.g. on a 32 GB desktop with one Nimbus at 31744 MB, `full fill:
FAIL — memory pressure full 48% (thrashing); host stalled 12 s`, then `90%: WARN`.
Burn VMs write random data, so KSM merges nothing; real nodes get some memory back from
KSM, so a host sits a little further from the edge than burn shows. EPS is for comparing
steps, not Flux's benchmark number.

It refuses a host where any of its node VMs already exists: burn VMs next to live nodes
would fail their benchmarks. Other running VMs, a gateway say, stay on and are listed.
Burn VMs have no network; they are template 9900 and VMs 9901 and up, tagged `fh-burn`,
and are destroyed at the end, on Ctrl-C, or if the ssh session drops. The template and the
fh-burner download (`/var/lib/vz/fh-burn`) go with them, since a host that passes gets its
nodes next; a re-run fetches ~375 MB again. Results stay on the host in `/var/tmp/fh-burn/`. It takes about 3 minutes per ramp
step, double that if it re-runs at 90%. Up to 8 VMs the ramp adds one VM per step; above 8 it
adds up to 4 per step until the last 4 (16 VMs: 4, 8, 12, 13, 14, 15, 16 = 7 steps). For a long
one, run it inside `tmux` on the host.

```sh
fh-toolkit burn pve1 --plan nimbus:1            # what to burn, instead of the inventory's slots
fh-toolkit burn pve1 --plan cumulus:3 --fill 90 # 90% of memory; no re-run
fh-toolkit burn pve1 --keep                     # leave the burn VMs running, keep template + download
fh-toolkit burn pve1 --no-retry                 # stop at the first verdict
```

## `sign`

```
fh-toolkit sign [--dir <dir>] [--key <pem>]
                 [--from-config <config.env> | --in <body.json>]
                 [--out <manifest.json>] [--stdout]
```

Renders the manifest body from `config.env`, fills in `pubkey` and `publishedAt`, signs
it, and writes the full manifest. **In your operator directory this is just
`fh-toolkit sign`** — that is the command you type most often, because it is what
`doctor` tells you to run after any `config.env` edit.

| Option | Default | Meaning |
|---|---|---|
| `--dir <dir>` | `.` | base for every other default |
| `--key <pem>` | `<dir>/manifest-key.pem` | signing key |
| `--from-config <f>` | `<dir>/config.env` | render the body from config (the normal path) |
| `--in <body.json>` | — | sign a hand-built body instead; suppresses the config default |
| `--out <f>` | `<dir>/manifest.json` | where to write |
| `--stdout` | off | write to stdout instead of a file |

With `--in`, `pubkey` and `publishedAt` are overwritten from the key and the clock, the
body is schema-checked, and the result is self-verified before it is emitted.

**What needs a re-sign and what does not.** The manifest carries your identity and your
attested hardware list — `HOSTS`, `OWNER_ADDRESS`, `PROVIDER_LEVEL`. Change any of those
and you must re-sign **and re-paste**. `TIER_PRICES_JSON`, `MT_BASE_URL` and `MT_PUBKEY`
are *not* in the signed manifest: change them, re-run `env`, re-import — no re-sign.

---

## `env`

```
fh-toolkit env [--dir <dir>] [--from-config <config.env>] [--secrets <secrets.env>]
                [--manifest <manifest.json>] [--out <env.json>] [--stdout]
```

Assembles the Flux **"Import Environment Variables"** blob: a JSON array of `"KEY=value"`
strings. In a finished scaffold it needs no arguments. Output is mode **0600** and
**contains secrets — never commit it.**

It verifies the manifest signature *before* shipping it, so a placeholder or tampered
manifest is refused rather than deployed. `--manifest` accepts a bare manifest **or** an
owner-signed wrapper; a wrapper's owner signature is verified too, and the whole object
ships verbatim so the owner authorization reaches FH intact. If `config.env`'s
`OWNER_ADDRESS` differs from a wrapper's `ownerAddress`, it warns and ships the signed
manifest's owner.

**What lands in the blob:** `PROVIDER_SLUG`, `MT_BASE_URL` (both required), then
`MT_PUBKEY`, `OWNER_ADDRESS`, `PORT`, `TRIAL_DAYS`, `SESSION_TTL_HOURS`,
`STATS_WINDOW_DAYS` if set; `TIER_PRICES_JSON` (validated as an object of integer cents);
`COALITION_SIGNING_KEY` (required); Stripe keys per the rule below;
`SESSION_SECRET`; and `MANIFEST_JSON`, the signed manifest minified to one line and served
verbatim at `/.well-known/mt-provider.json`. Empty values are dropped.

**Stripe is required only if you list a paid tier.** With one or more tiers priced,
missing `STRIPE_SECRET_KEY`/`STRIPE_WEBHOOK_SECRET` is fatal. With `TIER_PRICES_JSON={}`
it builds without them and says so — but if you set them anyway they are passed through
rather than dropped, since dropping a key you deliberately set is its own silent failure.

⚠️ Deploy the Flux app as an **enterprise** app. A standard Flux app's environment is
**world-readable**, and this blob holds your signing keys (and, for an Operator, your Stripe key).

---

## `verify`

```
fh-toolkit verify --in <manifest.json>
```

Re-verifies a signed manifest. Accepts either shape you can hold — a bare manifest, or an
owner-signed wrapper, whose owner signature is checked as well (verifying a wrapper's top
level could only ever fail, which used to tell operators their valid manifest was broken).

```
OK — manifest signature valid (bare manifest, no owner authorization)
OK — manifest + owner signature valid (owner 1L1wz2w…)
FAILED — manifest signature invalid                     # exit 1
FAILED — owner wallet signature does not verify against ownerAddress
```

---

## There is no `authorize`

It used to wrap a signed manifest and your wallet signature into a
`SignedProviderManifest`. **The `/onboard` web flow does that now** — you sign in the
browser and Flux Hub builds the wrapper itself — so the command was removed.

Nothing you already hold stops working. `verify` and `env` both still accept either
shape, a bare manifest or an owner-signed wrapper, and check the owner signature when
one is present. What you submit at `/onboard` is the **bare** `manifest.json`.

---

# `fh-agent`

```
fh-agent [doctor|version]
```

No flags: everything is configured through `.env.operator`. With no argument it runs the
outbound-only main loop — it pulls jobs and pushes results and listing to Flux Hub;
nothing connects in. It holds the local Proxmox credentials, which never leave your host.

⚠️ **One agent controls one Proxmox system.** To run more than one host from a single
agent, enable Proxmox clustering; the agent detects cluster mode automatically.

## `fh-agent doctor`

The **credentialed** half of onboarding validation. `fh-toolkit doctor` proves the files
agree with each other but is deliberately secret-free and cannot ask the hypervisor
anything; these checks need the Proxmox token, which lives here and nowhere else.
Read-only — no VM is created — and exits non-zero on any failure, so it gates a bring-up
before the first provision rather than after a wasted benchmark cycle.

```sh
fh-agent doctor
```

(The `docker run` underneath is under [`fh-agent`](#fh-agent--compose-written-for-you)
above, with the `npm run doctor` trap.)

It checks that Proxmox is reachable and the token accepted; that the CA trust store is
present; per declared host, that `storageImages` exists **and is not rotational** and that
`storageIso` exists and holds the ArcaneOS ISO; and that the `MANIFEST_KEY` the process
**actually loaded** matches the `MANIFEST_PUBKEY` pin — which is what catches the "the
restart didn't reload it" class rather than just re-reading a file.

```
FAIL  pve30: storageImages "local-lvm" is not rotational
      local-lvm → VG pve → /dev/sda (rotational) — VMs will land on a spinning disk
```

`could not resolve …` means the storage is not LVM-backed and you must confirm the media
yourself — an honest "cannot tell" rather than a guess. With no declared inventory, only
the hypervisor-wide checks run and it says so.

## Dry run

Validates connectivity and auth to Flux Hub **without touching Proxmox**:

```sh
fh-agent dry-run
# provider=… mt=… auth=signature ownerAuth=enforced courier=on dryRun=true poll=10000ms
```

Read that banner — it is the agent reporting every decision it made about its own
configuration. **Reading the startup banner**, below, decodes each field.

⚠️ **The courier switches itself off silently** unless `MANIFEST_KEY` **and**
`COALITION_URL` **and** `OWNER_ADDRESS` are all set. There is no warning — you simply never
receive authorization requests, and deletes and reprovisions sit forever.
(`fh-toolkit doctor` catches this as `COURIER_SILENT_OFF`.)

## Operating the agent

`init` writes `compose.yaml`, and the `fh-agent` shell function drives it, in your operator
directory. There is no `fh-toolkit start` — and deliberately so: `fh-toolkit` runs as a
container with only your working directory mounted, and giving it control of the host's
Docker would mean handing `/var/run/docker.sock` to the one tool that holds your signing
key. `fh-agent` is a shell function on the host, so it can.

| Want to | Run | which is |
|---|---|---|
| start it (pulls the newest build first) | `fh-agent start` | `docker compose pull` + `docker compose up -d` |
| is it running? | `fh-agent status` | `docker compose ps` + running version + drift note |
| watch it | `fh-agent logs` (Ctrl-C stops watching, not the agent) | `docker compose logs -f` |
| recent logs only | `fh-agent logs --tail 50` | `docker compose logs --tail 50` |
| stop it | `fh-agent stop` | `docker compose down` |
| **apply a settings change** | `fh-agent restart` | `docker compose up -d --force-recreate` |
| take a newer build | `fh-agent update` | `docker compose pull` + the line above |
| run a one-off check | `fh-agent doctor` | `docker run … npm run doctor` |

⚠️ **`fh-agent restart` is `up -d --force-recreate`, not `compose restart` — on purpose.**
`docker compose restart` re-reads nothing; neither does `docker restart`. The agent comes
back on the old values and fails in exactly the same way, which reads as "my fix didn't
work". If you drive compose by hand, always `--force-recreate` after touching
`.env.operator`.

### Reading the startup banner

The agent's first log line is a summary of every decision it made about its own
configuration. Read it before anything else:

```
[agent] provider=acme mt=https://fluxhub.moltentech.us auth=signature ownerAuth=enforced \
        courier=on dryRun=false poll=10000ms listing=60000ms
```

| Field | Good | What the other value means |
|---|---|---|
| `auth=` | `signature` | anything else is a bug — since Phase E there is no other path, and a missing `MANIFEST_KEY` fails at boot rather than falling back |
| `ownerAuth=` | `enforced` | `off` — `OWNER_ADDRESS` is unset; privileged actions are not owner-checked |
| `courier=` | `on` | `off` — **you will never receive authorization requests**, and deletes/reprovisions sit forever |
| `dryRun=` | `false` | `true` — it is pretending. Forced on when `PROXMOX_URL` or `PROXMOX_TOKEN_SECRET` did not load |

### When something is wrong

1. `fh-toolkit doctor` — do the files still agree? Changes nothing; its last line is
   usually the command to run next.
2. `fh-toolkit doctor --check-proxmox --check-hub` — do the credentials still work?
3. `fh-agent logs --tail 50` — and read the banner above.

| Symptom | Cause |
|---|---|
| a corrected key still 401s | the container was `restart`ed, not `--force-recreate`d |
| deletes and reprovisions never complete | `courier=off` — needs `MANIFEST_KEY` **and** `COALITION_URL` **and** `OWNER_ADDRESS` |
| nodes provision fine, then fail every benchmark | VM storage is on a spinning disk — `fh-agent doctor` |
| `self-signed certificate in certificate chain` | the image is missing its CA store; not your network, not Proxmox |
| inventory edits have no effect | `data/` was mounted as a file, not a directory |
| your listing vanished from Flux Hub | agent or Coalition unreachable; FH hides it and restores it on its own |
| checkout 502s | Coalition price ≠ listing price (`fh-toolkit doctor`) |
| checkout 401s | `MT_PUBKEY` empty in the Coalition's environment |

---

## `.env.operator` reference

| Variable | Default | Notes |
|---|---|---|
| `MANIFEST_KEY` | — | base64 of the PEM; asymmetric auth, **preferred** |
| `MANIFEST_PUBKEY` | — | the **public** pin `doctor` compares against. Not a secret. Leave it out and that check can only report `skip`, so a wrong key is not caught until FH rejects a signature |
| `AGENT_KEY` | — | **removed in Phase E (2026-09-07).** Authenticates nothing; delete it from your env. The agent names it once at startup if it is still set |
| `OWNER_ADDRESS` | — | enables owner-auth enforcement + the courier |
| `COALITION_URL` | — | trailing slash stripped; required for the courier |
| `PROXMOX_URL` | — | an address the **container** can reach: your Proxmox LAN IP, not `127.0.0.1` (which is the container's own loopback). Or run with `--network host` if the agent is on the Proxmox host |
| `PROXMOX_TOKEN_ID` | — | e.g. `fh-agent@pve!agent` — a **credential, not a label**; renaming it breaks every Proxmox call |
| `PROXMOX_TOKEN_SECRET` | — | |
| `PROXMOX_NETWORK` | `vmbr0` | the default for a host whose inventory row and slot declare no `network` (agent ≥ 0.11.24; older agents used it for every host) |
| `PROXMOX_STORAGE_IMAGES` | `local-lvm` | same rule — a default under the slot's `storagePool` and the host's `storageImages`. ⚠️ the default is frequently the spinning disk — see `--check-proxmox` |
| `PROXMOX_STORAGE_ISO` | `local` | default under the host's `storageIso`; must be readable by every host |
| `PROXMOX_STORAGE_IMPORT` | `local` | must have **Import** content enabled — `doctor --check-proxmox` checks it |
| `ARCANE_ISO` | `FluxLive.iso` | ⚠️ the default matches **no real file** — published builds are dated, e.g. `FluxLive-1775071308.iso`. Set the exact filename in `PROXMOX_STORAGE_ISO`, or declare inventory and let ISO auto-refresh fill it in. `doctor --check-proxmox` FAILs while it is wrong |
| `OPERATOR_SSH_PUBKEY` | `""` | your SSH key on newly provisioned nodes — set with `console-auth` |
| `CONSOLE_PASSWORD_HASH` | `!` | console password hash on newly provisioned nodes; `!` = locked. Single-quoted — set with `console-auth` |
| `AGENT_INVENTORY_PATH` | — | normally `/data/inventory.json`; `AGENT_INVENTORY_JSON` is the inline alternative. **The toolkit follows this too**: `doctor`, `inventory` and `level` resolve the container path through your compose file's bind mounts (`./config:/config` + `/config/x.json` → `config/x.json`), so a non-default layout is linted and rewritten where the agent actually reads |
| `AGENT_LISTING_JSON` | — | what to offer for sale, re-asserted each heartbeat. How much hardware you **have** comes from inventory, not from here |
| `AGENT_DRY_RUN` | `0` | `1` = talk to FH, touch nothing |
| `AGENT_POLL_INTERVAL_MS` | `10000` | job poll |
| `AGENT_LISTING_INTERVAL_MS` | `60000` | listing re-assert |
| `AGENT_HEALTH_INTERVAL_MS` | `60000` | health push |
| `AGENT_REFRESH_ISO_INTERVAL_MS` | `21600000` | 6h ISO refresh |
| `FOUNDATION_VM_PREFIX` | built-in | lowercased on load |

⚠️ **Mount the directory, not the file** — `-v "$PWD/data:/data:ro"`. A single-file bind
mount pins the container to an inode that an atomic editor save detaches, after which your
edits silently stop reaching the agent.

⚠️ **"self-signed certificate in certificate chain"** means the image is missing its CA
store. It is not a middlebox on your network and not a Proxmox certificate problem.

---

## Which command, when

| Situation | Run |
|---|---|
| First time, from nothing | `keygen` → `init` → paste `manifest.json` at `/onboard` |
| Is my slug / VM prefix free? | `slug` (before `init`, or any time after) |
| Move between staging and production | `slug` → change the hub → `env` → re-import |
| `/onboard` gave me a key | put it in `secrets.env`, then `doctor` |
| Everything is filled in — is it right? | `doctor`, then `doctor --check-proxmox --check-stripe` |
| I edited `config.env` | `sign`, then `env`, then re-import to Flux |
| I changed a price | `stripe --price <tier>=<usd>` → `env` → re-import → `fh-agent restart`. **No re-sign** (prices are not in the manifest) |
| Stripe minted my webhook secret | `stripe --stripe-webhook whsec_…` |
| I added a Proxmox host or slot | `inventory` (Enter through the rest) → `env` → re-import (hub reads it within 15 min; or paste at `/onboard`) |
| I rotated the Proxmox token | `proxmox`, then `fh-agent restart` |
| I want to log in to my nodes | `console-auth`, then `fh-agent restart` (new nodes only) |
| Build the directory without the wizard | `keygen` → `slug` → `proxmox` → `stripe` → `inventory` → `sign` |
| Ready to deploy the Coalition | `env` → import `env.json` into the Flux app (**enterprise**) |
| Ready to start the agent | `fh-agent doctor`, then `fh-agent start` |
| Checkout is failing and nothing looks wrong | `doctor --check-hub --check-stripe` |
| I changed `.env.operator` | `fh-agent restart` |
| Someone handed me a manifest | `verify --in <file>` |
| I want to start selling hardware | `level --set operator` → `sign` → `env` → re-import |
| I want to stop selling | `level --set supporter` → `sign` → `env` → re-import |
| Several of the above, back to back | `fh-toolkit` with no arguments — one session |
