# 2026-09-15: Fixes from a production move (#98, #100)

Deploy now stops before provisioning when `.env` lacks keys compose requires.
A `-confirm` flag gates production. Restore runs `ANALYZE`.

**Why:** a deploy provisioned a server and moved DNS before compose refused to
start, five minutes into an outage. After a restore every table's live-row
count read zero until analyzed, which looked like data loss.
