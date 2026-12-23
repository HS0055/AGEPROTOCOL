import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentSign, verifyReceipt } from '@ageprotocol/receipts';
import { createIdentity, readIdentity } from '../src/identity.ts';
import { buildCore, runEmit, type EmitIo } from '../src/emit.ts';
import { chainHead, chainPath, previousOf, readChain, walkChains, type Found } from '../src/chain.ts';
import { runLog } from '../src/log.ts';
import { runVerify, type VerifyIo } from '../src/verify.ts';

const COMMIT = '8fa72c1e5b9d4a3f2e1c0b9a8d7f6e5c4b3a2918';
const PARENT = '1111111111111111111111111111111111111111';
const OBJECT = `tree aaaa\nparent ${PARENT}\nauthor A <a@example.com> 1757000000 +0000\ncommitter A <a@example.com> 1757000000 +0000\n\nFix the auth bug\n`;

// Enough git to emit one commit. Every call yields, as real git does, so two
// emits started together really do interleave.
function fakeIo(seconds = 0) {
  const out: string[] = [];
  const err: string[] = [];
  const files: Record<string, string> = {};
  const io: EmitIo = {
    git: async (args) => {
      await new Promise((resolve) => setImmediate(resolve));
      const rest = args.slice(2);
      const [command] = rest;
      if (command === 'rev-parse') return rest.includes('--verify') ? `${PARENT}\n` : `${COMMIT}\n`;
      if (command === 'show' && rest.includes('-s')) return '2026-09-09T10:00:00Z\n2026-09-09T10:00:00Z\nFix the auth bug\n';
      if (command === 'cat-file') return OBJECT;
      if (command === 'show') return '1\t1\tsrc/auth.ts\n';
      if (command === 'remote') return 'https://example.com/demo.git\n';
      throw new Error(`unstubbed git: ${args.join(' ')}`);
    },
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    writeFile: async (path, text) => {
      if (path.startsWith('/nope/')) throw new Error('ENOENT: no such directory');
      files[path] = text;
    },
    // Distinct seconds keep the order of receipts in a test unambiguous.
    now: () => new Date(Date.UTC(2026, 8, 9, 12, 0, seconds)),
  };
  return { io, out, err, files };
}

function freshHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agectl-chain-'));
  createIdentity(dir);
  return dir;
}

async function emitOne(home: string, seconds: number, extra: string[] = []): Promise<Record<string, unknown>> {
  const { io, files, err } = fakeIo(seconds);
  assert.equal(await runEmit(['--task', `task ${seconds}`, '--out', 'r.json', ...extra], home, io), 0, err.join('\n'));
  return JSON.parse(files['r.json'] as string) as Record<string, unknown>;
}

