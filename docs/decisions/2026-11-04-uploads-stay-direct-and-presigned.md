# 2026-11-04: Uploads stay direct and presigned

The browser uploads straight to object storage with a signed URL and a bucket
CORS rule.

**Do not undo:** do not proxy uploads through the app for one provider. Any
other upload path must work the same in all modes.
