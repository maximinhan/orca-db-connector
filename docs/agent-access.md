# Agent access

[한국어](agent-access.ko.md)

How the agents Orca launches (Claude Code, Codex, Gemini CLI and the rest) connect to, inspect
and query the databases saved in DB Connector, how their writes are approved, and how every
query is logged. Needs Orca 1.4.276 or newer.

## How it works

```
Orca ──starts──▶ plugin worker (src/worker.ts), kept running by its status bar item
                   ├─ gateway        http://127.0.0.1:<port>, bearer token new on every start
                   ├─ discovery file ~/.orca-db-connector/gateway.json   (URL + token, 0600)
                   ├─ launcher       ~/.orca-db-connector/bin/orca-db-mcp (this install's MCP server)
                   ├─ approval queue agent writes wait here for the panel
                   └─ query log      every query, with the rows of recent ones

Orca ──gives every agent it launches──▶ MCP server "orca-db" (contributes.mcpServers)
          sh -c 'exec "$HOME/.orca-db-connector/bin/orca-db-mcp"'
            └─ mcp/orca-db-mcp.mjs ──reads discovery file──▶ gateway ──▶ src/db/service.ts ──▶ database
```

1. When the plugin is enabled, Orca starts its worker and keeps it running (the manifest lists a
   status bar item). The worker opens a loopback-only HTTP gateway with a random bearer token,
   writes the URL and token to the discovery file, and writes the launcher.
2. The manifest declares one MCP server, `orca-db`, in `contributes.mcpServers`. Orca lists it in
   Settings → MCP servers under **From plugins** and passes it to the agents it launches, on the
   agents and workspaces you pick there. A manifest cannot name the plugin's install folder, so
   the entry runs the fixed launcher path, which the worker points at this install's MCP server
   and a program that runs it: the Orca app as Node, or an installed Node.js. The worker tries the
   candidates and uses one that really starts the server, because the program newer Orca runs
   workers in cannot run scripts.
3. The MCP server (`mcp/orca-db-mcp.mjs`) is plain Node with no dependencies. It finds the
   gateway through the discovery file at each call, follows a new port or token after a worker
   restart, and names the agent from the MCP `initialize` handshake (`claude-code` → `claude`)
   so the log says who asked.
4. The gateway checks the token and the **Agent access** setting, then runs the request through
   the same `DbService` the panel uses: reads in a read-only session, writes through the approval
   policy below and inside a transaction.

## Sessions that were already running

An agent session that is already open does not load new MCP servers by itself. When Orca's MCP
server list changes (this plugin installed, enabled or updated), Orca shows a toast offering to
**Restart** those sessions: each one is stopped and started again in place with its
conversation resumed. A session that is still working is offered once it is idle; one Orca
cannot resume is left for you to restart.

## Tools agents get

| Tool | Arguments | Answer |
| --- | --- | --- |
| `list_connections` | none | `{ connections: [{ id, name, driver, host, port, database, user, environment, dangerous, agentWrites, credentialSource }] }` (only connections with **Expose to agents** on; never a password) |
| `describe_schema` | `connection` | `{ tables: [{ schema, name, kind, columns: [{ name, type, nullable, primaryKey }] }] }` |
| `run_query` | `connection`, `sql`, `max_rows?` | `{ columns, rows, rowCount, truncated, durationMs, message? }` |

The MCP server's `instructions` tell the agent to call them in that order, to explain a write
before sending it, and never to retry a refused one. Results come back as JSON text and as
`structuredContent`.

## Reads, writes and approval

A statement is a **read** when it starts with `SELECT`, `WITH`, `SHOW`, `EXPLAIN`, `DESCRIBE`,
`PRAGMA`, `VALUES` or `TABLE` and contains no writing keyword outside strings and comments
(`src/sql/classify.ts`). Reads always run, in a session the server itself opened read-only.

Everything else is a **write**. What happens to an agent's write:

| Agent access (setting) | Connection | Outcome |
| --- | --- | --- |
| `off` | any | Gateway answers `403` to everything but `/health` |
| `read-only` (default) | any | `403 not_permitted`, logged as `denied` |
| `read-write` | **Always allow agent writes** on, not dangerous | Runs at once inside a transaction (`approval: auto`) |
| `read-write` | **Always allow agent writes** off | Waits for **Approve** / **Refuse** in the panel |
| `read-write` | **Dangerous environment** on | Always waits, whatever the write option says |

While a write waits, the `run_query` call blocks (Claude Code shows the tool as running), the
panel shows a card with the agent, the connection, its environment label and the SQL, and Orca
shows a desktop notification. **Approve** runs it (`approval: approved`), **Refuse** answers
`403 not_permitted` ("the write was refused in Orca"), and after the **Approval timeout**
setting (5 minutes by default) it answers `504 timeout`. If the agent gives up first (the MCP
call is cancelled, the socket closes), the request leaves the queue as refused.

Every write, approved or automatic, runs between `BEGIN` and `COMMIT` (`START TRANSACTION` on
MySQL) and is rolled back when any statement in it fails, so a two-statement script never half
applies. Statements that cannot run inside a transaction (PostgreSQL `VACUUM`, `CREATE
DATABASE`) fail with the server's message.

The panel's own console follows the same rules with its **Allow writes** checkbox; on a
dangerous connection a write needs a second press on **Run on <environment>**.

## Environment labels and dangerous connections

Each connection has a free-text **Environment label** (`local`, `dev`, `staging`, `prod`, …),
shown as a badge in the panel, in approval cards and in the log, and returned to agents by
`list_connections`.

**Dangerous environment** is a per-connection switch for the databases you must not change by
accident:

- agent writes always wait for approval, whatever **Always allow agent writes** says;
- the panel asks a second time before its own writes;
- the connection, its approval cards and every log entry for it are highlighted in the danger
  tone with a `DANGEROUS` badge, and `list_connections` reports `dangerous: true` so an agent
  can be careful too.

## The activity log

The **Activity** section lists the last 200 queries, newest first, from the panel and from
agents: who ran it (`panel`, or the agent id such as `claude`), the connection and its label,
read or write, the outcome (`ok`, `error`, `denied`, `timeout`), the rows returned or changed,
the duration, and whether the person approved it. Select an entry to see the full SQL, the
error, and the rows: the worker keeps the rows of the last 50 queries (capped by **Max rows per
query**), so recent results can be inspected without running them again. Entries persist in the
plugin's storage across restarts; rows do not. **Clear log** forgets both.

## Claude Code and other agents started outside Orca

The `orca-db` server reaches the agents Orca launches. For a Claude Code you start yourself in a
terminal, and on Windows, where Orca cannot run the `sh` launcher, the panel's **Register in
Claude Code** button runs

```sh
claude mcp add --scope user --transport stdio orca-db -- ~/.orca-db-connector/bin/orca-db-mcp
```

which puts the server in Claude Code's own user settings. The launcher's path never changes, so
the registration follows plugin updates; one made by an older version, which named that version's
folder, is replaced when you press the button. A server of the same name that is not this
plugin's is left alone. On Windows the button registers the program and the script directly, so
press it again after an update. The same command is printed for running
by hand when the `claude` CLI is not on the worker's PATH. An open session picks it up after
`/exit` and `claude --continue`.

A waiting write counts against an agent's MCP tool timeout; in Claude Code raise
`MCP_TOOL_TIMEOUT` if your approvals take longer than its default.

## Other agents

Agents started outside Orca can register the same server once. It finds the gateway through the
discovery file, so the registration holds no token. On Windows use `node "<mcp server path>"`
with the path the panel shows under **Agent access**.