test("an agent's first receipt names no predecessor, and each later one names the one before", async () => {
  const home = freshHome();
  try {
    const first = await emitOne(home, 1);
    const second = await emitOne(home, 2);
    const third = await emitOne(home, 3);
    assert.deepEqual(first.inputs, []);
    assert.deepEqual(second.inputs, [{ kind: 'previous_receipt', digest: first.id }]);
    assert.deepEqual(third.inputs, [{ kind: 'previous_receipt', digest: second.id }]);
    // The link is the id, which covers the core only, so a registry
    // countersignature added later cannot break it.
    assert.equal(previousOf(third).digest, second.id);
    assert.deepEqual(readChain(home).map((line) => (line.value as { id: string }).id), [first.id, second.id, third.id]);
    for (const receipt of [first, second, third]) assert.equal(verifyReceipt(receipt as never).ok, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('the link comes first and the prompt digest after it', async () => {
  const home = freshHome();
  try {
    const first = await emitOne(home, 1);
    const second = await emitOne(home, 2, ['--prompt', 'secret']);
    const inputs = second.inputs as { kind: string; digest: string }[];
    assert.deepEqual(inputs.map((input) => input.kind), ['previous_receipt', 'prompt']);
    assert.equal(inputs[0]?.digest, first.id);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a replaced identity starts its own chain rather than following the old agent's", async () => {
  const home = freshHome();
  try {
    const old = await emitOne(home, 1);
    const oldAgent = readIdentity(home).id;
    createIdentity(home, { force: true });
    const fresh = await emitOne(home, 2);
    assert.notEqual(fresh.agent, oldAgent);
    assert.deepEqual(fresh.inputs, [], 'a new agent has no predecessor, whatever else the log holds');
    assert.equal(chainHead(home, oldAgent), old.id);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('emits started together do not fork the chain', async () => {
  const home = freshHome();
  try {
    const runs = [1, 2, 3, 4].map((seconds) => {
      const { io } = fakeIo(seconds);
      return runEmit(['--task', `task ${seconds}`], home, io);
    });
    assert.deepEqual(await Promise.all(runs), [0, 0, 0, 0]);
    const found: Found[] = readChain(home).map((line) => ({ value: line.value, where: `line ${line.number}` }));
    assert.equal(found.length, 4);
    const { chains } = walkChains(found, { complete: true });
    assert.equal(chains.length, 1);
    assert.deepEqual(chains[0]?.problems, [], 'without the lock, all four read the same head and the chain forks');
    assert.equal(existsSync(join(home, 'receipts.lock')), false, 'the lock is released');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a lock left by an emit that died is taken over', async () => {
  const home = freshHome();
  try {
    const lock = join(home, 'receipts.lock');
    writeFileSync(lock, '');
    const longAgo = new Date(Date.now() - 5 * 60_000);
    utimesSync(lock, longAgo, longAgo);
    await emitOne(home, 1);
    assert.equal(readChain(home).length, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a receipt whose delivery fails is still kept, and the next one links to it', async () => {
  const home = freshHome();
  try {
    const { io, err } = fakeIo(1);
    assert.equal(await runEmit(['--task', 'x', '--out', '/nope/r.json'], home, io), 2);
    assert.match(err.join('\n'), /kept in this agent's log; agectl log --json shows it/);
    const kept = readChain(home);
    assert.equal(kept.length, 1);
    const next = await emitOne(home, 2);
    assert.deepEqual(next.inputs, [{ kind: 'previous_receipt', digest: (kept[0]?.value as { id: string }).id }]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('an emit that fails before signing records nothing', async () => {
  const home = freshHome();
  try {
    const { io } = fakeIo(1);
    const broken: EmitIo = { ...io, git: async (args) => (args[2] === 'rev-parse' ? 'not-a-commit\n' : io.git(args)) };
    assert.equal(await runEmit(['--task', 'x', '--out', 'r.json'], home, broken), 2);
    assert.equal(existsSync(chainPath(home)), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ---- Walking -------------------------------------------------------------

async function history(home: string, count: number): Promise<Record<string, unknown>[]> {
  const receipts: Record<string, unknown>[] = [];
  for (let i = 1; i <= count; i += 1) receipts.push(await emitOne(home, i));
  return receipts;
}

const asFound = (receipts: unknown[]): Found[] => receipts.map((value, i) => ({ value, where: `receipt ${i + 1}` }));

// A receipt signed by the home's own key whose link says whatever the test
// needs, so the walk is judged on chains it did not produce itself.
function signedFollowing(home: string, previous: string | undefined, seconds: number, extraInputs: unknown[] = []): Record<string, unknown> {
  const identity = readIdentity(home);
  const facts = {
    commit: COMMIT, parents: [PARENT], authored_at: '2026-09-09T10:00:00Z', committed_at: '2026-09-09T10:00:00Z',
    subject: 's', files_changed: 1, insertions: 1, deletions: 1, object_digest: `sha256:${'a'.repeat(64)}`,
  };
  const core = buildCore(identity, facts, { task: 't', repo: '.', commit: 'HEAD' }, undefined, new Date(Date.UTC(2026, 8, 9, 13, 0, seconds)), previous);
  (core.inputs as unknown[]).push(...extraInputs);
  return agentSign(core, identity.private_jwk) as unknown as Record<string, unknown>;
}

test('a whole history walks in order and reads as intact', async () => {
  const home = freshHome();
  try {
    const receipts = await history(home, 3);
    // Handed over out of order; the links, not the order given, decide.
    const { chains } = walkChains(asFound([receipts[2], receipts[0], receipts[1]]), { complete: true });
    assert.equal(chains.length, 1);
    assert.equal(chains[0]?.intact, true, chains[0]?.problems.join('; '));
    assert.deepEqual(chains[0]?.receipts.map((entry) => entry.id), receipts.map((receipt) => receipt.id));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a receipt missing from the middle of a log is a gap, and in a repository it is not', async () => {
  const home = freshHome();
  try {
    const [first, , third] = await history(home, 3);
    const log = walkChains(asFound([first, third]), { complete: true });
    assert.equal(log.chains[0]?.intact, false);
    assert.match(log.chains[0]?.problems.join('\n') ?? '', /not in the log: the chain has a gap/);

    // A repository holds only the receipts made there, so a link to one made
    // elsewhere is expected, and reported rather than failed.
    const repo = walkChains(asFound([first, third]), { complete: false });
    assert.equal(repo.chains[0]?.intact, true, repo.chains[0]?.problems.join('; '));
    assert.match(repo.chains[0]?.notes.join('\n') ?? '', /not in this repository/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('two receipts that follow the same one are a fork', async () => {
  const home = freshHome();
  try {
    const [first] = await history(home, 1);
    const left = signedFollowing(home, first?.id as string, 1);
    const right = signedFollowing(home, first?.id as string, 2);
    const { chains } = walkChains(asFound([first, left, right]), { complete: true });
    assert.equal(chains[0]?.intact, false);
    assert.match(chains[0]?.problems.join('\n') ?? '', /2 receipts all follow sha256:[0-9a-f]{12}: the chain forks/);
    assert.equal(chains[0]?.receipts.length, 3, 'both branches are shown');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('an agent cannot start its history twice', async () => {
  const home = freshHome();
  try {
    const { chains } = walkChains(asFound([signedFollowing(home, undefined, 1), signedFollowing(home, undefined, 2)]), { complete: false });
    assert.equal(chains[0]?.intact, false);
    assert.match(chains[0]?.problems.join('\n') ?? '', /2 receipts each claim to be this agent's first/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a receipt cannot follow another agent's receipt", async () => {
  const mine = freshHome();
  const theirs = freshHome();
  try {
    const [their] = await history(theirs, 1);
    const [start] = await history(mine, 1);
    const stolen = signedFollowing(mine, their?.id as string, 9);
    const { chains } = walkChains(asFound([their, start, stolen]), { complete: false });
    const chain = chains.find((entry) => entry.agent === readIdentity(mine).id);
    assert.equal(chain?.intact, false);
    assert.match(chain?.problems.join('\n') ?? '', /a receipt by another agent/);
  } finally {
    rmSync(mine, { recursive: true, force: true });
    rmSync(theirs, { recursive: true, force: true });
  }
});

test('a receipt naming two predecessors, or a link that is not an id, breaks the chain', async () => {
  const home = freshHome();
  try {
    const [first] = await history(home, 1);
    const twice = signedFollowing(home, first?.id as string, 1, [{ kind: 'previous_receipt', digest: first?.id }]);
    const bogus = signedFollowing(home, undefined, 2, [{ kind: 'previous_receipt', digest: 'sha256:NOT-AN-ID' }]);
    assert.match(previousOf(twice).problem ?? '', /names 2 previous receipts/);
    assert.match(previousOf(bogus).problem ?? '', /not a receipt id/);
    const { chains } = walkChains(asFound([first, twice, bogus]), { complete: false });
    assert.equal(chains[0]?.intact, false);
    // Both are still valid v0.1 receipts: the convention is broken, not the format.
    assert.equal(verifyReceipt(twice as never).ok, true);
    assert.equal(verifyReceipt(bogus as never).ok, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a receipt that was altered breaks the chain it sits in', async () => {
  const home = freshHome();
  try {
    const [first, second] = await history(home, 2);
    const altered = { ...second, task: { description: 'something else' } };
    const { chains } = walkChains(asFound([first, altered]), { complete: true });
    assert.equal(chains[0]?.intact, false);
    assert.match(chains[0]?.problems.join('\n') ?? '', /does not verify \(integrity: mismatch\)/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('receipts that link to each other in a loop are reported, not dropped', () => {
  const a = `sha256:${'a'.repeat(64)}`;
  const b = `sha256:${'b'.repeat(64)}`;
  const looped = [
    { id: a, agent: 'age:agent:x', timestamp: '1', inputs: [{ kind: 'previous_receipt', digest: b }] },
    { id: b, agent: 'age:agent:x', timestamp: '2', inputs: [{ kind: 'previous_receipt', digest: a }] },
  ];
  const { chains } = walkChains(asFound(looped), { complete: true });
  assert.equal(chains[0]?.receipts.length, 2, 'neither receipt is left out of the report');
  assert.match(chains[0]?.problems.join('\n') ?? '', /link to each other in a loop/);
});

test('a long history walks without exhausting the stack', () => {
  const ids = Array.from({ length: 30_000 }, (_, i) => `sha256:${i.toString(16).padStart(64, '0')}`);
  const receipts = ids.map((id, i) => ({
    id, agent: 'age:agent:x', timestamp: String(i).padStart(6, '0'),
    inputs: i === 0 ? [] : [{ kind: 'previous_receipt', digest: ids[i - 1] }],
  }));
  const { chains } = walkChains(asFound(receipts), { complete: true });
  assert.equal(chains[0]?.receipts.length, 30_000);
  assert.equal(chains[0]?.receipts[29_999]?.id, ids[29_999]);
});

// ---- The commands --------------------------------------------------------

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  const io = { git: async () => '', stdout: (line: string) => out.push(line), stderr: (line: string) => err.push(line) };
  return { io, out, err };
}

test('agectl log shows the history in order, and a tampered log reads as broken', async () => {
  const home = freshHome();
  try {
    const receipts = await history(home, 2);
    const good = capture();
    assert.equal(await runLog([], home, good.io), 0);
    const printed = good.out.join('\n');
    assert.match(printed, /2 receipts, chain intact/);
    assert.match(printed, /CHAIN INTACT/);
    assert.ok(printed.indexOf((receipts[0]?.id as string).slice(0, 19)) < printed.indexOf((receipts[1]?.id as string).slice(0, 19)));

    // Rewrite the first receipt's task in place: its id no longer matches.
    const path = chainPath(home);
    writeFileSync(path, readFileSync(path, 'utf8').replace('task 1', 'task one'));
    const bad = capture();
    assert.equal(await runLog([], home, bad.io), 1);
    assert.match(bad.out.join('\n'), /CHAIN BROKEN/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('agectl log with no receipts says how to make the first, and bad arguments exit 2', async () => {
  const home = freshHome();
  try {
    const empty = capture();
    assert.equal(await runLog([], home, empty.io), 0);
    assert.match(empty.out.join('\n'), /No receipts yet/);
    assert.equal(await runLog(['--nonsense'], home, capture().io), 2);
    assert.equal(await runLog(['--repo'], home, capture().io), 2);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('verify reports the link of a chained receipt, and fails one that breaks the convention', async () => {
  const home = freshHome();
  try {
    const [first] = await history(home, 1);
    const chained = signedFollowing(home, first?.id as string, 1);
    const twice = signedFollowing(home, first?.id as string, 2, [{ kind: 'previous_receipt', digest: first?.id }]);
    const run = async (receipt: unknown) => {
      const out: string[] = [];
      const io: VerifyIo = {
        readFile: async () => JSON.stringify(receipt),
        fetchText: async () => { throw new Error('no network'); },
        gitCommitExists: async () => true,
        stdout: (line) => out.push(line), stderr: (line) => out.push(line),
      };
      return { code: await runVerify(['r.json', '--offline'], io), out: out.join('\n') };
    };
    const ok = await run(chained);
    assert.equal(ok.code, 0);
    assert.match(ok.out, new RegExp(`- Previous receipt +follows ${first?.id as string}, not walked here`));
    const bad = await run(twice);
    assert.equal(bad.code, 1);
    assert.match(bad.out, /✗ Previous receipt +names 2 previous receipts/);
    // A first receipt prints no link line at all, so every existing output is unchanged.
    assert.doesNotMatch((await run(first)).out, /Previous receipt/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('verify --commit refuses a ref that git would read as an option, and a proof it cannot apply', async () => {
  // A git that works, so an exit of 2 can only come from refusing the
  // arguments, and a call that reaches git is visible.
  const asked: string[] = [];
  const io: VerifyIo = {
    readFile: async () => '', fetchText: async () => '', gitCommitExists: async () => true,
    gitResolve: async (_repo, ref) => { asked.push(ref); return COMMIT; },
    gitNote: async () => undefined,
    stdout: () => {}, stderr: () => {},
  };
  assert.equal(await runVerify(['--commit', 'HEAD'], io), 1, 'the control case reaches git and finds no note');
  asked.length = 0;
  assert.equal(await runVerify(['--commit', '-x'], io), 2);
  assert.equal(await runVerify(['--commit', 'HEAD', 'r.json'], io), 2);
  assert.equal(await runVerify(['--commit', 'HEAD', '--root', 'a', '--proof', 'b'], io), 2);
  assert.deepEqual(asked, [], 'refused arguments never reach git');
});

// ---- The second implementation -------------------------------------------

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const VERIFIER = join(ROOT, 'docs', 'protocol', 'verify.py');
const VECTOR = join(ROOT, 'docs', 'protocol', 'golden-v0.1.json');

function python(): string | undefined {
  for (const candidate of ['python3', 'python']) {
    const probe = spawnSync(candidate, ['-c', 'import cryptography'], { encoding: 'utf8' });
    if (probe.status === 0) return candidate;
  }
  return undefined;
}
const PYTHON = python();

// The chain is a convention on the frozen format. If it were not, the
// verifier written from the specification alone would reject it.
test('the Python verifier accepts a chained receipt unchanged', PYTHON === undefined ? { skip: 'python3 with cryptography is not available' } : {}, async () => {
  const home = freshHome();
  try {
    const [, second] = await history(home, 2);
    assert.equal(previousOf(second).digest !== undefined, true);
    const run = spawnSync(PYTHON as string, [VERIFIER, VECTOR, JSON.stringify(second), '--no-root', '--no-commit'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /VERIFIED/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a task description cannot rewrite the terminal agectl log prints to', async () => {
  const home = freshHome();
  try {
    const { io } = fakeIo(1);
    assert.equal(await runEmit(['--task', 'innocent\u001b[2J\u001b[1Aforged line', '--out', 'r.json'], home, io), 0);
    const shown = capture();
    assert.equal(await runLog([], home, shown.io), 0);
    const printed = shown.out.join('\n');
    assert.doesNotMatch(printed, /\u001b/);
    assert.match(printed, /innocent\[2J\[1Aforged line/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
