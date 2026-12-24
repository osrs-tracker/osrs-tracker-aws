# osrs-tracker_queue-players

Runs every hour (EventBridge `Hourly`). Works out the scraping offset for that hour (-12 to +11 hours from UTC
midnight), scans the DynamoDB table `SUBSCRIPTIONS_TABLE` for every player whose `scrapingOffsets` contain it, and
invokes process-players (`PROCESS_PLAYERS_FUNCTION`) asynchronously with their usernames, one event of
`PLAYERS_PER_EVENT` usernames at a time: `{ usernames, scrapingOffset, table? }`. Each event holds one hiscore table's
players, from the subscription's `table` (set only for Hardcore Worlds characters, `hiscore_oldschool_hardcore_mains`;
left out for the main table).

When something goes wrong:

- **It throws**, so Lambda retries the run 1 and then 2 minutes later, only while nothing is queued: the table scan
  failed, Lambda accepted none of the events, or the table is empty and Discord didn't take the alert about it. A retry
  gets the same event, so it queues the same hour. The errors alarm reports the first failure, also when a retry
  recovers.
- **Some events refused**: the others are queued, so it doesn't throw, since a retry would queue those twice. The number
  refused is reported on Discord; when Discord doesn't take that alert, it's only logged.
- **Empty table**: nothing is queued, which is reported on Discord.

A request to AWS that takes over 5 s fails and is tried once more: a stalled one could otherwise hold the run until its
30 s timeout, which Lambda would retry with events already queued.

The table is a copy of MongoDB's `players.scrapingOffsets`, written only by osrs-tracker-api's ingester every 15
minutes, so scraping goes on while MongoDB is unreachable. queue-players only reads it and has no database access.

Environment (validated at cold start by `src/env.ts` with `lambda/shared/src/env.ts`, which names any missing or invalid
variable): `PLAYERS_PER_EVENT`, `PROCESS_PLAYERS_FUNCTION`, `SUBSCRIPTIONS_TABLE`, `WEBHOOK_URL`. Optional: `DRY_RUN`.

Run it locally without writing anything: copy `.env.example` to `.env`, fill it in, then
`AWS_PROFILE=<profile> npm run invoke:dry` (optionally `-- 2026-10-02T18:00:00Z` for another hour). See the
[root README](../../README.md) and osrs-tracker-api's
[DATA-MODEL.md](https://github.com/osrs-tracker/osrs-tracker-api/blob/main/DATA-MODEL.md) for how it fits with the other
jobs and the API.
