import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createIdentity, readIdentity } from '../src/identity.ts';
import { readChain } from '../src/chain.ts';
import { main } from '../src/index.ts';

// Real git throughout. Notes are refs with their own merge and transport
// rules, and a fake would only repeat what this file assumes about them.
function haveGit(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
const when = haveGit() ? {} : { skip: 'git is not available' };

const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });

function repo(): string {
  const dir = temp('agectl-notes-');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'a@example.com');
  git(dir, 'config', 'user.name', 'A');
  git(dir, 'config', 'commit.gpgsign', 'false');
  return dir;
}

function commit(dir: string, name: string, body: string, message: string): string {
  writeFileSync(join(dir, name), body);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD').trim();
}

function agent(): string {
  const home = temp('agectl-home-');
  createIdentity(home);
  return home;
}

// Runs agectl as a user would and returns everything it printed.
async function agectl(home: string, args: string[]): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const log = console.log;
  const error = console.error;
  const previous = process.env.AGECTL_HOME;
  console.log = (line: string) => lines.push(String(line));
  console.error = (line: string) => lines.push(String(line));
  process.env.AGECTL_HOME = home;
  try {
    return { code: await main(args, process.env), out: lines.join('\n') };
  } finally {
    console.log = log;
    console.error = error;
    if (previous === undefined) delete process.env.AGECTL_HOME;
    else process.env.AGECTL_HOME = previous;
  }
}

const emit = (home: string, dir: string, task: string, ...extra: string[]) =>
  agectl(home, ['emit', '--task', task, '--repo', dir, '--note', ...extra]);
const verify = (home: string, dir: string, ref: string) =>
  agectl(home, ['verify', '--commit', ref, '--repo', dir, '--offline']);

