// Runs inside the app image (test.yml, App Image job). A process that logs
// through the image's pino to a closed stdout must still exit: at a server
// shutdown the reader of the app's stdout can be gone before the app is.
const { spawn } = require('node:child_process');

const CHILD = `
const logger = require('pino')();
setTimeout(() => {
  logger.info('one'); logger.info('two'); logger.info('three');
  process.exit(0);
}, 200);
`;

const child = spawn(process.execPath, ['-e', CHILD], { stdio: ['ignore', 'pipe', 'ignore'] });
child.stdout.destroy();
const timer = setTimeout(() => {
  child.kill('SIGKILL');
  console.error('FAIL: the logger held the exit for 5 s after its stdout closed');
  process.exit(1);
}, 5000);
child.on('exit', (code) => {
  clearTimeout(timer);
  console.error(`the logging process exited with code ${code}`);
  process.exit(code === 0 ? 0 : 1);
});
