# tan-memory

[中文](README.md) | **English**

[![tan-memory MCP server](https://glama.ai/mcp/servers/heenljy/tan-memory/badges/score.svg)](https://glama.ai/mcp/servers/heenljy/tan-memory) [![Listed on mcpservers.org](https://mcpservers.org/badge.svg)](https://mcpservers.org/servers/heenljy/tan-memory) [![Tan Memory MCP on mcprush](https://mcprush.com/badge/tan-memory-mcp/compact.svg)](https://mcprush.com/to/tan-memory-mcp?ref=badge)

**A local memory system that grows with you: zero dependencies, data never leaves your device, auditable.**

It does not understand meaning, but it remembers every name you give to one.
The longer you use it, the better it knows the way you speak.

Every single thing an agent remembers can be traced back to the sentence it came from: once a session transcript is archived, a hit resolves to the exact message, so you read the original wording back instead of trusting a summary. Memories are plain files you can read, edit, and back up. The core engine has zero third-party runtime dependencies.

**One engine, six ways in**: DSH plugins (desktop / Android, native auto-injection) · Claude Code hook (auto-injection) · MCP over stdio · MCP over Streamable HTTP (ChatGPT and other remote clients) · JavaScript library · CLI. Switching hosts does not mean switching data.

> **License** · [GNU AGPL-3.0](LICENSE) (`AGPL-3.0-only`). Individuals and companies may use, modify, and distribute it freely, **including commercial use**; if you want to embed it in a closed-source product without the AGPL source obligations, you can request a [commercial license](#commercial-licensing).

[A boundary nothing can fix](#a-boundary-nothing-can-fix) · [Why tan-memory](#why-tan-memory) · [How it works](#how-it-works) · [Getting started](#getting-started) · [Technical reference](#technical-reference) · [Known limitations](#known-limitations)

## A boundary nothing can fix

Phrasings that share characters can be covered by literal overlap:

```
auth / auth failure / permission check   →  share "auth"  ✅
```

Synonyms with no shared characters have to be written into the word list by hand:

```
auth / authentication   →  not one shared character  ⚠️
```

This is the hard boundary of "no model dependency". Making it recognize "authentication" on its own leaves two options: **add vectors (needs a model) or add one word by hand (how it works today)**.

## Why tan-memory

| What you can do | How tan-memory does it |
| --- | --- |
| **Trace where a memory came from, and its history** | Fact entries carry a creation time and a scope. Topic cards record `basis` (source), `confidence` (evidence strength), `canon`, and `updated_at` in their front matter. When the original conversation is archived, `session_search` / `session_get` take you back to it. |
| **Control what enters context** | On hosts that support injection, topic cards are selected by keyword, with exclusion keywords, cooldowns, stickiness, and an injection budget governing what goes in and when. |
| **Understand why a memory was found** | Retrieval v2 returns a relevance score, matched terms, and the matched span. When you need more context, read the body by ID. |
| **Maintain the agent's memory yourself** | Inspect and edit the Markdown, JSONL, and JSON files with any editor. Fact entries can be soft-deleted and restored; topic cards can record evidence and superseded versions. |
| **Move between summaries and raw text** | A persistent profile holds stable background, fact entries and topic cards hold conclusions, a journal covers recent progress, and the archive holds raw conversation when the host provides a log. |
| **Use one engine across different hosts** | Self-built agents can integrate the JavaScript library, MCP clients can call the tools, and DeepSeek Harness can mount the plugin. |

### Adapting to different agent hosts

The choice is not about which model you use, but about **which two interfaces the host offers**:

- **Tool registration** — with it, the model can call `memory_search` and friends.
- **Per-turn prompt injection** — with it, memories arrive on their own; the model does not have to remember to look.

A host with neither can only use the memory directory as ordinary Markdown.

| Host | Form | Tools | Auto-injection | Notes |
| --- | --- | --- | --- | --- |
| **DeepSeek Harness** (desktop / Android) | cordis plugin | yes | **native** | The only one with the full routing feature set: cooldown, Sticky, injection budget, negative keywords. See [dsh-plugin](dsh-plugin/) / [android-plugin](android-plugin/) |
| **Claude Code** | `UserPromptSubmit` hook + MCP | yes | **hook injection** | Runs routing once per turn and injects the matching card summary. No cooldown or Sticky (each turn is a fresh process). See [docs/claude-code.md](docs/claude-code.md) |
| **ChatGPT** (custom connector) | MCP over Streamable HTTP | yes | no, tools only | Needs a public HTTPS endpoint plus Bearer auth. See [docs/chatgpt.md](docs/chatgpt.md) |
| **Claude Desktop / Cursor / Continue** | MCP over stdio | yes | no, tools only | One line, `npx -y tan-memory mcp`; see "MCP server" |
| **Google Antigravity** | MCP over stdio or HTTP | yes | no, tools only | Config lives in `~/.gemini/config/mcp_config.json`. Its `hooks.json` only offers `allow` / `deny` / `ask` — **the contract has no field for injecting context**, so it is the same story: tools are callable, the model still has to remember to look |
| **Your own agent** | JavaScript library | yes | up to the interfaces you implement | Implement `systemPrompt.section` and you get the L1 profile and topic routing; see "JavaScript library" |
| **Terminal / scripts** | CLI | yes | — | 12 subcommands; see "CLI" |

**One memory directory can serve several hosts at once** — the data is plain local files, with no daemon and no lock service. Cooldown and Sticky state, however, live inside each process, so concurrent hosts do not share it.

> A counter-intuitive point: **being able to call a tool is not the same as calling it**. In a plain MCP client the model usually forgets to look things up — "installed but unused" is the normal outcome. What makes memory actually felt are the two forms with an injection channel: the DSH plugin and the Claude Code hook.

### Where it fits

- **Long-running coding agents**: keep project conventions, technical decisions, and where you left off debugging.
- **Research assistants**: organize stage conclusions, sources, and inferences that still need checking, by topic.
- **Creative and companion agents**: maintain user preferences, character settings, and long-term interaction background.

## How it works

### Architecture

```mermaid
flowchart TD
    subgraph Integration["Integration"]
        JS["JavaScript library · self-built host"]
        MCP["MCP server · tools called directly"]
        DSH["DSH plugin · tools and auto-injection"]
        CLI["CLI · run from a terminal"]
    end
    subgraph Core["tan-memory core engine"]
        Tools["Memory tools · write, read, maintain"]
        Retrieval["Retrieval · tokenizing, aliases, scoring"]
        Routing["Routing · index, matching, injection control"]
    end
    Files["Local files · Markdown / JSONL / JSON"]

    JS --> Tools
    JS -->|host provides injection| Routing
    MCP --> Tools
    DSH --> Tools
    DSH --> Routing
    CLI --> Tools
    Tools --> Retrieval
    Tools --> Files
    Retrieval --> Files
    Routing --> Files
```

### Where memories live

| Memory type | Path | Contents |
| --- | --- | --- |
| L1 profile | `l1.md` | Stable background and preferences. Enters the system prompt on hosts that support injection. |
| Fact entries | `memories.jsonl` | One fact per line; searchable, soft-deletable, restorable. |
| Topic cards | `topics/*.md` | A summary of a stretch of discussion, organized as `Domain → Topic → Card`. |
| Journal | `journal/` | Daily entries, used to recover recent progress. |
| Session archive | `archive/` | Optional raw conversation, for full-text lookup and fine detail. |

`topics.index.md` holds the three-level index, `aliases.json` maps aliases, and `retrieval.json` configures retrieval and routing. A topic card's front matter can record `confidence`, `basis`, `canon`, `volatility`, and `superseded_by` to mark evidence, source, canon tier, stability, and the card that replaces it.

### Retrieval and injection

**Explicit retrieval.** `memory_search` looks through fact entries and topic cards. Retrieval v2 uses Chinese bigrams, Latin word splitting, and alias expansion, then ranks by hit coverage, type weight, and recency.

Suppose a developer asks "why did the cache migration roll back last time?" A match can be explained by the following fields. The data here is made up for illustration.

| Field | Example |
| --- | --- |
| Memory ID | `topic_cache-migration` |
| Relevance score | `0.82` |
| Matched terms (`matched_terms`) | `cache`, `rollback` |
| Matched span (`span`) | After the cache switch the error rate rose, so we rolled back to the old implementation. |

Given the ID, `memory_get` reads the whole card. If the original conversation was archived, `session_search` locates the history and `session_get` reads the relevant excerpt.

**Automatic injection.** On hosts that support injection, when the current message hits a topic keyword, routing picks the cards to bring into context. Exclusion keywords filter out false triggers, cooldowns reduce repeats, stickiness lets a triggered topic persist briefly, and an injection budget caps how much is added. Inferred cards (`confidence: inferred`) are never auto-injected. Cards marked as superseded are only released when the user explicitly asks about an older version.

#### What it cannot do

| Cannot | Why |
| --- | --- |
| Understand meaning | Say it differently and the words stop overlapping, so it may not fire |
| Be accurate out of the box | A freshly installed system knows nothing about how you speak |
| Maintain itself | Trigger words are added by a person; there is no self-learning |
| Follow metaphor and indirection | Phrasings like "you know what I mean" do not reach it |

**In one line**: this system matches keywords; it does not understand meaning.

#### It grows

It is **not** "smart on install" — at first it knows nothing about how you speak.

There is exactly one way it grows: **keywords**. It recognizes the phrasings configured on a card and stays silent on everything else. So "making it understand you" is not waiting for it to get smarter — it is adding one word every time it misses. Do that, and it changes.

But it does remember how you speak:

- Say "canary" and it knows you mean the canary release flow
- Say "primary" and next time it knows you mean the production database
- Every time you say "this one didn't stick", it gains another trigger word

**The longer you use it, the better it knows you.** Three months from now it is not the same thing it is today.

#### How to grow it

- It missed → say "this didn't stick" → add a trigger word
- It leaked in → say "this should not appear" → add it to the generic-heading blacklist
- Each correction takes one line

The `strong_words` field on a topic card is what does this (supply it while writing the card, or patch it later with just the id):

```js
memory_summarize({ id: "topic_xxx", strong_words: ["canary release"] })
```

### Memory lifecycle

```mermaid
flowchart TD
    Input["Conversation or manual curation"]
    Facts["Fact entries · memory_add"]
    Topics["Topic cards · memory_summarize"]
    JW["Session wrap-up · journal_write"]
    Journal["Recent notes · journal"]
    Archive["Raw conversation · session_sync"]
    Logs["Host-provided session log"]

    Input --> Facts
    Input --> Topics
    Input --> Journal
    Input --> JW
    Journal --> Recent["Review recent progress"]
    Logs --> Archive
    Facts --> Search["Find related memories · memory_search"]
    Topics --> Search
    Search --> Read["Read body by ID · memory_get"]
    Topics --> Route["Injected by the host on match"]
    Archive --> History["Look up history · session_search / session_get"]
    Facts --> Manage["Soft-delete or restore · memory_forget / memory_restore"]
    Topics --> Revise["Edit manually or mark superseded"]
```

Continuity across sessions depends on the integration using the same memory directory. Archiving raw text requires the host to provide a session log source.

## Getting started

The integrations below share one core engine and support **Node.js 20 or newer**. Syncing compressed DSH sessions also requires native `zstdDecompressSync` (22.15+ on Node 22, 23.8+ on Node 23). Older runtimes can still read and write memories and search imported archives.

| Integration | Good for | How to use it |
| --- | --- | --- |
| MCP server (HTTP) | ChatGPT connectors, remote clients | `tan-memory serve`; needs `MCP_HTTP_TOKEN` and a public HTTPS endpoint. See [docs/chatgpt.md](docs/chatgpt.md). |
| Claude Code hook | Claude Code | Wire `tan-memory hook` into `UserPromptSubmit`; matches are injected automatically. See [docs/claude-code.md](docs/claude-code.md). |
| JavaScript library | Self-built Node.js agents or hosts | Register, then call the memory tools. Once the host implements the relevant interfaces, L1 and topic routing become available. |
| MCP server | Any client that supports stdio MCP | The client calls `memory_search`, `memory_get`, and other tools directly. |
| DSH plugin (desktop) | The DSH desktop app (cordis bundle) | Install `dsh-plugin/` and manage it under **Settings → Memory**; includes auto-injection. |
| DSH plugin (Android sideload) | DeepHand / DSH on Android | Put the tgz built from `android-plugin/` into `/sdcard/DSH/plugins/` and restart; the management page is at `/memory`. |
| CLI | Terminals and scripts | Run search, write, and stats commands directly. |

### JavaScript library

With the repository checked out, run the self-check example from the repository root.

```bash
node examples/smoke.mjs
```

To use it in your own Node.js project, install from the local source directory.

```bash
npm install tan-memory
```

Save the example below as an `.mjs` file and point `setHome` at your own memory directory.

```js
import { mount, setHome } from 'tan-memory'

setHome('~/.tan-memory')

const tools = []
mount({
  systemPrompt: { section: () => () => {} },
  tools: { register: (tool) => tools.push(tool) },
  on: () => {},
  get: () => undefined,
  inject: () => {},
  effect: () => {},
}, { http: false })

const add = tools.find((tool) => tool.name === 'memory_add')
await add.execute({ text: 'The user lives in an example city', scope: '个人' })  // scope values are fixed Chinese labels
```

This minimal host only demonstrates tool registration and writing. `http: false` disables the local management page.

### MCP server

**Any client that supports stdio MCP can connect** (Claude Desktop, Cursor, Continue, a custom client, and so on). Once the package is installed, one block is all you need:

```json
{
  "mcpServers": {
    "tan-memory": {
      "command": "npx",
      "args": ["-y", "tan-memory", "mcp"],
      "env": { "TAN_MEMORY_HOME": "~/.tan-memory" }
    }
  }
}
```

`TAN_MEMORY_HOME` points at the memory directory; a leading `~/` is expanded to your home directory. When unset, `~/.dsh/memory` is used.

**Google Antigravity** uses the same block, only the file differs: `~/.gemini/config/mcp_config.json` for all workspaces, or `.agents/mcp_config.json` for a single one. It also supports remote MCP, so the HTTP mode described below works there too.

> Antigravity's `hooks.json` does have per-turn events such as `PreInvocation`, but the only outputs are `{"decision":"allow"}`, `{"decision":"deny","reason":"..."}` and `{"decision":"ask"}` — **there is no `additionalContext`-style field** (it can block, allow or rewrite tool arguments, but it cannot add text to the context). So it does not get Claude Code's auto-injection; tools only.

You can also start the adapter straight from the source tree without npm.

```bash
TAN_MEMORY_HOME=~/.tan-memory node adapters/mcp.js
```

> **Limitation**: MCP only exposes the tools — the model has to remember to call `memory_search`.
> Auto-injection of the L1 profile and topic cards needs a host that offers a prompt interface
> (the DSH plugin does); a plain MCP client has no such channel. That is the main difference
> between the two shapes.

### MCP over HTTP (remote clients)

ChatGPT, and any client running somewhere else, cannot reach a stdio process on your machine — they need an **HTTPS endpoint**:

```bash
MCP_HTTP_TOKEN=<random token> TAN_MEMORY_HOME=~/gpt-memory tan-memory serve
```

A single `/mcp` endpoint over Streamable HTTP with Bearer auth. **It refuses to start without a token** — an unauthenticated public endpoint means publishing your memory directory. Deployment (VPS or NAS, reverse proxy with automatic TLS) is covered in [docs/chatgpt.md](docs/chatgpt.md).

### Claude Code: automating the lookup

Claude Code can close the "model forgets to look" gap with a `UserPromptSubmit` hook: routing runs before each turn, and a matching topic card is injected into the context.

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [ { "type": "command", "command": "npx -y tan-memory hook" } ] }
    ]
  }
}
```

It has no cooldown or Sticky (each turn is a fresh process), and the hook always exits 0 — an exit code of 2 would erase the user's prompt. Setup, verification and the full capability comparison are in [docs/claude-code.md](docs/claude-code.md).

### DeepSeek Harness plugin

Place this package in the DSH profile's `node_modules` and export the adapter at the plugin entry point.

**The three packages are obtained separately.** The repository root is the core engine (engine, adapters, and CLI); the desktop plugin lives in `dsh-plugin/` (it adds the Memory page in Settings), and the Android sideload plugin in `android-plugin/`. The core package is on npm (`npm install tan-memory`) or can be used from source; build each plugin with its own `pack.sh`, or download the prebuilt tgz from [Releases](https://github.com/heenljy/tan-memory/releases).

```js
export { apply } from 'tan-memory/dsh'
```

Existing configurations can keep using `dsh-memory` in `cordis.patch.yml`. The adapter wires the engine to cordis interfaces such as `ctx.systemPrompt.section`, `ctx.tools.register`, and `ctx.on`.

### CLI

You can read and write memories directly with no client at all. From the repository root:

```bash
node bin/tan-memory.js search "cache migration"
node bin/tan-memory.js add "The project uses pnpm for dependencies" --scope 项目 --kind decision   # scope values are 个人 / 项目 / 文学宇宙 / 工作 / 杂项
node bin/tan-memory.js stats
```

There are 12 subcommands: `search`, `add`, `get`, `forget`, `stats`, `sync`, `l1`, `route`, `paths`, `mcp` (stdio MCP), `serve` (HTTP MCP), and `hook` (Claude Code). The storage root resolves in the order `--home` → `$TAN_MEMORY_HOME` → `$DSH_HOME/memory`.

## Technical reference

### Tools

| Tool | Purpose |
| --- | --- |
| `memory_recall` | Query four sources at once (cards, entries, journal, archive) and return them grouped, with a suggestion about which group to read. |
| `memory_add` | Write one fact, up to 200 characters. |
| `memory_summarize` | Turn a stretch of conversation into a topic card. |
| `memory_retag` | Change an entry's `routes`. Use it before consolidating when an entry sits under the wrong group; clear `routes` to send it back to the ungrouped pool. Retagging does not touch `updated_at`. |
| `memory_group` | Inspect entries by route. Without `routes` it lists every group's entry/card counts plus the ungrouped count; with `routes` it returns that group's entries so you can judge whether any is mis-filed. |
| `memory_search` | Search fact entries and topic cards; returns matched spans and scores. |
| `memory_get` | Read the full body by ID. |
| `memory_forget` | Move a fact entry to the trash. |
| `memory_restore` | Restore a fact entry from the trash. |
| `memory_stats` | Show entry counts, scope distribution, 7-day growth, and session count. |
| `session_sync` | Sync the host's session log into the archive. |
| `session_search` | Full-text search over archived sessions. |
| `session_get` | Read an excerpt of the raw text by session ID. |
| `journal_write` | Append a wrap-up entry to the cross-window journal; several entries per call are allowed. |
| `journal_recall` | Query the journal by date, window, status, or keyword; no content ranking. |
| `reminder_write` | Maintain the reminder list. Only written when the user explicitly asks to be reminded; entries carry 2-5 trigger words. |
| `workspace_write` | **Registered only when the host calls `setWorkspace()`.** Writes plain-text files inside the given directory and rejects any path outside it; meant for hosts without `write`/`edit` tools (Android chat mode). |

The session tools depend on a host log or an already-synced archive. Without usable session data they return empty results.

That is **16 tools** by default; only a host that sets a workspace (`android-plugin/index.js`) also gets `workspace_write`, for 17 in total.

### Configuration and file layout

| Setting | Effect |
| --- | --- |
| `setHome(path)` | Explicitly set the memory directory in library mode. |
| `TAN_MEMORY_HOME` | Preferred storage directory environment variable. |
| `DSH_HOME` | DSH-compatible layout; uses `$DSH_HOME/memory` as a fallback storage directory. |
| `DSH_MEMORY_HTTP=0` | Disable the local management page. |
| `DSH_MEMORY_PORT` | Set the loopback management page port; defaults to `37346`. |

`retrieval.json` supports `searchV2`, `retrieval.recency`, `globalNotKeys`, `routeNotKeys`, `routeCooldown`, `routeSticky`, `routeFallback`, and `routeBudget`.

```text
memory/
├── l1.md
├── memories.jsonl
├── memories-trash.jsonl
├── topics/
├── topics.index.md
├── aliases.json
├── retrieval.json
├── journal/
├── reminders.md
└── archive/
```

### Security boundaries

| Surface | Current state | What it means |
| --- | --- | --- |
| Management page | Listens on `127.0.0.1` only; has a same-origin check but **no token**; exposes write endpoints such as `PUT /memory/api/l1`, `PATCH`/`DELETE /memory/api/entries`, and `POST /memory/api/import` | Cross-site requests from a browser are rejected; other processes on the same machine that know the address can still read, write, and delete memories. Set `DSH_MEMORY_HTTP=0` if you do not need the page. |
| Memory files | Plaintext Markdown / JSONL / JSON | Relies on filesystem permissions alone; do not put the memory directory on a shared or synced location. |
| Workspace writes | Only paths under the root given to `setWorkspace()` are writable. The literal path is checked first, then every segment is resolved to its real path; a link that points outside the root is refused; the opened file's inode is compared before writing. | A symlink built to escape the root still cannot redirect a write. |
| Backup import | Every path segment of a filename goes through an allowlist: `..`, backslashes, `<>:"\|?*`, control characters, trailing dots or spaces, and Windows reserved device names are all refused. | A malicious backup bundle cannot write files outside the staging tree. |
| Session archive | `archive/` is a **plaintext copy** of the host's raw conversation | Delete it together with the memory directory. |
| Injected content | L1 and topic cards enter the system prompt | Treat memory content as **untrusted input**: records from web pages, pasted text, or third-party sessions may carry instructions. |

