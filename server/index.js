import { loadConfig } from './config.js';
import { createApp } from './app.js';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`DisasterEvac needs Node.js 22.13 or newer (built-in SQLite). You have ${process.versions.node}.`);
  process.exit(1);
}

const config = loadConfig();
const app = createApp(config);
const addr = await app.start();
const shown = addr.address === '0.0.0.0' || addr.address === '::' ? 'localhost' : addr.address;

console.log(`\n  DisasterEvac running at http://${shown}:${addr.port}`);
console.log(`  Database: ${config.dbFile}`);
if (app.usingGeneratedKey) {
  console.log(`  Dispatcher API key (generated, saved in the database): ${app.dispatchKey}`);
  console.log('  Set DISPATCH_API_KEY in .env to choose your own.');
}
console.log('');

let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    console.log('\nShutting down…');
    await app.close();
    process.exit(0);
  });
}