test('emit --note puts the receipt on its commit, and verify --commit finds and checks it', when, async () => {
  const dir = repo();
  const home = agent();
  try {
    commit(dir, 'a.txt', 'one\n', 'first');
    const head = commit(dir, 'a.txt', 'two\n', 'change one line');
    const emitted = await emit(home, dir, 'Change one line');
    assert.equal(emitted.code, 0, emitted.out);
    assert.match(emitted.out, new RegExp(`note    refs/notes/age on ${head.slice(0, 7)}`));
    assert.match(emitted.out, /git push origin refs\/notes\/age/);

    const note = git(dir, 'notes', '--ref=refs/notes/age', 'show', head);
    assert.equal(JSON.parse(note.trim()).action.commit, head);

    const checked = await verify(home, dir, 'HEAD');
    assert.equal(checked.code, 0, checked.out);
    assert.match(checked.out, /1 receipt in refs\/notes\/age/);
    assert.match(checked.out, new RegExp(`✓ Attached to +${head.slice(0, 7)}, the commit it describes`));
    assert.match(checked.out, /1 files confirmed/);
    assert.match(checked.out, /VERIFIED$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('a second receipt on the same commit is added beside the first, and both are checked', when, async () => {
  const dir = repo();
  const alice = agent();
  const bob = agent();
  try {
    commit(dir, 'a.txt', 'one\n', 'first');
    assert.equal((await emit(alice, dir, 'Alice did it')).code, 0);
    assert.equal((await emit(bob, dir, 'Bob reviewed it')).code, 0);
    const checked = await verify(alice, dir, 'HEAD');
    assert.equal(checked.code, 0, checked.out);
    assert.match(checked.out, /2 receipts in refs\/notes\/age/);
    assert.match(checked.out, /VERIFIED  all 2 receipts/);
    assert.match(checked.out, new RegExp(readIdentity(alice).id));
    assert.match(checked.out, new RegExp(readIdentity(bob).id));
  } finally {
    for (const path of [dir, alice, bob]) rmSync(path, { recursive: true, force: true });
  }
});

test('a receipt copied onto another commit fails, though everything it says is true', when, async () => {
  const dir = repo();
  const home = agent();
  try {
    const earlier = commit(dir, 'a.txt', 'one\n', 'first');
    const later = commit(dir, 'b.txt', 'two\n', 'second');
    assert.equal((await emit(home, dir, 'The second commit')).code, 0);
    // The receipt is genuine and its claims about `later` hold. Only where it
    // sits is wrong, so only the attachment check can catch it.
    git(dir, 'notes', '--ref=refs/notes/age', 'copy', later, earlier);
    const checked = await verify(home, dir, earlier);
    assert.equal(checked.code, 1, checked.out);
    assert.match(checked.out, /✓ Commit binding/);
    assert.match(checked.out, new RegExp(`✗ Attached to +describes ${later.slice(0, 7)}, but is attached to ${earlier.slice(0, 7)}`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('a line that is not a receipt fails the commit rather than being skipped', when, async () => {
  const dir = repo();
  const home = agent();
  try {
    const head = commit(dir, 'a.txt', 'one\n', 'first');
    assert.equal((await emit(home, dir, 'Real work')).code, 0);
    git(dir, 'notes', '--ref=refs/notes/age', 'append', '-m', '{"forged": true}', head);
    git(dir, 'notes', '--ref=refs/notes/age', 'append', '-m', 'not json at all', head);
    const checked = await verify(home, dir, 'HEAD');
    assert.equal(checked.code, 1, checked.out);
    assert.match(checked.out, /FAILED  2 of 3 receipts/);
    assert.match(checked.out, /is not a receipt: not JSON/);
    assert.match(checked.out, /is not a receipt: receipt has no receipt_version/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('a commit with no receipt says how to fetch them, and a bad ref is an input error', when, async () => {
  const dir = repo();
  const home = agent();
  try {
    commit(dir, 'a.txt', 'one\n', 'first');
    const none = await verify(home, dir, 'HEAD');
    assert.equal(none.code, 1);
    assert.match(none.out, /No AGE receipt on [0-9a-f]{7}/);
    assert.match(none.out, /git fetch origin refs\/notes\/age:refs\/notes\/age/);
    assert.equal((await verify(home, dir, 'no-such-branch')).code, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

// The path the demo will ask a stranger to take, end to end.
test('receipts travel with a push of refs/notes/age and arrive with a fetch', when, async () => {
  const upstream = temp('agectl-upstream-');
  const work = repo();
  const clone = temp('agectl-clone-');
  const home = agent();
  try {
    // Named, not left to init.defaultBranch: a runner that defaults to master
    // would give the clone a HEAD pointing at a branch that does not exist.
    git(upstream, 'init', '-q', '--bare', '-b', 'main');
    commit(work, 'a.txt', 'one\n', 'first');
    assert.equal((await emit(home, work, 'Real work')).code, 0);
    git(work, 'remote', 'add', 'origin', upstream);
    git(work, 'push', '-q', 'origin', 'main', 'refs/notes/age');

    execFileSync('git', ['clone', '-q', upstream, clone], { encoding: 'utf8' });
    // A plain clone does not bring notes. The message has to say what does.
    const before = await verify(home, clone, 'HEAD');
    assert.equal(before.code, 1);
    assert.match(before.out, /git fetch origin refs\/notes\/age:refs\/notes\/age/);

    git(clone, 'fetch', '-q', 'origin', 'refs/notes/age:refs/notes/age');
    const after = await verify(home, clone, 'HEAD');
    assert.equal(after.code, 0, after.out);
    assert.match(after.out, /VERIFIED$/);
  } finally {
    for (const path of [upstream, work, clone, home]) rmSync(path, { recursive: true, force: true });
  }
});

test('log --repo walks every agent with receipts in a repository', when, async () => {
  const dir = repo();
  const alice = agent();
  const bob = agent();
  try {
    commit(dir, 'a.txt', 'one\n', 'first');
    assert.equal((await emit(alice, dir, 'Alice one')).code, 0);
    commit(dir, 'a.txt', 'two\n', 'second');
    assert.equal((await emit(alice, dir, 'Alice two')).code, 0);
    assert.equal((await emit(bob, dir, 'Bob one')).code, 0);

    const walked = await agectl(alice, ['log', '--repo', dir]);
    assert.equal(walked.code, 0, walked.out);
    assert.match(walked.out, /2 receipts here, chain intact/);
    assert.match(walked.out, /1 receipt here, chain intact/);
    assert.match(walked.out, /CHAIN INTACT/);
    assert.ok(walked.out.indexOf('Alice one') < walked.out.indexOf('Alice two'));

    const json = JSON.parse((await agectl(alice, ['log', '--repo', dir, '--json'])).out) as {
      ok: boolean; agents: { agent: string; receipts: { follows?: string; id: string; attached_to?: string }[] }[];
    };
    const mine = json.agents.find((entry) => entry.agent === readIdentity(alice).id);
    assert.equal(mine?.receipts[1]?.follows, mine?.receipts[0]?.id);
    assert.equal(mine?.receipts[1]?.attached_to, git(dir, 'rev-parse', 'HEAD').trim());
  } finally {
    for (const path of [dir, alice, bob]) rmSync(path, { recursive: true, force: true });
  }
});

test('work in another repository reads as a link elsewhere, not a break', when, async () => {
  const first = repo();
  const second = repo();
  const home = agent();
  try {
    commit(first, 'a.txt', 'one\n', 'in the first repository');
    assert.equal((await emit(home, first, 'Over there')).code, 0);
    commit(second, 'b.txt', 'one\n', 'in the second repository');
    assert.equal((await emit(home, second, 'Over here')).code, 0);

    const here = await agectl(home, ['log', '--repo', second]);
    assert.equal(here.code, 0, here.out);
    assert.match(here.out, /which is not in this repository/);
    assert.match(here.out, /CHAIN INTACT/);

    // The agent's own log has both, so its whole history is intact.
    const own = await agectl(home, ['log']);
    assert.equal(own.code, 0, own.out);
    assert.match(own.out, /2 receipts, chain intact/);
  } finally {
    for (const path of [first, second, home]) rmSync(path, { recursive: true, force: true });
  }
});

test('a note git refuses to write fails the emit, and the receipt is still kept', when, async () => {
  const dir = repo();
  const home = agent();
  try {
    commit(dir, 'a.txt', 'one\n', 'first');
    // A held ref lock is what a concurrent git process looks like.
    execFileSync('mkdir', ['-p', join(dir, '.git', 'refs', 'notes')]);
    writeFileSync(join(dir, '.git', 'refs', 'notes', 'age.lock'), '');
    const failed = await emit(home, dir, 'Real work');
    assert.equal(failed.code, 2, failed.out);
    assert.match(failed.out, /cannot attach the receipt to [0-9a-f]{7}/);
    assert.match(failed.out, /kept in this agent's log/);
    assert.equal(readChain(home).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('log --repo also catches a receipt copied onto another commit', when, async () => {
  const dir = repo();
  const home = agent();
  try {
    const earlier = commit(dir, 'a.txt', 'one\n', 'first');
    const later = commit(dir, 'b.txt', 'two\n', 'second');
    assert.equal((await emit(home, dir, 'The second commit')).code, 0);
    git(dir, 'notes', '--ref=refs/notes/age', 'copy', later, earlier);
    const walked = await agectl(home, ['log', '--repo', dir]);
    assert.equal(walked.code, 1, walked.out);
    assert.match(walked.out, new RegExp(`describes ${later.slice(0, 7)} but is attached to ${earlier.slice(0, 7)}`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