### Tests and design trade-offs

Run the tests from the repository root. They use temporary directories, and the MCP cases start a child process to verify stdio communication.

```bash
npm test
```

Expect **156 tests**. With Git available it is 155 passing and 1 skipped (the DSH adapter case, which needs `@deepseek-ai/dsh-tools`); without Git one more test fails — the packaging-timestamp case calls `git` to read the commit time and reports `spawnSync git ENOENT`.

| Design choice | What to consider when integrating |
| --- | --- |
| Local file storage | Easy to edit by hand, back up, and diff. Engine processes on one machine coordinate fact appends, updates, and compaction through `.entry-locks/`. Serialize edits to other files. |
| Keyword retrieval and topic routing | Suits memory stores whose terminology and aliases can be maintained and that need explicit trigger rules. Cases that need semantic similarity can add a vector search alongside. |
| In-process routing state | Cooldowns and stickiness are held by the current process. |
| Storage and inference handled separately | Memory files stay local. When the host uses a remote model, the context handed to that model may include retrieved or injected memories. |

## Known limitations

This section is written from actual testing and usage.

**Retrieval**

- **Small talk can surface low-confidence candidates**: `memory_search` returns 1 result for "今天天气", 1 for "随便聊聊", and 0 for "晚饭吃什么" and "量子计算"; anything returned carries `low_confidence: true` and a `hint` saying the relevance is below the threshold. Auto-injection blocks both kinds of query through the `globalNotKeys` routing rule (measured as zero injection).
- **The journal is not in the search index**: cards answer "what is it", the journal answers "where did we leave off". `memory_search` does not reach journal text; use `journal_recall` or `memory_recall`.
- **Archive prefiltering has a discrimination threshold**: the archive group in `memory_recall` narrows candidates with a single-character bitmap; when candidates exceed 30% of the corpus it skips the archive entirely (an anchor that common has no discriminating power) and says so in `hint`, pointing to `session_search`. This is a deliberate trade-off, not a defect.
- **No real-corpus baseline ships with the repo**: the positive-case numbers in `bench/aggregation-baseline.md` can only be reproduced against your own memory store. Repository tests use synthetic fixtures, which validate behavior but not recall quality.

