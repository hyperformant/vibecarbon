# Redis Integration Guide

Redis is an in-memory data store available to your app for caching, queues, and
pub/sub messaging.

## What the template uses Redis for (out of the box)

Exactly one thing: **shared rate limiting**. The app's rate-limit store
(`src/server/lib/rate-limiter.ts`) uses Redis when `REDIS_URL` is set, so every
copy of the app counts against the same limit. On k8s and k8s-ha, which run 2
to 10 copies, Redis is built in (`k8s/base/redis/`) and needs no `add`. This
add-on brings Redis to compose and local dev, where the one app copy already
counts its limits exactly in memory. There is no
query or object cache in the shipped template, and sessions do not live
here: Better Auth keeps them in Postgres, and the app reads each one from
the database on every request. Everything beyond rate limiting is yours to
build on the connection below.

## Connection Details

- **URL**: `REDIS_URL` (`redis://:<password>@redis:6379`), wired into the app
  container by the add-on overlay (compose) and the `carbon8-app-secrets`
  Secret (every k8s deploy); this is the variable your code should read
- **Host**: `redis` (internal) / `localhost` (external, dev only)
- **Port**: `6379`
- **Password**: See `REDIS_PASSWORD` in `.env.local` (keep it URL-safe — it is
  embedded in `REDIS_URL`)

## Usage in Your Application

### Server-Side Integration

`ioredis` is already a dependency (the rate limiter uses it). Create
`src/server/lib/redis.ts`:

```typescript
import Redis from 'ioredis';
import { env } from './env';

export const redis = new Redis(env.REDIS_URL ?? 'redis://localhost:6379', {
});

// Connection event handlers
redis.on('connect', () => console.log('Redis connected'));
redis.on('error', (err) => console.error('Redis error:', err));
```

### Caching Example

```typescript
import { redis } from './lib/redis';

// Cache a value for 1 hour
await redis.setex('user:123', 3600, JSON.stringify(userData));

// Retrieve cached value
const cached = await redis.get('user:123');
if (cached) {
  return JSON.parse(cached);
}
```

### Sessions stay in Postgres

Don't move sign-in sessions here. Better Auth stores them in the `session`
table, and the session middleware reads them from the database on every
request, which is what makes sign-out, revocation and bans take effect at
once. Use Redis for state you can afford to lose: caches, counters, job
queues.

### Rate Limiting

```typescript
import { redis } from './lib/redis';

async function rateLimit(key: string, limit: number, windowSecs: number): Promise<boolean> {
  const current = await redis.incr(key);
  if (current === 1) {
    await redis.expire(key, windowSecs);
  }
  return current <= limit;
}

// Usage: 100 requests per minute per IP
const allowed = await rateLimit(`ratelimit:${ip}`, 100, 60);
```

### Pub/Sub Example

```typescript
import Redis from 'ioredis';

const subscriber = new Redis({ /* config */ });
const publisher = new Redis({ /* config */ });

// Subscribe to channel
subscriber.subscribe('notifications', (err, count) => {
  console.log(`Subscribed to ${count} channels`);
});

subscriber.on('message', (channel, message) => {
  console.log(`Received ${message} from ${channel}`);
});

// Publish message
await publisher.publish('notifications', JSON.stringify({ type: 'alert', data: '...' }));
```

## Environment Variables

Nothing to add by hand: `carbon8 create` writes `REDIS_PASSWORD` (generated,
URL-safe) and `carbon8 add redis` sets `REDIS_ENABLED=true`.

`REDIS_URL` is built from the password at deploy time (the compose overlay's
env, or `carbon8-app-secrets` on k8s); read it via `env.REDIS_URL` in server
code.

On k8s the built-in Redis keeps nothing on disk: a restart empties it. It
holds at most 384 MB, then drops the least recently used keys, so keep only
data there that you can lose.

## Docker Commands

```bash
# View Redis logs
pnpm docker:logs redis

# Connect to Redis CLI
docker exec -it {{PROJECT_NAME}}-redis redis-cli -a $REDIS_PASSWORD

# Monitor Redis commands in real-time
docker exec -it {{PROJECT_NAME}}-redis redis-cli -a $REDIS_PASSWORD MONITOR
```

## Performance Tips

1. **Use pipelining** for multiple commands:
   ```typescript
   const pipeline = redis.pipeline();
   pipeline.get('key1');
   pipeline.get('key2');
   const results = await pipeline.exec();
   ```

2. **Set appropriate TTLs** to prevent memory bloat

3. **Use Redis data structures** (hashes, sets, sorted sets) instead of serialized JSON when possible

4. **Monitor memory usage**:
   ```bash
   redis-cli -a $REDIS_PASSWORD INFO memory
   ```
