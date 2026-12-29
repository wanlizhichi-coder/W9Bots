# MEMORY.md — Chief of Staff Working Memory (Template)

> Copy to `MEMORY.md` (gitignored) on your authoritative host. Sync scripts will never overwrite an existing `MEMORY.md`.

## Active Focus

- **Multi-machine health**: Watch `peer_environment_links` expiration (< 7 days remaining triggers alert).
- **Zero-token probes**: Periodic `ops-check.sh` and `http-probe.sh` writing snapshots to `state/latest/*.json`.

## Active Bot Roster

| Bot Name       | Role          | Host   | Home Thread ID | Notes               |
| -------------- | ------------- | ------ | -------------- | ------------------- |
| Chief of Staff | Fleet Manager | Server | `<thread-id>`  | Primary coordinator |

## Long-Term Decisions

- （Record durable user preferences and architecture decisions here; keep under 150 lines.）

## Open Follow-Ups

- （Clean up once resolved.）
