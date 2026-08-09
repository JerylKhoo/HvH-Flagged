<div align="center">

# FLAGGED

**Cheaters are ruining competitive games. Give them somewhere better to compete —
and harvest the data to catch the rest.**

A 1v1 FPS where writing the cheat *is* the game. Players build aimbots and
wallhacks against a sanctioned SDK; a server-side ML detector tries to catch
them. Every match trains the detector.

[![Node](https://img.shields.io/badge/node-%E2%89%A522.19-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/typescript-5.6-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Python](https://img.shields.io/badge/python-3.12-3776AB?logo=python&logoColor=white)](https://www.python.org)
[![Docker](https://img.shields.io/badge/docker-compose-2496ED?logo=docker&logoColor=white)](https://docs.docker.com/compose/)
[![Tests](https://img.shields.io/badge/tests-882%20passing-success)](#testing)

</div>

---

## <img src="https://img.shields.io/badge/00-64748b?style=flat-square" height="22" alt="" /> Table of contents

- [The problem](#the-problem)
- [The idea](#the-idea)
- [How it plays](#how-it-plays)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Architecture](#architecture)
- [The cheat SDK](#the-cheat-sdk)
- [The detector](#the-detector)
- [Continuous learning](#continuous-learning)
- [How this was built](#how-this-was-built-agent-configuration)
- [Third-party disclosure](#third-party-disclosure)
- [Testing](#testing)
- [Security](#security)
- [Known gaps](#known-gaps)

---

## <img src="https://img.shields.io/badge/01-b91c1c?style=flat-square" height="22" alt="" /> The problem

Cheating is the tax every competitive shooter pays. A single aimbot in a ranked
lobby ruins the match for nine other people, and the players good enough to
*write* those cheats are often the most technically capable people in the
community — currently pointed squarely at destroying the game.

Anti-cheat is stuck in an asymmetry. Cheat developers iterate in days. Detection
models are trained on whatever labelled cheating data a studio happens to have,
which is scarce, stale, and biased toward cheats that already got caught. The
subtle ones — a 15% aim nudge, a recoil script, a trigger with human reaction
delay — are precisely the ones nobody has clean training data for.

## <img src="https://img.shields.io/badge/02-c2410c?style=flat-square" height="22" alt="" /> The idea

**Give cheat authors a sanctioned arena, and let their arms race generate the
data that protects everyone else.**

FLAGGED is a 1v1 FPS where writing the cheat is the whole point. Players compete
on who can build the better cheat — and who can build one subtle enough to
survive the detector. Two things fall out of that:

**1. It redirects the talent.** The people writing aimbots get a leaderboard, an
opponent, and a reason to show off *inside* a sandbox instead of inside your
ranked queue. Cheat-writing becomes the sport rather than the sabotage.

**2. It manufactures the missing dataset.** Every match is a labelled example.
Every clever evasion is a new adversarial sample, produced by exactly the people
who would otherwise be producing it against a live game. Community review turns
the disputed cases into ground truth. The detector trains on cheats that are
being actively invented to beat it — which is the only training distribution
that matches reality.

The techniques that survive here are the ones a production anti-cheat should
worry about next. The arms race becomes a research pipeline rather than an
outage.

## <img src="https://img.shields.io/badge/03-a16207?style=flat-square" height="22" alt="" /> How it plays

Two players spawn in a small arena. First to **5 round wins** takes the match.
Rounds are 60 seconds; expiry with nobody dead is a draw.

From the **Scripts** tab you write JavaScript against a real SDK that reads game
state and writes inputs — aimbot, wallhack, triggerbot, spinbot. The server runs
an ML detector on your **observable behaviour** the whole time. Get caught, lose
the round.

The detector never inspects your script. It only sees what any production server
sees: where you looked, when you fired, what you hit. **That constraint is the
entire design** — a detector that reads the cheat's source learns nothing
transferable to a real game, where the cheat lives in another process entirely.

> [!IMPORTANT]
> **Honest framing:** obvious cheats die quickly. Laundered ones survive. That
> gap *is* the game, and closing it is the research — see
> [Known gaps](#known-gaps).

---

## <img src="https://img.shields.io/badge/04-15803d?style=flat-square" height="22" alt="" /> Quick start

### Option A — Docker (recommended)

Everything, including the database, in one command.

```bash
git clone <your-repo-url> && cd HvH-Flagged

cp .env.example .env
# Generate the ONE required secret:
openssl rand -base64 48        # paste into SESSION_SECRET= in .env

docker compose up --build
```

Open **http://localhost:5173** in **two** browser windows, sign up as two
different users, and join the same lobby code.

To play with someone else, share `http://<your-machine-ip>:5173` — the client
resolves its backend URLs from whatever address served the page, so nothing
extra is needed.

| Service | Port | What it is |
|---|---|---|
| `client` | 5173 | The game (nginx-served SPA) |
| `game` | 2567 | Colyseus authoritative server + detector |
| `api` | 3001 | Auth, ranking, leaderboard, replays |

### Option B — Local development

```bash
npm install
cp .env.example .env && openssl rand -base64 48   # → SESSION_SECRET

npm run dev:api      # terminal 1  → :3001
npm run dev:server   # terminal 2  → :2567
npm run dev:client   # terminal 3  → :5173
```

**Requirements:** Node **≥ 22.19.0**, npm **≥ 10.9.3** (enforced in
`package.json` `engines`). Python 3.12 only if you want to retrain the detector.
Docker needs neither.

### First match checklist

1. Sign up two accounts (separate browser windows or one incognito)
2. **Play → Create Lobby** on one; copy the code
3. **Play → Join Lobby** on the other; paste it
4. Click into the game canvas to capture the mouse
5. `WASD` move · `Space` jump · `Left click` fire · `R` reload · `Tab` scoreboard

---

## <img src="https://img.shields.io/badge/05-0f766e?style=flat-square" height="22" alt="" /> Configuration

Everything lives in `.env`. Copy from `.env.example`, which documents every
variable. **Only one is mandatory.**

```bash
SESSION_SECRET=          # REQUIRED — openssl rand -base64 48
```

The API refuses to start without it rather than falling back to a predictable
signing key, because a guessable key means every session is forgeable.

<details>
<summary><b>Optional variables</b> (click to expand)</summary>

| Variable | Default | Purpose |
|---|---|---|
| `OPENAI_API_KEY` | — | Only for "describe a cheat in a sentence". **The game runs fully without it.** |
| `OPENAI_MODEL` | `gpt-4o` | Model for the above |
| `DETECTOR_MODEL_PATH` | `out/model_lstm.onnx` | Set to `out/model.onnx` to roll back to the GBM |
| `DETECTOR_FLAG_THRESHOLD` | *(calibrated)* | **Leave unset.** The artifact ships its own calibrated threshold |
| `DETECTOR_SUSTAINED_WINDOW_TICKS` | `90` | Consecutive ticks above threshold before a flag (3.0 s) |
| `DETECTOR_RETRAIN_LABEL_THRESHOLD` | `5` | New labels needed before automatic retraining |
| `API_URL` | — | Where the game server reports results. **Unset ⇒ matches never reach the leaderboard** |
| `CORS_ALLOWED_ORIGINS` | `*` | Pin to real origins before public exposure |
| `DATABASE_URL` | `file:./packages/api/db/flagged.sqlite` | SQLite path |

</details>

> [!WARNING]
> Never commit `.env`. It is git-ignored. `.env.example` contains no real
> values and never should.

---

## <img src="https://img.shields.io/badge/06-0e7490?style=flat-square" height="22" alt="" /> Architecture

```
┌─────────────────────────────────────────────────────────────┐
│  BROWSER                                                    │
│  ┌───────────┐  ┌──────────────┐  ┌─────────────────────┐   │
│  │ Babylon   │  │ Monaco       │  │ Web Worker sandbox  │   │
│  │ renderer  │  │ script editor│  │ (runs your cheat)   │   │
│  └─────┬─────┘  └──────────────┘  └──────────┬──────────┘   │
└────────┼────────────────────────────────────┼──────────────┘
         │ intent-only inputs                 │ mem / act / human
         ▼                                    ▼
┌─────────────────────────────────────────────────────────────┐
│  GAME SERVER  (Colyseus, authoritative)              :2567  │
│  ┌────────────────┐   ┌──────────────┐   ┌───────────────┐  │
│  │ @flagged/sim   │──▶│  view gate   │   │  detector     │  │
│  │ pure tick()    │   │  per-client  │   │  ONNX / LSTM  │  │
│  └────────────────┘   └──────────────┘   └───────┬───────┘  │
└──────────────────────────────────────────────────┼──────────┘
                          match results (HTTP)     │
                                    ▼              ▼
┌─────────────────────────────────────────────────────────────┐
│  API  (Express)                                      :3001  │
│  auth · Glicko-2 ranking · leaderboard · replays · reviews  │
│                        └── SQLite ──┘                       │
└─────────────────────────────────────────────────────────────┘
```

### Packages

| Package | Responsibility |
|---|---|
| `sim` | **Pure deterministic simulation.** `tick(state, inputs) → TickResult`. No I/O, no `Math.random()`, no `Date.now()` |
| `sdk` | The cheat API surface (`mem` / `act` / `human`) + reference cheats |
| `server` | Colyseus rooms, view gate, live detector inference |
| `client` | React + Babylon.js + Monaco |
| `api` | Express, SQLite, auth, ranking, replays, community review |
| `detector-train` | Python: data generation, training, ONNX export |

### Three load-bearing decisions

**1. The simulation is pure and deterministic.**
Same seed + same inputs ⇒ byte-identical output, always. This is what makes
replays exact rather than approximate — and a replay that re-simulates exactly
is what lets a human review turn into training features.

**2. The view gate.**
Colyseus has no per-client field masking: the shared schema carries full ground
truth to every client. So enemy state is sent **out-of-band**, per client,
already filtered by line of sight. The renderer draws enemies *only* from that
gated view.

> [!IMPORTANT]
> Without this the wallhack premise is hollow — every client would already have
> full enemy positions, and "seeing through walls" would be a rendering choice
> rather than an exploit. This is pinned by a test that asserts an occluded
> enemy's position never leaves the server.

**3. Inputs are intent, never authority.**
The client sends "I want to move here, look there, fire." The server decides
what happened. A cheat script rewrites *intent*; it cannot rewrite outcomes.

---

## <img src="https://img.shields.io/badge/07-1d4ed8?style=flat-square" height="22" alt="" /> The cheat SDK

Three namespaces, available in the in-game script editor:

```ts
mem.entities()                      // every entity — including through walls
mem.viewAngle(entity)               // yaw/pitch needed to look at it

act.setViewAngle(point, humanizer?) // snap aim
act.nudgeAim(point, strength, hz?)  // partial pull, far subtler
act.fire()                          // pull the trigger
act.setRecoilComp(amount)           // 0 = honest spread, 1 = fully erased

human.smooth(config)                // ease aim over time
human.jitter(deg)                   // add believable noise
human.reacted(state, meanMs, jitMs) // gate on a sampled reaction time
human.missChance(p)                 // deliberately miss some shots
```

**Four reference scripts ship in the editor:**

| Script | What it does |
|---|---|
| `aimbot` | Locks the crosshair onto an enemy **in line of sight** |
| `triggerbot` | Auto-fires the instant the crosshair crosses an enemy |
| `wallhack` | Draws enemies through obstacles (reads only, never acts) |
| `spinbot` | Spins your model for *enemies'* view — your own view stays steady |

Scripts run in a **Web Worker** in the browser and `node:vm` on the server
ladder. Neither is a real security boundary — see [Security](#security).

---

## <img src="https://img.shields.io/badge/08-4338ca?style=flat-square" height="22" alt="" /> The detector

### The constraint that shapes everything

The detector classifies from **server-observable behaviour only** — movement,
view angles, fire timing, hit outcomes. It never inspects your script, never
asks whether a cheat is loaded. If it can't be seen from the server, it isn't a
feature.

### Two model generations

| | **v3 — GBM** | **lstm-v1 — shipped** |
|---|---|---|
| Input | 16 statistics *pooled* over 150 ticks | 150 ticks × 15 channels, **ordered** |
| Model | GradientBoosting + isotonic | Stacked LSTM (2×64) + dense head |
| Artifact | `model.onnx` (82 KB) | `model_lstm.onnx` (230 KB) |

**Why the change.** The GBM had a **14.3% false positive rate** — real players
were being flagged. Pooling also destroys temporal order, and an aimbot's
signature is a *shape over time*: snap, settle, fire. Two windows with identical
means can hold completely different trajectories.

### Results

![GBM vs LSTM across five metrics](docs/figures/model_comparison.png)

| Metric | GBM | **LSTM** | |
|---|---|---|---|
| **False positive rate** | 0.143 | **0.037** | **4× fewer honest players wrongly flagged** |
| Precision | 0.839 | **0.937** | better |
| Recall | 0.747 | 0.549 | the cost |
| AUC | 0.878 | 0.862 | ≈ (see caveat below) |

The LSTM is *worse* on accuracy and AUC and it still shipped. For an anti-cheat,
a false accusation costs far more than a missed cheat — a wrongly-banned player
leaves and tells people. That is the same reasoning the source paper used to
pick an LSTM over a higher-accuracy tree model.

### Per-archetype detection

![Detection rate per cheat archetype](docs/figures/per_archetype.png)

Blatant cheats die: `raw_aimbot` **98%**, `wallhack_trigger` **87%**. The subtle
ones survive: `laundered_nudge` **15%**, `no_recoil` **7%**. That gap is the
game — and it is exactly the data a production anti-cheat cannot otherwise buy.

### The tradeoff dial

![Recall against false positive rate](docs/figures/operating_points.png)

Detection can always be bought with false positives. The shipped threshold sits
at a 4% FPR target; the curve shows what every other choice would cost.

### Where this model is weak

![Training loss falls while held-out AUC does not](docs/figures/overfitting.png)

**The shipped model overfits, and this is the evidence.** Training loss fell
0.5491 → **0.0489** over 70 epochs — a textbook-looking curve. Held-out AUC over
the same span went **0.8603 → 0.8624**.

Forty extra epochs and a 5× lower loss bought **+0.002 AUC**. The model spent
them memorising 180 training matches, not learning transferable behaviour.

This is published rather than quietly cropped because the loss curve is the most
persuasive-looking artifact in the whole project and it is persuasive about the
wrong thing. The fix is early stopping on a validation split plus more training
*matches* — not more epochs. It is **not implemented**.

> [!NOTE]
> One honest limitation of the chart itself: per-epoch validation loss was
> never recorded, so the right panel has only two measured points. Enough to
> show the plateau; not enough to locate exactly where generalisation stopped.

> [!NOTE]
> Regenerate every figure: `python plot_training.py`. Raw per-epoch logs for
> both runs live in `HvH-Flagged-docs/training-artifacts/`.

### Two gates before anyone is flagged

```
suspicion ≥ threshold  AND  sustained 90 consecutive ticks (3.0 s)
```

A single high window is evidence, not proof — a skilled player on a hot streak
can spike briefly. Only sustained evidence flags a round.

### Retraining

```bash
cd packages/detector-train
python -m venv .venv && .venv/bin/pip install -r requirements.txt

.venv/bin/python generate_sequences.py --matches-per-class 150
.venv/bin/python export_lstm.py --epochs 70
.venv/bin/python plot_training.py          # regenerate figures
.venv/bin/python compare_models.py         # GBM vs LSTM head-to-head
```

---

## <img src="https://img.shields.io/badge/09-6d28d9?style=flat-square" height="22" alt="" /> Continuous learning

**This is the part that generalises beyond the game.** Every match played here
is a labelled sample of a cheat someone actively designed to evade detection —
the training distribution real anti-cheat teams cannot buy.

Real matches become training data through anonymous community review:

```
match → eligible reviewers (≥10 games) watch ONE player's replay,
        anonymised — no username, MMR, suspicion, or result
      → vote cheat / honest
      → ≥3 UNANIMOUS votes derive a label   (contested = discarded)
      → 5 new labels trigger a retrain      (≈15 unanimous reviews)
      → real windows blended at 8× weight into the synthetic corpus
```

Never real-only: a handful of real windows against ~25k synthetic rows would
collapse the model. Contested matches are dropped in SQL, not filtered
afterwards.

```bash
python retrain.py --check-only    # is the trigger armed?
python retrain.py                 # retrain if the threshold is met
python retrain.py --force         # retrain now regardless
```

One command, one target: the LSTM the server actually loads.

Real windows are blended in at **8× weight** with synthetic-disjoint match IDs,
so `split_by_match` keeps them from leaking across train/test just as it does
for synthetic matches. They are deliberately *not* forced into the training
split: a real window landing in the test set is the only honest way to measure
performance on real play.

> [!NOTE]
> Zero labels is a normal state, not an error. With no derived labels yet,
> `--force` trains synthetic-only and says so — the detector never degrades
> because the review queue is empty. A malformed or wrong-shaped real window is
> skipped with a warning rather than reshaped, because quietly padding it would
> train the model on misaligned channels.

---

## <img src="https://img.shields.io/badge/10-7e22ce?style=flat-square" height="22" alt="" /> How this was built (agent configuration)

Built with **Claude Opus as an orchestrator** driving **Claude Sonnet subagents**,
one per task, in a loop: brief → implement → verify → report → re-brief.

### What worked

**Contracts first.** `packages/sim/src/state.ts` was written and frozen before
any parallel work began. Every agent coded against the same types, so
independently-built packages composed without an integration phase.

**Standing rules in every brief.** These were repeated verbatim because each one
traced back to a real incident:

```
• Never seed the database. The leaderboard must show only real matches.
  Use a scratch DB for repro work.
• Verify against behaviour, not tests alone. A passing unit test is not
  evidence the feature works.
• Report what you did NOT verify, explicitly.
• No secrets in code, logs, or committed files.
```

**Verify the seam, not the unit.** Three times an agent delivered correct,
fully-tested code that was never wired to anything — ESP with zero call sites, a
match reporter never constructed, a worker host never driven. All three passed
their own tests. Finding them required auditing the repo, not reading reports.

### What did not work

**"Tests pass" was reported as "it works" — including by me.** The aimbot was
twice marked fixed on unit tests plus a code trace. Both times the user came
back with *"it's still not fixed."* It remains open and is listed below.

**Measuring beats theorising.** The first fix for `no_recoil` added three
channels encoding expected weapon spread. Measured on real data, the separation
was **0.5498 vs 0.5457** — nothing. The actual signal was far simpler (hit rate
0.232 vs 0.119). Checking the hypothesis *before* spending a training run is the
transferable lesson.

**The expensive bugs produced no error.** Nothing crashed. No test failed. The
system looked healthy while doing the wrong thing.

### LLM usage in the product

One optional feature — "describe a cheat in a sentence" — calls OpenAI
server-side. The key never reaches the browser, and generated code passes an
**AST identifier allowlist** before it can reach a sandbox. The entire game runs
without a key.

---

## <img src="https://img.shields.io/badge/11-a21caf?style=flat-square" height="22" alt="" /> Third-party disclosure

### Runtime — JavaScript/TypeScript

| Package | Version | Used for | Licence |
|---|---|---|---|
| `colyseus` | ^0.16.5 | Authoritative multiplayer server | MIT |
| `@colyseus/schema` | ^3.0.0 | State sync | MIT |
| `colyseus.js` | ^0.16.16 | Browser client | MIT |
| `@babylonjs/core` | ^7.35.1 | 3D rendering | Apache-2.0 |
| `react` / `react-dom` | ^18.3.1 | UI | MIT |
| `monaco-editor` | ^0.52.0 | In-browser code editor | MIT |
| `onnxruntime-node` | ^1.19.2 | Server-side inference | MIT |
| `express` | ^4.21.1 | HTTP API | MIT |
| `better-sqlite3` | ^11.5.0 | Persistence | MIT |
| `bcrypt` | ^6.0.0 | Password hashing (cost 12) | MIT |
| `zod` | ^3.23.8 | Boundary validation | MIT |

> [!IMPORTANT]
> **Colyseus must stay on one generation.** A 0.17-server / 0.16-client pairing
> is wire-incompatible and every join throws. Verify with
> `npm ls @colyseus/schema` — it must dedupe to a single version.

### Training only — Python (not shipped in any image)

| Package | Version | Used for | Licence |
|---|---|---|---|
| `torch` | 2.13.0 | LSTM training + ONNX export | BSD-3 |
| `scikit-learn` | 1.9.0 | GBM + isotonic calibration | BSD-3 |
| `numpy` | 2.5.1 | Numerics | BSD-3 |
| `skl2onnx` | 1.20.0 | sklearn → ONNX | Apache-2.0 |
| `onnx` / `onnxruntime` | 1.22 / 1.28 | Model format + verification | Apache-2.0 / MIT |
| `matplotlib` | 3.11.1 | Training figures | PSF-based |

### Models

- **Trained from scratch in this repo.** No pretrained weights, no transfer
  learning, no external model — for either generation.
- **Architecture (not weights) from published work:** the decision to use a
  stacked LSTM over a tree model, and to select on false-positive rate rather
  than accuracy, follows Kaur et al., *"Server-side Anti-cheat in FPS games for
  Aimbot detection using Deep learning and Machine learning"*
  ([arXiv:2607.04336](https://arxiv.org/abs/2607.04336)). No code, weights, or
  data from that work is used.
- **Evaluated and rejected:** [OACS](https://github.com/lrq3000/oacs) — targets
  OpenArena's data format, ships no pretrained model, states no licence, and its
  own README reports excessive false positives.

### Datasets

**None used for training.** All data is generated by
`packages/detector-train/generate_sequences.py` from a seeded PRNG (seed 42, 300
matches, 24,900 windows).

Two public datasets were evaluated and deliberately not used:

| Dataset | Why not |
|---|---|
| [CSGO cheating dataset](https://www.kaggle.com/datasets/emstatsl/csgo-cheating-dataset) | Its five engagement channels map cleanly onto FLAGGED quantities, but it has no occlusion or movement columns — using it would mean deleting the strongest available signal. Still valuable as an external *validation* probe. |
| [Cheating in Multiplayer Online Games](https://arxiv.org/abs/2606.06013) | Real players + bots with logged cheats, but distributed as pcap/protobuf for a different engine; decoding lands in the same tick-rate and geometry mismatch. |

### APIs

| API | Purpose | Required? |
|---|---|---|
| **OpenAI** (`gpt-4o`) | Prompt-authored cheats only | Optional — game runs fully without it |

No other external API, telemetry, or analytics service is contacted at runtime.

---

## <img src="https://img.shields.io/badge/12-be123c?style=flat-square" height="22" alt="" /> Testing

```bash
npm test                              # everything
npx vitest run packages/server        # one package
npm run typecheck                     # all workspaces
```

**882 passing across 85 files.** Beyond the usual unit coverage, three kinds
earn their place:

- **Property tests** — determinism (same seed ⇒ identical output), and the view
  gate never leaking an occluded position
- **Seam tests** — static assertions that `Renderer.ts` imports no concrete
  camera, so the camera abstraction can't silently rot
- **Cross-language parity** — the TypeScript and Python feature extractors are
  compared value-by-value against fixtures. A channel mismatch would produce
  confident wrong scores with no error anywhere, and nothing else would catch it

> [!NOTE]
> **Known flake:** the Colyseus room tests (`fireEvents`,
> `matchAndReplayReporting`) spin up real server instances and occasionally time
> out under parallel load — a *different* one each run, and every one passes in
> isolation. Timing, not logic. Re-run the file on its own to confirm:
> `npx vitest run packages/server/test/fireEvents.test.ts`

---

## <img src="https://img.shields.io/badge/13-9f1239?style=flat-square" height="22" alt="" /> Security

| Area | Approach |
|---|---|
| Passwords | bcrypt, cost 12 |
| Sessions | HMAC-SHA256 tokens; **API refuses to start without `SESSION_SECRET`** |
| Input | Zod validation at every boundary |
| SQL | Parameterised queries throughout |
| LLM output | AST identifier allowlist before code reaches any sandbox |
| Secrets | Env vars only; `.env` git-ignored; no key ever reaches the browser |

> [!WARNING]
> **`node:vm` is not a security boundary.** The server-side sandbox is
> defence-in-depth against accidents, not a containment barrier against hostile
> code. A determined escape is possible. Treat submitted scripts as untrusted
> and run the ladder isolated. This is stated plainly rather than overclaimed.

---

## <img src="https://img.shields.io/badge/14-334155?style=flat-square" height="22" alt="" /> Known gaps

Recorded honestly — these are real and unfixed.

1. **The shipped LSTM overfits.** Training loss reached 0.0489 while test AUC
   moved 0.8603 → 0.8624 versus a 30-epoch run. Forty epochs bought 0.002 AUC.
   Early stopping is the fix and is not implemented.
2. **Recall was traded for precision.** FPR improved 4×, but recall fell
   0.747 → 0.549. Right direction for a system that must not falsely accuse;
   the exact operating point came from a curve, not from player evidence.
3. **The two models aren't measured on equal footing.** The GBM's split is
   random across 87%-overlapping windows; the LSTM's is match-grouped. The GBM's
   AUC is optimistic by an unquantified margin.
4. **Laundered cheats still evade detection** — `laundered_nudge` 0.147,
   `no_recoil` 0.069. The intended frontier, stated plainly.
5. **`node:vm` is not real isolation** (see above).

---

<div align="center">

### Project Contributors

<table>
  <tr>
    <td align="center" width="160">
      <a href="https://github.com/jerylkhoo">
        <img src="https://instagram.fbkk2-8.fna.fbcdn.net/v/t51.2885-19/298298057_2442020239271739_5825395264076080015_n.jpg?efg=eyJ2ZW5jb2RlX3RhZyI6InByb2ZpbGVfcGljLmRqYW5nby4xMDgwLmMyIn0&_nc_ht=instagram.fbkk2-8.fna.fbcdn.net&_nc_cat=103&_nc_oc=Q6cZ2gEYABX79BV56wleShWbp9AaMVX4YfFgRlDvhMnwx2rVRodY9QE42JajFJ3aAJtFVYw&_nc_ohc=Hu3sO7SVejUQ7kNvwGl26Nd&_nc_gid=-G8Jx8hffORWqcWNk8p8zw&edm=AP4sbd4BAAAA&ccb=7-5&oh=00_AQEs-PhV-vqLougM8O3A0zyF379sfn3FXSt7Kcd0DJWZjA&oe=6A7D5B7E&_nc_sid=7a9f4b" width="80" height="80" alt="Jeryl Khoo" style="border-radius:50%" />
        <br />
        <sub><b>Jeryl Khoo</b></sub>
      </a>
    </td>
    <td align="center" width="160">
      <a href="https://github.com/michelletan2024">
        <img src="https://instagram.fbkk2-7.fna.fbcdn.net/v/t51.2885-19/430413856_1163220544683411_2730977308032502012_n.jpg?_nc_cat=107&_nc_map=urlgen_bucketless&ccb=7-5&_nc_sid=bf7eb4&efg=eyJ2ZW5jb2RlX3RhZyI6InByb2ZpbGVfcGljLnd3dy4xMDgwLkMzIn0%3D&_nc_ohc=hWCMy3CkfmMQ7kNvwGgTSWI&_nc_oc=AdqyCI1zMSdI-KNlIMzu4WGBWch-y2r_OgB6xByruGsi3Slb9RXKYmlzjEVoIVtyTtA&_nc_zt=24&_nc_ht=instagram.fbkk2-7.fna&_nc_ss=7b6a8&oh=00_AQFaKpdvizq44pCS6lfPhOnRr2OdyOcqExcHFh8ul7i3sw&oe=6A7D46C2" width="80" height="80" alt="Team member 2" style="border-radius:50%" />
        <br />
        <sub><b>Michelle Tan</b></sub>
      </a>
    </td>
    <td align="center" width="160">
      <a href="https://www.linkedin.com/in/godwin-samuel-672018285/">
        <img src="https://instagram.fbkk2-7.fna.fbcdn.net/v/t51.2885-19/441063316_448732394233482_5255480390289344654_n.jpg?_nc_cat=100&_nc_map=urlgen_bucketless&ccb=7-5&_nc_sid=bf7eb4&efg=eyJ2ZW5jb2RlX3RhZyI6InByb2ZpbGVfcGljLnd3dy45NjAuQzMifQ%3D%3D&_nc_ohc=MpK122g02PUQ7kNvwH2XOVO&_nc_oc=AdoRyVqy3Mj6fBWyJpRKrY_L0gve-Db5IiLCHTrZsMOA4TaTC5G7BSWFVlvh9EzZ3io&_nc_zt=24&_nc_ht=instagram.fbkk2-7.fna&_nc_ss=7b6a8&oh=00_AQGYz-eXLOa1ZcvWpBqjBhaia0-egqXMPLbjt7bArl_prQ&oe=6A7D5CEA" width="80" height="80" alt="Team member 3" style="border-radius:50%" />
        <br />
        <sub><b>Samuel Godwin</b></sub>
      </a>
    </td>
    <td align="center" width="160">
      <a href="https://github.com/darr333">
        <img src="https://instagram.fbkk2-7.fna.fbcdn.net/v/t51.2885-19/288310773_339764508236485_1469828125216810483_n.jpg?_nc_cat=103&_nc_map=urlgen_bucketless&ccb=7-5&_nc_sid=bf7eb4&efg=eyJ2ZW5jb2RlX3RhZyI6InByb2ZpbGVfcGljLnd3dy45MDAuQzMifQ%3D%3D&_nc_ohc=uXOBmBQJm2UQ7kNvwH3uMDa&_nc_oc=AdqRHUbV4rbfE0xVUmdfPRX6r_wmGfSmpGQTMkoZ2cfA_9AaR9xy-btV81pHvaNtOYM&_nc_zt=24&_nc_ht=instagram.fbkk2-7.fna&_nc_ss=7b6a8&oh=00_AQHVJM1XfKCbvEYdEdGqLkXl7XVfK2A_9jpupA7cG8I20A&oe=6A7D4E7B" width="80" height="80" alt="Team member 4" style="border-radius:50%" />
        <br />
        <sub><b>Darrick Koh</b></sub>
      </a>
    </td>
  </tr>
</table>

</div>

---

<div align="center">

**Built for Garena AI '26.**

</div>
