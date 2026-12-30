# Fort Conquerors tournaments

Mounts POST /tournaments/{join,status,ready,report,leave} using existing account sessions, Firebase Admin SDK, and private fc_arena seats. Existing ArenaMatchRoom.ts is unchanged. Tournament registration is opt-in via RexoGame's version-1 app config (features.tournaments=true). New registration fails closed if the config fetch fails. All participants check in for each round. State advances on requests; no separate scheduler is required for this MVP. Active state is persisted in tournaments/v1; direct Firebase client access must be denied.

See game repo docs/TOURNAMENTS.md for deployment, reward tiers, and manual QA. Rewards are idempotent account support grants (pgGrants/<account owner>/cup_<cup id>). The relay still accepts client battle events: the bracket uses matching reports or explicit surrender, not independent authoritative simulation. Unresolved or inconsistent reports cancel the tournament. The implementation is designed for current single server deployment; test Firebase persistence and live seat reservation with multiple clients before enabling in production.

Run `node --test packages/example/scripts/tournament.test.ts` from the repo root with Node 24, or the package's tsx runner.

Modes: Quick 4/8, scheduled 16/32/64 (daily 12:00/18:00 UTC and weekly Sunday 16:00 UTC; registration opens 15 minutes before; only full balanced cohorts start), private 4/8/16 by code with no currency or rank. All use existing relay seats and locked squads. Tests: `tsx --test scripts/tournament*.test.ts`.
