import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts');
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

type Run = { code: number | null; out: string; err: string };

/** Runs the CLI the way an agent's shell would: no TTY, stdin piped (empty unless `input` is given). */
function cli(db: string, args: string[], opts: { input?: string; env?: Record<string, string> } = {}): Run {
  const r = spawnSync(process.execPath, ['--no-warnings', CLI, ...args], {
    input: opts.input ?? '',
    encoding: 'utf8',
    env: { ...process.env, PAYWINGS_DB: db, PAYWINGS_AGENT_KEY: '', ...opts.env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function sandbox() {
  const db = join(mkdtempSync(join(tmpdir(), 'paywings-cli-')), 'sandbox.db');
  const init = cli(db, ['init']);
  assert.equal(init.code, 0, init.err);
  const ownerKey = init.out.match(/pw_owner_[\w-]+/)?.[0];
  const agentKey = init.out.match(/pw_test_[\w-]+/)?.[0];
  assert.ok(ownerKey && agentKey, 'init prints both keys');
  return { db, ownerKey, agentKey };
}

const pay = (amount: string, id: string) => [
  'pay', '--amount', amount, '--rail', 'card', '--merchant', 'X', '--domain', 'x.io',
  '--category', 'software', '--reason', 'teste automatizado', '--idempotency-key', id,
];

test('--version prints the package version', () => {
  const db = join(mkdtempSync(join(tmpdir(), 'paywings-cli-')), 'sandbox.db');
  assert.equal(cli(db, ['--version']).out.trim(), pkg.version);
  assert.equal(cli(db, ['-v']).out.trim(), pkg.version);
});

test('an agent with only its own key cannot raise its limits or top up', () => {
  const { db, agentKey } = sandbox();
  const env = { PAYWINGS_AGENT_KEY: agentKey };
  for (const args of [
    ['agents', 'policy', 'demo', '--per-tx', '99999', '--approve-above', '99999'],
    ['topup', 'demo', '50000'],
    ['agents', 'create', 'evil', '--balance', '1000'],
    ['agents', 'unfreeze', 'demo'],
    ['reject', 'pay_x'],
  ]) {
    const r = cli(db, args, { env });
    assert.equal(r.code, 1, `${args.join(' ')} should fail`);
    assert.match(r.err, /owner key|pay_x/i);
  }
  // The attack from the gap analysis: R$ 900 to an unknown domain must not execute.
  const r = cli(db, pay('900', 'attack-1'), { env });
  assert.equal(JSON.parse(r.out).status, 'denied');
});

test('a wrong owner key is refused', () => {
  const { db } = sandbox();
  const r = cli(db, ['topup', 'demo', '10'], { input: 'pw_owner_guess\n' });
  assert.equal(r.code, 1);
  assert.match(r.err, /Invalid owner key/);
});

test('the owner key piped on stdin authorizes owner commands', () => {
  const { db, ownerKey } = sandbox();
  const r = cli(db, ['topup', 'demo', '10'], { input: `${ownerKey}\n` });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /R\$ 510,00/);
  const policy = cli(db, ['agents', 'policy', 'demo', '--per-tx', '300'], { input: `${ownerKey}\n` });
  assert.equal(policy.code, 0, policy.err);
  assert.equal(JSON.parse(policy.out.slice(policy.out.indexOf('{'))).maxPerTxCents, 300_00);
});

test('freeze needs no key, unfreeze does', () => {
  const { db, ownerKey, agentKey } = sandbox();
  assert.equal(cli(db, ['agents', 'freeze', 'demo']).code, 0);
  assert.equal(JSON.parse(cli(db, pay('10', 'frozen-1'), { env: { PAYWINGS_AGENT_KEY: agentKey } }).out).status, 'denied');
  assert.equal(cli(db, ['agents', 'unfreeze', 'demo']).code, 1);
  assert.equal(cli(db, ['agents', 'unfreeze', 'demo'], { input: `${ownerKey}\n` }).code, 0);
});

test('approve still requires an interactive terminal', () => {
  const { db, ownerKey, agentKey } = sandbox();
  const pending = JSON.parse(cli(db, pay('60', 'pending-1'), { env: { PAYWINGS_AGENT_KEY: agentKey } }).out);
  assert.equal(pending.status, 'pending_approval');
  const r = cli(db, ['approve', pending.id], { input: `${ownerKey}\n60,00\n` });
  assert.equal(r.code, 1);
  assert.match(r.err, /interactive terminal/);
});

test('owner setup only works once', () => {
  const { db } = sandbox();
  const r = cli(db, ['owner', 'setup']);
  assert.equal(r.code, 1);
  assert.match(r.err, /already has an owner key/);
});

test('two processes racing for the last of the balance never overspend', async () => {
  const { db, ownerKey, agentKey } = sandbox();
  // Leave R$ 30: each process asks for R$ 20, so at most one can succeed.
  assert.equal(cli(db, ['agents', 'policy', 'demo', '--approve-above', '200'], { input: `${ownerKey}\n` }).code, 0);
  for (const [i, amount] of ['200', '200', '70'].entries()) {
    assert.equal(JSON.parse(cli(db, pay(amount, `drain-${i}`), { env: { PAYWINGS_AGENT_KEY: agentKey } }).out).status, 'executed');
  }
  const run = (id: string) =>
    new Promise<string>((resolve) => {
      const child = spawn(process.execPath, ['--no-warnings', CLI, ...pay('20', id)], {
        env: { ...process.env, PAYWINGS_DB: db, PAYWINGS_AGENT_KEY: agentKey },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.on('close', () => resolve(JSON.parse(out).status));
    });
  const statuses = await Promise.all([run('race-a'), run('race-b')]);
  assert.deepEqual(statuses.sort(), ['denied', 'executed']);
});

test('no command and --help print the help text', () => {
  const db = join(mkdtempSync(join(tmpdir(), 'paywings-cli-')), 'sandbox.db');
  for (const args of [[], ['--help'], ['-h']]) {
    const r = cli(db, args);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /sandbox de pagamentos/);
  }
});

test('pix-code builds a BR Code and reports missing arguments', () => {
  const db = join(mkdtempSync(join(tmpdir(), 'paywings-cli-')), 'sandbox.db');
  const r = cli(db, ['pix-code', '--key', 'loja@exemplo.com', '--name', 'Loja', '--city', 'Sao Paulo', '--amount', '35,90']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out.trim(), /^000201.*6304[0-9A-F]{4}$/);
  const missing = cli(db, ['pix-code', '--key', 'loja@exemplo.com']);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /Missing --name/);
});

test('an invalid amount is reported as an error, not a crash', () => {
  const db = join(mkdtempSync(join(tmpdir(), 'paywings-cli-')), 'sandbox.db');
  const r = cli(db, ['pix-code', '--key', 'k', '--name', 'n', '--city', 'c', '--amount', 'abc']);
  assert.equal(r.code, 1);
  assert.match(r.err, /^erro: /);
});

test('init refuses to run twice', () => {
  const { db } = sandbox();
  const r = cli(db, ['init']);
  assert.equal(r.code, 1);
  assert.match(r.err, /already exists/);
});

test('unknown commands and subcommands are refused', () => {
  const { db, ownerKey } = sandbox();
  for (const [args, input] of [
    [['nope'], ''],
    [['owner', 'reset'], ''],
    [['agents', 'rename', 'demo'], `${ownerKey}\n`],
  ] as const) {
    const r = cli(db, [...args], { input });
    assert.equal(r.code, 1, `${args.join(' ')} should fail`);
    assert.match(r.err, /Unknown/);
  }
  const noName = cli(db, ['agents', 'create']);
  assert.equal(noName.code, 1);
  assert.match(noName.err, /Missing <nome>/);
});

test('agents create applies every limit flag and agents list shows it', () => {
  const { db, ownerKey } = sandbox();
  const r = cli(
    db,
    [
      'agents', 'create', 'compras', '--balance', '100', '--per-tx', '40', '--monthly', '300', '--approve-above', '20',
      '--per-hour', '3', '--merchants', 'a.com, b.com', '--rails', 'card', '--block', 'gambling,crypto',
    ],
    { input: `${ownerKey}\n` },
  );
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Agente "compras" criado/);
  assert.match(r.out, /pw_test_[\w-]+/);
  const policy = cli(db, ['agents', 'policy', 'compras'], { input: `${ownerKey}\n` });
  const p = JSON.parse(policy.out.slice(policy.out.indexOf('{')));
  assert.equal(p.maxPerTxCents, 40_00);
  assert.equal(p.monthlyLimitCents, 300_00);
  assert.equal(p.approvalAboveCents, 20_00);
  assert.equal(p.maxTxPerHour, 3);
  assert.deepEqual(p.allowedMerchants, ['a.com', 'b.com']);
  assert.deepEqual(p.allowedRails, ['card']);
  assert.deepEqual(p.blockedCategories, ['gambling', 'crypto']);
  const list = cli(db, ['agents', 'list']);
  assert.equal(list.code, 0, list.err);
  assert.match(list.out, /compras .*R\$ 100,00.*lojistas: a\.com, b\.com/);
  assert.match(cli(db, ['agents']).out, /demo .*lojistas: qualquer/);
});

test('status, pending, reject and payments work end to end', () => {
  const { db, ownerKey, agentKey } = sandbox();
  const env = { PAYWINGS_AGENT_KEY: agentKey };
  assert.match(cli(db, ['pending']).out, /Nenhum pagamento/);

  const executed = JSON.parse(cli(db, pay('10', 'small-1'), { env }).out);
  assert.equal(executed.status, 'executed');
  const status = cli(db, ['status', executed.id], { env });
  assert.equal(status.code, 0, status.err);
  assert.equal(JSON.parse(status.out).id, executed.id);

  const pending = JSON.parse(cli(db, pay('60', 'big-1'), { env }).out);
  assert.equal(pending.status, 'pending_approval');
  const listed = cli(db, ['pending']);
  assert.match(listed.out, new RegExp(`${pending.id}\\s+demo`));
  assert.match(listed.out, /teste automatizado/);

  const missing = cli(db, ['approve', 'pay_does_not_exist']);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /not pending approval/);

  const rejected = cli(db, ['reject', pending.id, '--note', 'caro demais'], { input: `${ownerKey}\n` });
  assert.equal(rejected.code, 0, rejected.err);
  assert.match(rejected.out, new RegExp(`Rejeitado: ${pending.id}`));
  assert.match(cli(db, ['pending']).out, /Nenhum pagamento/);

  const payments = cli(db, ['payments', '--agent', 'demo', '--limit', '1']);
  assert.equal(payments.code, 0, payments.err);
  assert.equal(payments.out.trim().split('\n').length, 1);
  assert.match(cli(db, ['payments']).out, new RegExp(executed.id));
});

test('audit verify and audit log read the audit chain', () => {
  const { db } = sandbox();
  const verify = cli(db, ['audit', 'verify']);
  assert.equal(verify.code, 0, verify.err);
  assert.match(verify.out, /Cadeia íntegra: \d+ registros/);
  const log = cli(db, ['audit', 'log', '--limit', '2']);
  assert.equal(log.code, 0, log.err);
  const lines = log.out.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^#\d+ /);
});

test('mcp fails fast without a valid agent key', () => {
  const { db } = sandbox();
  const r = cli(db, ['mcp']);
  assert.equal(r.code, 1);
  assert.match(r.err, /agent key/i);
});

test('audit verify flags a tampered audit chain', () => {
  const { db } = sandbox();
  const conn = new DatabaseSync(db);
  conn.prepare("UPDATE audit SET body = body || ' ' WHERE seq = (SELECT MIN(seq) FROM audit)").run();
  conn.close();
  const r = cli(db, ['audit', 'verify']);
  assert.equal(r.code, 2);
  assert.match(r.out, /ADULTERADA no registro #\d+/);
});
