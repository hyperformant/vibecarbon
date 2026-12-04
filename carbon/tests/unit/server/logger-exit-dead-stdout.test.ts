import { spawn } from 'node:child_process';
import { expect, it } from 'vitest';

// A server shutdown can stop whatever reads the app's stdout before the app
// exits. The logger then flushes to a closed pipe on exit and must give up: a
// retry there blocks the exit, and the server waits out its kill timeout.
const CHILD = `
const logger = require('pino')();
setTimeout(() => {
  logger.info('one'); logger.info('two'); logger.info('three');
  process.exit(0);
}, 200);
`;

it('the app logger lets the process exit when the stdout reader is gone', async () => {
  // The child inherits the working directory, the project root, and finds pino there.
  const child = spawn(process.execPath, ['-e', CHILD], { stdio: ['ignore', 'pipe', 'ignore'] });
  child.stdout.destroy();
  const outcome = await new Promise<number | null | 'still running'>((done) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done('still running');
    }, 5000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      done(code);
    });
  });
  expect(outcome).toBe(0);
}, 10_000);