**Storage and runtime**

- **The session archive only speaks the DSH format**: `session.v4.jsonl.zstd` is decompressed frame by frame. Other hosts' session sources need their own provider adapter.
- **Routing state is process-local**: cooldowns and stickiness are never shared across processes. Fact-entry appends, updates and compaction are coordinated through `.entry-locks/`, so multiple processes writing entries is safe; hand-editing files should still be serialized.
- **Keywords need manual maintenance**: routing quality depends on how well the keywords and aliases in `topics.index.md` are written; there is no automatic learning.
- **The same idea said differently may not fire**: `auth` and `authentication` share no characters; unless the variants are written into `strong_words` or the index keywords, they will not be recalled.
- **Very common single characters are rejected by the guard**: single-character triggers pass a function-word blacklist and a character-frequency cap (above 80 is refused), so characters like 「记」 never trigger; only low-frequency characters that are stable in the target domain get through.
- **Generic words can misfire**: headings such as 「边界」 or 「当前状态」 can pull in unrelated cards. `ROUTE_GENERIC_HEADINGS` is a maintained blacklist, but new generic words keep appearing.
- **Cross-window continuity is weak**: windows are linked only by a one-line journal entry; there is no cross-window session state.
- **Short or colloquial queries recall less than long ones**: keyword scoring is sensitive to literal overlap; the more specific and term-rich a sentence is, the more reliably it hits.
- **Reminders do not expire**: `reminders.md` entries are only removed when the user says the matter is settled, never by time.

