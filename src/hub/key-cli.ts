import { ClientsService } from './clients.service.js';
import { Db } from './db.js';

const [cmd, name, ...rest] = process.argv.slice(2);
const db = new Db();
const clients = new ClientsService(db);

try {
  if (cmd === 'client' && name) {
    const i = rest.indexOf('--priority-cap');
    const cap = i >= 0 ? Number(rest[i + 1]) : undefined;
    if (cap !== undefined && !Number.isInteger(cap)) throw new Error('--priority-cap needs an integer');
    console.log(`key for ${name} (shown once): ${clients.create(name, cap)}`);
  } else if (cmd === 'list') {
    for (const c of clients.list()) console.log(`${c.name}\tpriority_cap=${c.priority_cap}\tcreated ${c.created_at}`);
  } else if (cmd === 'revoke' && name) {
    if (!clients.revoke(name)) throw new Error(`no client named ${name}`);
    console.log(`revoked ${name}`);
  } else {
    throw new Error('usage: key client <name> [--priority-cap n] | key list | key revoke <name>');
  }
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  db.close();
}
