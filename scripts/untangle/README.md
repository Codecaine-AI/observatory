Run `python3 scripts/untangle/preflight.py` from a checkout with its dependencies linked. Compare stdout from two revisions with `diff -u`. Use `--check` to audit environment reads alone.

The capture uses Elysia's registered GET and ALL routes in local and server mode. Each line records a route, request, status, content type and body. It repeats the reads before and after seeding the project and Archon trace databases. The same app instances read before and after seeding. The two databases contain different blob and turn-context text. A fresh local app then reads invalid SQLite files at both kernel roots. It records ten error responses and the handlers write their diagnostics to stderr. The subprocess uses a private directory, no environment files, no listener and no harness commands.

## Fixture limits

| Read | Captured result and limit |
| --- | --- |
| Engine run detail and call detail | The Archon home has no workflow run database. The synthetic ClickHouse transport returns zero rows. The run detail yields 404. Call detail yields 501 locally and 404 in server mode. |
| Session tree, call content, call messages, workflow source | Each returns 404. The fixture has no Session, gateway call or captured workflow source. |
| Session lists, node calls, orphans, unlinked calls, run-to-Session link, status, workflows and tokens | The handlers receive an empty ClickHouse result. Populated ClickHouse results are outside this capture. |
| Kernel proxy | One catalog read records the offline 503. A live catalog, upstream prompt editing and streaming events need a harness. |
| Launcher logs | The fixture has no managed process. Its logs are empty. Launch and stop are writes. |

The repository exposes no MCP read tools. The capture reads HTTP responses in process.