**Security**

- **The management page has no authentication**: loopback binding plus a same-origin check, no token. See "Security boundaries" above; other processes on the same machine can reach it, so set `DSH_MEMORY_HTTP=0` in sensitive environments.

**Tests**

- **Real-host verification has only covered two combinations**: **Android + the DSH plugin** (17 tools sideloaded, 541-case suite, both export scopes) and **Windows + the DSH desktop plugin** (16 tools, newest-first entries, both export scopes, health check). MCP over stdio, MCP over Streamable HTTP, the Claude Code hook, and the JavaScript library have only been exercised by sandboxed unit tests, never in a real host. **Coverage is insufficient and these interfaces are not guaranteed to work** — try them in a small scope before pointing them at a production memory store.
- **Assembly-layer tests are not in the repository**: 27 test files and 156 cases ship here (1 skipped). Another five assembly-layer scripts (sticky, cooldown, wiring, confidence, routing-fix) depend on a real memory store as a fixture and currently run only in the development environment, roughly 16 scripts and 400 assertions in total.

## Origin and license

tan-memory is independently designed, developed, and maintained by [**heenljy**](https://github.com/heenljy).

The project originally ran as the author's own DeepSeek Harness plugin `dsh-memory`. As the feature set and architecture matured, the core memory engine was split out of the host adapter layer and grew MCP, CLI, DSH desktop, and Android sideload integrations, gradually becoming a standalone, cross-client long-term memory engine for AI agents.

### License

This project is licensed under the **GNU Affero General Public License v3.0 (`AGPL-3.0-only`)**, with a separate commercial license available.

**You are free to use, study, modify, and distribute this project, including for personal use, commercial work, and internal company deployment.** Use and distribution are subject to the terms of AGPL-3.0.

Worth noting:

- **Distributing software:** when you distribute this project or a modified version, you must provide the corresponding source code under AGPL-3.0 and keep the required copyright and license notices.
- **Network services:** if you modify this project and offer a remotely interactive service over a network, AGPL-3.0 section 13 requires you to give those users a way to obtain the source code of your modified version at no charge.
- **Internal company use:** companies may deploy, run, and modify it internally, including for employees, but the applicable AGPL terms still apply.

### Commercial licensing

If you want to embed, link, or bundle tan-memory's code or runtime into a closed-source app, software product, or commercial solution, and do not want to take on the AGPL-3.0 source-code obligations for the resulting work, you can contact the author to request a separate commercial license.

Commercial terms can be negotiated according to the specific integration and use case.

**Contact**: GitHub [@heenljy](https://github.com/heenljy) — reach out through [Issues](https://github.com/heenljy/tan-memory/issues) or the contact details on the repository homepage, describing how you intend to integrate it and your use case.

**In short: individuals and companies can use tan-memory freely, including commercially. Vendors who want to integrate and distribute it inside closed-source products can either comply with AGPL-3.0 or request a commercial license from the author.**

**Feedback**: questions, feature requests, and design discussions are welcome in [GitHub Issues](https://github.com/heenljy/tan-memory/issues).