```sh
# Codex CLI
codex mcp add orca-db -- ~/.orca-db-connector/bin/orca-db-mcp

# Gemini CLI
gemini mcp add orca-db ~/.orca-db-connector/bin/orca-db-mcp

# Any MCP client that takes a JSON definition
{ "mcpServers": { "orca-db": { "command": "node", "args": ["<mcp server path>"] } } }
```

Anything without MCP can call the gateway directly, with the URL and token from the discovery
file:

```sh
ORCA_DB_GATEWAY_URL=$(jq -r .url ~/.orca-db-connector/gateway.json)
ORCA_DB_GATEWAY_TOKEN=$(jq -r .token ~/.orca-db-connector/gateway.json)
curl -sS -H "Authorization: Bearer $ORCA_DB_GATEWAY_TOKEN" "$ORCA_DB_GATEWAY_URL/connections"
curl -sS -H "Authorization: Bearer $ORCA_DB_GATEWAY_TOKEN" "$ORCA_DB_GATEWAY_URL/connections/<id>/schema"
curl -sS -H "Authorization: Bearer $ORCA_DB_GATEWAY_TOKEN" -H "x-orca-agent: my-script" -H 'content-type: application/json' \
  -d '{"sql":"SELECT * FROM users LIMIT 10","maxRows":10}' "$ORCA_DB_GATEWAY_URL/connections/<id>/query"
```

| Route | Answer |
| --- | --- |
| `GET /health` | `{ ok, version, agentAccess }` (works even when access is off) |
| `GET /connections` | as `list_connections` |
| `GET /connections/<id>/schema` | as `describe_schema` |
| `POST /connections/<id>/query` `{ sql, maxRows? }` | as `run_query`; a write may block until approved |

Errors are `{ error: { code, message } }` with `401` (token), `400` (`invalid_params`), `403`
(`not_permitted`: access off, read-only mode, or a refused write), `504` (`timeout`: nobody
approved in time), `503` (`unavailable`: a driver did not load), `500` (the database's own
error message).

## Security model

- **Loopback only.** The gateway listens on `127.0.0.1` and never on a network interface.
- **One token per worker start**, 256 random bits, compared in constant time. It is kept only in
  the discovery file, mode `0600` in a `0700` folder, and removed when the worker stops. Any
  program running as you can read it, as it can read your other files: the token keeps out other
  users of the machine and web pages, not your own processes.
- **Read-only by default**, enforced twice: `classifySql` refuses anything but reads, then the
  session itself is read-only at the server (`readOnly` for SQLite,
  `default_transaction_read_only` for PostgreSQL, `TRANSACTION READ ONLY` for MySQL).
- **Writes need both** the global `read-write` setting and either the connection's **Always
  allow agent writes** or your approval; dangerous connections always need the approval.
- **Per-connection switch.** A connection with **Expose to agents** off is invisible to the
  gateway, whatever the global setting.
- **No passwords leave the worker.** Agents see connection ids, hosts and user names, never the
  password; the worker reads it from Orca's secrets only to open the session.
- **Row and time caps.** `Max rows per query` bounds every answer (agents may ask for fewer), and
  `Query timeout` is a server-side statement timeout for PostgreSQL and MySQL. SQLite queries run
  synchronously in the worker and have no timeout.
- **Everything is logged**, including refusals and errors, with the agent's name when it gave one.
  The name comes from the agent's own environment, so it is informative, not authenticated.

## Limits and notes

- The worker always runs on the desktop. An agent in an SSH workspace, a WSL distro or on a paired
  machine cannot reach its loopback gateway or run the launcher, so `orca-db` works for agents on
  this machine; leave it off for remote workspaces in Settings → MCP servers.
- A worker restart (a save while developing, **Restart** on the plugin row) changes the port and
  token and drops waiting approvals and logged rows. The MCP server re-reads the discovery file,
  so agents keep working without a restart.
- The `sh` launcher needs macOS or Linux. On Windows, register the server by hand as above.
- Browser clients (`orca serve`) have no plugin workers; the gateway exists only in the desktop app.
