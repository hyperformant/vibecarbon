#!/usr/bin/env node
/**
 * carbon-autoscaler entry point. Serves cluster-autoscaler's `externalgrpc`
 * `CloudProvider` contract (src/autoscaler/protos/externalgrpc.proto) plus
 * a loopback HTTP health endpoint for the kubelet's probes, driven by this
 * repo's provider registry (../lib/providers). See
 * the m2-carbon-autoscaler plan Task 5 and
 * .superpowers/sdd/m2-dossier-externalgrpc.md for the wire contract and the
 * 5s-per-call deadline this service must respect.
 *
 * Deployed as a sidecar container in the cluster-autoscaler Deployment,
 * bound to plaintext loopback (127.0.0.1:8086 by default) — see the
 * dossier's §2/§8 for why plaintext-on-loopback is the sanctioned
 * same-pod transport (no client cert management needed; nothing outside
 * the pod's network namespace can reach it).
 */

import { realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import grpc from '@grpc/grpc-js';
import { getProvider } from '../lib/providers/index.js';
import { ConfigWatcher } from './config.js';
import { GroupManager } from './groups.js';
import { loadExternalGrpcDefinition } from './proto.js';
import { buildHandlers } from './service.js';

const DEFAULT_CONFIG_PATH = '/config/config.json';
const DEFAULT_BIND = '127.0.0.1:8086';

// The kubelet's probes dial this port on the node's loopback (httpGet with
// host 127.0.0.1 in k8s/base/cluster-autoscaler/deployment.yaml; the pod is
// hostNetwork). Loopback only, like the gRPC port.
const DEFAULT_HEALTH_PORT = 8087;

/**
 * Starts the carbon-autoscaler gRPC server and resolves once it's bound.
 * Exported (rather than only run as an import-time side effect) so tests
 * can drive a real in-process instance without spawning a child process —
 * see the CLI-entry guard at the bottom of this file for the actual
 * process entry point, which is the only caller that omits `provider`.
 *
 * `provider` is an escape hatch for tests: when omitted (the production
 * path), the provider instance is built from the config's own `provider`
 * field via `getProvider(config.provider, token)`, exactly once at
 * startup — it does NOT get rebuilt on a config reload (Refresh only
 * rebuilds the GroupManager; see service.js's config-reload rule). When
 * supplied, it's used as-is, letting tests inject a mock provider instead
 * of making real cloud API calls.
 */
export async function startServer({
  configPath,
  token,
  bind,
  healthPort = DEFAULT_HEALTH_PORT,
  log = console.error,
  provider,
} = {}) {
  const resolvedConfigPath =
    configPath ?? process.env.CARBON_AUTOSCALER_CONFIG ?? DEFAULT_CONFIG_PATH;
  const resolvedToken = token ?? process.env.PROVIDER_API_TOKEN;
  const resolvedBind = bind ?? process.env.CARBON_AUTOSCALER_BIND ?? DEFAULT_BIND;

  if (!resolvedToken) {
    throw new Error(
      'carbon-autoscaler: PROVIDER_API_TOKEN is required (set the env var, or the Secret key ' +
        'that populates it, before starting the service)',
    );
  }

  const configWatcher = new ConfigWatcher(resolvedConfigPath);
  const resolvedProvider =
    provider ?? getProvider(configWatcher.currentSync().provider, resolvedToken);

  const getGroupManager = (config) =>
    new GroupManager({
      config,
      provider: resolvedProvider,
      providerIdPrefix: config.providerIdPrefix,
      log,
    });

  const handlers = buildHandlers({
    getGroupManager,
    configWatcher,
    provider: resolvedProvider,
    log,
  });

  // Ready (/readyz) only once the first Refresh RPC has completed
  // successfully. Wrapping the returned Refresh handler
  // (rather than threading a health-status callback through
  // buildHandlers) keeps service.js focused purely on RPC semantics —
  // "when is this service healthy" is a server.js/deployment concern.
  let serving = false;
  const innerRefresh = handlers.Refresh;
  handlers.Refresh = (call, callback) => {
    innerRefresh(call, (err, response) => {
      if (!err) serving = true;
      callback(err, response);
    });
  };

  const server = new grpc.Server();

  const { CloudProvider } = loadExternalGrpcDefinition();
  server.addService(CloudProvider.service, handlers);

  const port = await new Promise((resolve, reject) => {
    server.bindAsync(resolvedBind, grpc.ServerCredentials.createInsecure(), (err, boundPort) => {
      if (err) reject(err);
      else resolve(boundPort);
    });
  });

  // Health over HTTP, so a probe costs the kubelet one request and this
  // process nothing to spawn. It listens only once gRPC is bound: any answer
  // means the process is serving (startup and liveness, /healthz), and
  // /readyz answers 200 only after the first Refresh.
  const health = createServer((req, res) => {
    res.writeHead(req.url === '/readyz' && !serving ? 503 : 200).end();
  });
  const boundHealthPort = await new Promise((resolve, reject) => {
    health.once('error', reject);
    health.listen(healthPort, '127.0.0.1', () => resolve(health.address().port));
  });

  return {
    server,
    port,
    healthPort: boundHealthPort,
    stop: () =>
      new Promise((resolve) => {
        health.close();
        health.closeAllConnections();
        server.tryShutdown(() => resolve());
      }),
  };
}

// Only run when executed directly (not when imported by tests) — same
// realpathSync-symlink-resolving idiom as src/cli.js's entry guard.
const isEntryPoint = (() => {
  try {
    return (
      process.argv[1] &&
      realpathSync(new URL(import.meta.url).pathname) === realpathSync(process.argv[1])
    );
  } catch {
    return false;
  }
})();

if (isEntryPoint) {
  startServer()
    .then(({ port, stop }) => {
      console.error(`[carbon-autoscaler] listening on 127.0.0.1:${port}`);

      const shutdown = (signal) => {
        console.error(`[carbon-autoscaler] received ${signal}, shutting down`);
        stop().then(() => process.exit(0));
      };
      for (const signal of ['SIGTERM', 'SIGINT']) {
        process.on(signal, () => shutdown(signal));
      }
    })
    .catch((err) => {
      console.error(`[carbon-autoscaler] failed to start: ${err.message}`);
      process.exit(1);
    });
}
