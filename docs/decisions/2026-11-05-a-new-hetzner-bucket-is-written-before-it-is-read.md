# 2026-11-05: A new Hetzner bucket is written before it is read (#352, #360)

The bucket's CORS rule is written before anything reads the bucket.

**Why:** reading or listing a Hetzner bucket right after creating it starts a
window in which requests fail at random for about nine minutes. Writing the
rule first gave about 700 clean requests in a row.

**Do not undo:** do not probe a new bucket to prove it is ready. The probe
causes the fault.
