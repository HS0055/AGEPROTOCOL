import { NOTES_REF, parseLines, readChain, walkChains, type AgentChain, type Found } from './chain.ts';

export const LOG_USAGE = 'usage: agectl log [--repo <path>] [--json]';

export interface LogIo {
  git(args: string[]): Promise<string>;
  stdout(line: string): void;
  stderr(line: string): void;
}

// A task description is the agent's own text and the repository's notes are a
// stranger's, so nothing from either reaches the terminal able to rewrite it.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/g;
const clean = (text: string) => text.replace(CONTROL_CHARACTERS, '');

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const COMMIT_HASH = /^[0-9a-f]{40}$/;

// Every receipt in a repository's notes, with the commit each one is on.
async function fromRepository(io: LogIo, repo: string): Promise<Found[]> {
  const listing = await io.git(['-C', repo, 'notes', `--ref=${NOTES_REF}`, 'list']);
  const found: Found[] = [];
  for (const row of listing.split('\n')) {
    const commit = row.trim().split(/\s+/)[1];
    if (commit === undefined || !COMMIT_HASH.test(commit)) continue;
    const note = await io.git(['-C', repo, 'notes', `--ref=${NOTES_REF}`, 'show', commit]);
    for (const line of parseLines(note)) {
      found.push({ value: line.error === undefined ? line.value : undefined, attachedTo: commit, where: `line ${line.number} of the note on ${commit.slice(0, 7)}` });
    }
  }
  return found;
}

function render(io: LogIo, chain: AgentChain, complete: boolean): void {
  io.stdout(chain.agent);
  for (const entry of chain.receipts) {
    const commit = entry.commit === undefined ? '-------' : clean(entry.commit).slice(0, 7);
    const task = entry.task === undefined ? '' : `  ${clean(entry.task).slice(0, 72)}`;
    io.stdout(`  ${String(entry.index).padStart(3)}  ${clean(entry.timestamp).padEnd(20)}  ${commit}  ${entry.id.slice(0, 19)}${task}`);
  }
  for (const note of chain.notes) io.stdout(`  - ${clean(note)}`);
  for (const problem of chain.problems) io.stdout(`  ✗ ${clean(problem)}`);
  const count = `${chain.receipts.length} receipt${chain.receipts.length === 1 ? '' : 's'}`;
  const where = complete ? '' : ' here';
  io.stdout(chain.intact ? `  ✓ ${count}${where}, chain intact` : `  ✗ ${count}${where}, chain broken`);
}

export async function runLog(args: string[], home: string, io: LogIo): Promise<number> {
  let repo: string | undefined;
  let json = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--repo') {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('--')) {
        io.stderr('--repo needs a value');
        io.stderr(LOG_USAGE);
        return 2;
      }
      repo = value;
      i += 1;
    } else {
      io.stderr(`unknown argument: ${String(arg)}`);
      io.stderr(LOG_USAGE);
      return 2;
    }
  }

  const complete = repo === undefined;
  let found: Found[];
  try {
    found = repo === undefined
      ? readChain(home).map((line) => ({ value: line.error === undefined ? line.value : undefined, where: `line ${line.number} of the log` }))
      : await fromRepository(io, repo);
  } catch (error) {
    io.stderr(`cannot read receipts: ${messageOf(error)}`);
    return 2;
  }

  if (found.length === 0) {
    if (repo === undefined) {
      if (json) io.stdout(JSON.stringify({ ok: true, source: 'log', agents: [], unreadable: [] }, null, 2));
      else io.stdout('No receipts yet. agectl emit writes the first one.');
      return 0;
    }
    io.stderr(`No AGE receipts in ${repo === '.' ? 'this repository' : repo}.`);
    io.stderr(`If the repository was cloned, fetch them first: git fetch origin ${NOTES_REF}:${NOTES_REF}`);
    return 1;
  }

  const { chains, unreadable } = walkChains(found, { complete });
  const ok = unreadable.length === 0 && chains.every((chain) => chain.intact);

  if (json) {
    io.stdout(JSON.stringify({ ok, source: complete ? 'log' : 'repository', agents: chains, unreadable }, null, 2));
    return ok ? 0 : 1;
  }
  chains.forEach((chain, index) => {
    if (index > 0) io.stdout('');
    render(io, chain, complete);
  });
  for (const line of unreadable) io.stdout(`✗ ${clean(line)}`);
  io.stdout('');
  io.stdout(ok ? 'CHAIN INTACT' : 'CHAIN BROKEN');
  if (ok) io.stdout('Signatures and links only. agectl verify --commit <ref> checks what a receipt claims.');
  return ok ? 0 : 1;
}
