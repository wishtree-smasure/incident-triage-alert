# Incident Triage Agent

Demo POC (PBI 39): receives alerts from monitoring sources (Datadog, CloudWatch, Azure Monitor, generic), verifies their HMAC signatures, de-duplicates them, runs an investigation and shows the results on a dashboard. See [REQUIREMENTS.md](REQUIREMENTS.md) for the full spec.

## Setup

The app is Node.js + TypeScript, in [node/](node/). Requires Node.js 20+ (22 recommended) and, for the demo's
sample shop only, Python 3.

```bash
cd node
npm ci
cp ../.env.example ../.env     # then set the SRC_*_SECRET values
```

The app refuses to start if any `secret_env` listed in `config/sources.yaml` is unset.

## Run

```bash
cd node
npm run dev                              # dashboard at http://localhost:8000 (PORT to change it)
npm run send-samples                     # send the sample alerts in fixtures/sample_alerts.json
npm run generate-traffic                 # send 24 hours of synthetic API traffic for 7 apps
python ../sample_app/shop.py             # sample app writing sample_app/logs/shop.log
npm run watch-logs                       # send its errors and API calls to the app
```

Or set `DEMO_MODE=true` and the app does all of that by itself.

Production: `npm run build && npm start`, or the [Dockerfile](Dockerfile) at the repository root.

The previous Python version (FastAPI) is tagged `python-final`. It uses the same config, database tables and
endpoints, so it can still be deployed from that tag with the data the Node.js version saved.

## AI investigation

Each new alert is investigated by Claude (`claude-opus-5-5` by default) when `ANTHROPIC_API_KEY` is set:
it calls six read-only tools (`query_logs`, `top_errors`, `get_metrics`, `get_traces`, `get_audit_events`,
`get_recent_changes`), then submits a verdict with a root cause, evidence citing the tool calls, what it
ruled out and next checks. The alert page shows the verdict and the full trace, live while it runs.

- Data comes from the source's connector; every source uses the mock connector, which serves the scenario
  in `fixtures/scenarios/<scenario>/` (`config/sources.yaml`).
- Every tool result is redacted (emails, IPs, keys, tokens, card numbers, user ids) and cut to about 4,000
  characters before Claude sees it.
- Caps: `MAX_TOOL_CALLS` (10) and `MAX_INVESTIGATION_SEC` (180); reaching one gives an "inconclusive"
  verdict. Cost guard: `MAX_INVESTIGATIONS_PER_HOUR` (20). Each verdict shows its token count and cost.
- `AGENT_MIN_SEVERITY` (SEV4 = all): only alerts at least this severe are investigated; `SEV1` sends only
  show stoppers to the AI. Alerts with no severity count as SEV2. The others show the playbook suggestion.
- Without credentials the agent is off and alerts show the playbook suggestion only.

### Using a local model (Ollama) instead of Claude

Set `LLM_PROVIDER=ollama` to investigate with a model served by [Ollama](https://ollama.com): data stays
on your machines and there is no per-call cost (verdicts show "no API cost").

```bash
ollama pull qwen3:8b               # any model with tool calling
LLM_PROVIDER=ollama OLLAMA_MODEL=qwen3:8b npm run dev   # OLLAMA_URL defaults to http://localhost:11434
```

- The model must fit in free RAM. If it does not, its weights are read from disk again and again and an
  investigation takes 30+ minutes (check with `free -m`: swap full, `vmstat` high `bi`). On a laptop with
  little free memory use `qwen3:1.7b` (the default); with a GPU or plenty of RAM use a bigger model.
- For local models tool results are cut to 1,500 characters (`TOOL_RESULT_CHARS`), thinking is off
  (`OLLAMA_THINK`), and the model stays loaded between alerts (`OLLAMA_KEEP_ALIVE`, 30m).
- `OLLAMA_NUM_CTX` (16384) is the context window.
- Smaller models are weaker at multi-step investigation than Claude: expect more "inconclusive" verdicts.
  The same checks apply (evidence must cite real tool calls; caps; redaction).

## Saved data

Alerts, API calls and repeat counts are saved to the database in `DATABASE_URL` and loaded
back on startup, so they survive restarts and redeploys:

- `sqlite:///data/triage.db` (default): a local file.
- `postgresql://...`: Postgres. Use this on Render, whose disk is wiped on every deploy.
- empty: memory only (what the tests use).

## Deploy on Render

Use the Docker runtime (the [Dockerfile](Dockerfile) at the repository root; it includes Python for the
demo's sample shop). Set these environment variables on the web service:

- `SRC_DATADOG_SECRET`, `SRC_CLOUDWATCH_SECRET`, `SRC_AZURE_SECRET`, `SRC_GENERIC_SECRET`
- `DATABASE_URL`: the Postgres connection string (Render Postgres "Internal Database URL", or e.g. Neon)
- `DEMO_MODE=true`: runs the sample shop and log watcher inside the app, and on the first start
  loads the sample alerts and 24 hours of API traffic for every sample application.
- `ANTHROPIC_API_KEY`: turns on the AI investigation (or `LLM_PROVIDER=ollama` with `OLLAMA_URL` pointing at
  an Ollama server that Render can reach). With demo mode, mind `MAX_INVESTIGATIONS_PER_HOUR`:
  every new alert is investigated, and each investigation is billed.

## Security headers

Every page sends a `Content-Security-Policy` with a fresh nonce per request: only the page's own
nonce-tagged scripts run, nothing loads from other hosts, `fetch` and forms go only to this app, and the
page cannot be framed (`frame-ancestors 'none'`). JSON responses get `default-src 'none'`. Templates use
`w-N` / `h-N` classes for bar sizes instead of `style="…"` attributes, which the policy blocks.

The WishAI chat widget (`CHAT_WIDGET_URL`) is the one exception: its host may serve its script and
answer its API calls, and styles allow `'unsafe-inline'` because the widget styles its shadow DOM inline.
Set `CHAT_WIDGET_URL=` (empty) to remove the widget and make styles nonce-only too.

## Test

```bash
cd node
npm test                                 # all tests
npx vitest run --coverage                # with coverage
TEST_POSTGRES_URL=postgresql://... npm test   # also run the database tests on Postgres
```

`node/test/golden/` holds outputs recorded from the Python version; the golden tests check that the Node.js
version gives the same results.
