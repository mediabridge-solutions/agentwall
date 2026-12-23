import pg from 'pg';
import { readFileSync } from 'node:fs';
import { createWardenModel } from './model.js';
import { step, summarize } from './queue.js';
import { setTimeout as sleep } from 'node:timers/promises';

const env = process.env;
const mode = env.WARDEN_MODE ?? 'shadow';
if (!['shadow','enforce','off'].includes(mode)) throw Error('Invalid WARDEN_MODE');
if (mode === 'off') process.exit(0);
const modelName = env.WARDEN_MODEL || 'gpt-6-luna';
const dailyCalls = Number(env.WARDEN_DAILY_CALLS ?? 50);
if (!Number.isSafeInteger(dailyCalls) || dailyCalls < 0 || dailyCalls > 10000) throw Error('Invalid daily call limit');
const apiKey = env.WARDEN_KEY_FILE ? readFileSync(env.WARDEN_KEY_FILE,'utf8').trim() : env.OPENAI_API_KEY;
const model = apiKey && dailyCalls ? createWardenModel({apiKey,model:modelName,timeoutMs:60000}) : null;
const options = { mode, model, modelName, dailyCalls, batchSize:8, batchWait:600 };
const connectionString = env.WARDEN_DATABASE_URL || env.DATABASE_URL;
if (!connectionString) throw Error('Missing worker database connection');
const pool = new pg.Pool({ connectionString, max:2, connectionTimeoutMillis:5000, statement_timeout:10000 });
let stopping = false;
for (const signal of ['SIGINT','SIGTERM']) process.once(signal, () => { stopping = true; });
pool.on('error', () => console.error('Worker connection interrupted'));
try {
  const {rows:[role]} = await pool.query(`SELECT has_table_privilege('messages','UPDATE') OR
    has_table_privilege('messages','SELECT') OR has_table_privilege('requests','SELECT') AS privileged`);
  if (role.privileged) throw Error('Refusing privileged database role. Use the dedicated Warden login.');
  console.log(JSON.stringify({mode, model:model ? modelName : 'rules only', dailyCalls}));
  let nextSummary = 0;
  while (!stopping) {
    try {
      if (await step(pool, options)) continue;
      if (model && Date.now() >= nextSummary) {
        nextSummary = Date.now()+60000;
        await summarize(pool,options);
      }
      if (process.argv.includes('--once')) break;
      await sleep(3000);
    } catch (error) {
      console.error('Warden job error', /^[A-Z0-9]{5}$/.test(error.code) ? error.code : 'inference or processing failure');
      if (process.argv.includes('--once')) { process.exitCode=1; break; }
      await sleep(5000);
    }
  }
} finally { await pool.end(); }
