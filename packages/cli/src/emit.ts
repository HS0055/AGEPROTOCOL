import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { agentSign, type Receipt, type ReceiptCore } from '@ageprotocol/receipts';
import { publicJwkOf, readIdentity, type IdentityFile } from './identity.ts';
import { NOTES_REF, PREVIOUS_RECEIPT, appendToChain, chainHead, withChainLock } from './chain.ts';

export const EMIT_USAGE = 'usage: agectl emit --task <text> [--repo <path>] [--commit <ref>] [--prompt <text>] [--runtime <name>] [--out <file>] [--note]';

// Everything an emitted receipt says about a commit comes from git. Nothing
// here estimates, rounds, or fills in a plausible value: a receipt that
// guesses is a receipt that lies, and the whole point is that it does not.
export interface CommitFacts {
  commit: string;
  parents: string[];
  authored_at: string;
  committed_at: string;
  subject: string;
  files_changed: number;
  insertions: number;
  deletions: number;
  object_digest: string;
}

export interface EmitIo {
  git(args: string[]): Promise<string>;
  stdout(line: string): void;
  stderr(line: string): void;
  writeFile(path: string, text: string): Promise<void>;
  now(): Date;
}

export interface EmitOptions {
  task: string;
  repo: string;
  commit: string;
  prompt?: string;
  runtime?: string;
  out?: string;
  // Attach the receipt to the commit it describes, in refs/notes/age.
  note?: boolean;
  json?: boolean;
}

// The version of this tool, read from its own manifest rather than written
// out by hand, so a receipt never names a version that was never published.
export function defaultRuntime(): string {
  try {
    const manifest = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { version?: unknown };
    if (typeof manifest.version === 'string') return `agectl/${manifest.version}`;
  } catch {
    // A packaging accident must not stop a receipt being written.
  }
  return 'agectl';
}

function digestOf(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

// A UTC instant with no fractional seconds. Two agents on the same commit
// should differ in what they did, not in how their clock prints.
export function timestampOf(date: Date): string {
  return `${date.toISOString().slice(0, 19)}Z`;
}

function utcOf(value: string, commit: string, which: string): string {
  const at = new Date(value.trim());
  if (Number.isNaN(at.getTime())) throw new Error(`${commit} has an unreadable ${which} date: ${value.trim()}`);
  return `${at.toISOString().slice(0, 19)}Z`;
}

// A remote can carry a credential: git clone https://user:token@host/repo
// writes it into origin verbatim, and CI systems do the same. That must never
// reach a receipt, because the receipt is signed and its id covers those
// bytes, so it cannot be redacted afterwards without destroying the signature
// and any Merkle leaf built over it.
export function withoutCredentials(url: string): string {
  // scp-style git@host:org/repo carries a username, not a secret, and has no
  // userinfo component to strip.
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url)) return url;
  try {
    // A password may itself contain @. Splitting on the first one leaves most
    // of the secret behind and misnames the host's user; git and curl split
    // on the last, which is what the URL parser implements.
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    // Not parseable as a URL. Refusing to guess where the userinfo ends is
    // safer than guessing wrong, so the caller drops it entirely.
    return '';
  }
}

// The parent lines of the commit object itself. rev-list reports the graph
// this clone happens to hold, which in a shallow clone is a different history
// than the one that exists. The object is the same bytes everywhere.
export function parentsOfObject(object: string): string[] {
  const parents: string[] = [];
  let seenTree = false;
  for (const line of object.split('\n')) {
    if (line === '') break; // the header ends at the first blank line
    if (!seenTree) {
      if (line.startsWith('tree ')) seenTree = true;
      continue;
    }
    // git accepts parent lines only contiguously after tree, so scanning the
    // whole header lets a well-formed object carry a later parent line that
    // git ignores and this would have believed. fsck --strict passes such an
    // object, so the two parsers must agree on where the list ends.
    const match = /^parent ([0-9a-f]{40})$/.exec(line);
    if (match?.[1] === undefined) break;
    parents.push(match[1]);
  }
  return parents;
}

const COMMIT_HASH = /^[0-9a-f]{40}$/;
const NUMSTAT_LINE = /^(\d+|-)\t(\d+|-)\t/;

export function parseNumstat(text: string): { files_changed: number; insertions: number; deletions: number } {
  let files = 0;
  let insertions = 0;
  let deletions = 0;
  for (const line of text.split('\n')) {
    const match = NUMSTAT_LINE.exec(line);
    if (!match) continue;
    files += 1;
    // A binary file reports "-" for both counts. It still changed, so it
    // counts as a file; its lines are not lines and are not invented.
    if (match[1] !== '-') insertions += Number(match[1]);
    if (match[2] !== '-') deletions += Number(match[2]);
  }
  return { files_changed: files, insertions, deletions };
}

export async function commitFacts(io: EmitIo, repo: string, ref: string): Promise<CommitFacts> {
  const commit = (await io.git(['-C', repo, 'rev-parse', `${ref}^{commit}`])).trim();
  if (!COMMIT_HASH.test(commit)) throw new Error(`git did not resolve ${ref} to a commit`);

  // %aI is when the work was written, %cI when it was committed. A rebase,
  // amend, cherry-pick or squash keeps the first and rewrites the second, so
  // recording one under the other's name misstates the date on most branches.
  // Both are recorded, each named for what it is.
  const [authored, committed, subject] = (
    await io.git(['-C', repo, 'show', '-s', '--format=%aI%n%cI%n%s', commit])
  ).split('\n');
  if (authored === undefined || committed === undefined || subject === undefined) {
    throw new Error(`git returned no metadata for ${commit}`);
  }

  // The commit object itself, hashed. Anyone with the repository can
  // reproduce this digest, which is what makes it worth recording.
  const object = await io.git(['-C', repo, 'cat-file', 'commit', commit]);

  const parents = parentsOfObject(object);

  // A shallow clone grafts history: git reports the commit as parentless and
  // diffs it against the empty tree, so a one-line change counts as every
  // file in the repository. The object says otherwise. Rather than sign
  // either number, refuse and say what would fix it.
  const base = parents[0];
  if (base !== undefined) {
    const present = (await io.git(['-C', repo, 'rev-parse', '--quiet', '--verify', `${base}^{commit}`]).then(
      (out) => out.trim() !== '',
      () => false,
    ));
    if (!present) {
      throw new Error(
        `${commit} has parent ${base}, which this clone does not contain, so its diff cannot be computed. `
        + 'Run git fetch --unshallow, or deepen the clone, and emit again.',
      );
    }
  }
  const numstat = await io.git(['-C', repo, 'show', '--numstat', '--format=', commit]);

  const facts: CommitFacts = {
    commit,
    // Every parent. A merge has two and an octopus merge more, and recording
    // only the first under a singular name would describe a different history
    // than the one that exists.
    parents,
    authored_at: utcOf(authored, commit, 'author'),
    committed_at: utcOf(committed, commit, 'committer'),
    subject: subject.trim(),
    ...parseNumstat(numstat),
    object_digest: digestOf(object),
  };
  return facts;
}

export async function originOf(io: EmitIo, repo: string): Promise<string | undefined> {
  try {
    const url = (await io.git(['-C', repo, 'remote', 'get-url', 'origin'])).trim();
    return url === '' ? undefined : withoutCredentials(url);
  } catch {
    // A repository with no origin is still a repository. The receipt says
    // less about it rather than saying something untrue.
    return undefined;
  }
}

export function buildCore(
  identity: IdentityFile,
  facts: CommitFacts,
  options: EmitOptions,
  origin: string | undefined,
  now: Date,
  previous?: string,
): ReceiptCore {
  const action: Record<string, unknown> = {
    type: 'git.commit',
    commit: facts.commit,
    subject: facts.subject,
    files_changed: facts.files_changed,
    insertions: facts.insertions,
    deletions: facts.deletions,
    authored_at: facts.authored_at,
    committed_at: facts.committed_at,
  };
  // What the counts are measured against. For a merge they describe the
  // first parent only, and for a root commit the empty tree.
  action.diff_base = facts.parents[0] ?? 'empty-tree';
  if (origin !== undefined) action.repository = origin;
  // A root commit has no parents and says so by omission rather than by
  // carrying an empty list.
  if (facts.parents.length > 0) action.parents = facts.parents;

  // The same agent's previous receipt comes first, then the prompt. The
  // first receipt an agent ever signs has no predecessor and says so by
  // omission.
  const inputs = [
    ...(previous === undefined ? [] : [{ kind: PREVIOUS_RECEIPT, digest: previous }]),
    ...(options.prompt === undefined ? [] : [{ kind: 'prompt', digest: digestOf(options.prompt) }]),
  ];

  const environment: Record<string, unknown> = { runtime: options.runtime ?? defaultRuntime() };

  return {
    receipt_version: '0.1',
    agent: identity.id,
    timestamp: timestampOf(now),
    task: { description: options.task },
    action: action as ReceiptCore['action'],
    inputs,
    outputs: [{ kind: 'commit', digest: facts.object_digest, ref: facts.commit }],
    environment,
    policy: null,
  };
}

export async function emit(identity: IdentityFile, options: EmitOptions, io: EmitIo, previous?: string): Promise<Receipt> {
  const facts = await commitFacts(io, options.repo, options.commit);
  const origin = await originOf(io, options.repo);
  const core = buildCore(identity, facts, options, origin, io.now(), previous);
  return agentSign(core, identity.private_jwk);
}

// Appends rather than replaces, so receipts from other agents, or from an
// earlier run, stay on the commit. Each receipt is one line; git puts a blank
// line between appended entries and readers skip it.
export async function attachNote(io: EmitIo, repo: string, receipt: Receipt): Promise<void> {
  const commit = String((receipt.action as Record<string, unknown>).commit);
  await io.git(['-C', repo, 'notes', `--ref=${NOTES_REF}`, 'append', '-m', JSON.stringify(receipt), commit]);
}

interface ParsedEmitArgs {
  options: EmitOptions;
  error?: string;
}

const FLAGS = new Set(['--task', '--repo', '--commit', '--prompt', '--runtime', '--out']);
const SWITCHES = new Set(['--json', '--note']);

export function parseEmitArgs(args: string[]): ParsedEmitArgs {
  const options: EmitOptions = { task: '', repo: '.', commit: 'HEAD' };
  const fail = (error: string): ParsedEmitArgs => ({ options, error });
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i] as string;
    if (SWITCHES.has(flag)) {
      if (flag === '--json') options.json = true;
      else options.note = true;
      continue;
    }
    if (!FLAGS.has(flag)) return fail(`unknown argument: ${flag}`);
    const value = args[i + 1];
    if (value === undefined || value.startsWith('--')) return fail(`${flag} needs a value`);
    i += 1;
    if (flag === '--task') options.task = value;
    else if (flag === '--repo') options.repo = value;
    else if (flag === '--commit') options.commit = value;
    else if (flag === '--prompt') options.prompt = value;
    else if (flag === '--runtime') options.runtime = value;
    else options.out = value;
  }
  if (options.task === '') return fail('--task is required: say what the work was');
  return { options };
}

export async function runEmit(args: string[], home: string, io: EmitIo): Promise<number> {
  const { options, error } = parseEmitArgs(args);
  if (error !== undefined) {
    io.stderr(error);
    io.stderr(EMIT_USAGE);
    return 2;
  }

  let identity: IdentityFile;
  try {
    identity = readIdentity(home);
  } catch (problem) {
    io.stderr(problem instanceof Error ? problem.message : String(problem));
    io.stderr('run agectl identity init first');
    return 2;
  }

  // Reading the head and recording the receipt happen under one lock, or two
  // emits at once would both claim the same predecessor and fork the chain.
  let receipt: Receipt;
  let previous: string | undefined;
  const text = (value: Receipt) => `${JSON.stringify(value, null, 2)}\n`;
  try {
    receipt = await withChainLock(home, async () => {
      previous = chainHead(home, identity.id);
      const signed = await emit(identity, options, io, previous);
      // Recorded before it is delivered anywhere. If a delivery below fails,
      // the receipt still exists in the agent's own history, and the next
      // receipt still links to something the agent has a record of.
      appendToChain(home, signed);
      return signed;
    });
  } catch (problem) {
    io.stderr(problem instanceof Error ? problem.message : String(problem));
    return 2;
  }

  const commit = String((receipt.action as Record<string, unknown>).commit);
  if (options.out !== undefined) {
    try {
      await io.writeFile(options.out, text(receipt));
    } catch (problem) {
      io.stderr(`cannot write ${options.out}: ${problem instanceof Error ? problem.message : String(problem)}`);
      io.stderr(`the receipt is signed and kept in this agent's log; agectl log --json shows it (${receipt.id})`);
      return 2;
    }
  }
  if (options.note) {
    try {
      await attachNote(io, options.repo, receipt);
    } catch (problem) {
      io.stderr(`cannot attach the receipt to ${commit.slice(0, 7)}: ${problem instanceof Error ? problem.message : String(problem)}`);
      io.stderr(`the receipt is signed and kept in this agent's log; agectl log --json shows it (${receipt.id})`);
      return 2;
    }
  }

  if (options.out === undefined && !options.note) {
    io.stdout(text(receipt).trimEnd());
    return 0;
  }
  if (options.json) return 0;

  io.stdout('Receipt emitted');
  io.stdout(`  id      ${receipt.id}`);
  io.stdout(`  agent   ${identity.id}`);
  io.stdout(`  commit  ${commit.slice(0, 7)}`);
  io.stdout(`  follows ${previous ?? "nothing, this agent's first receipt"}`);
  if (options.out !== undefined) io.stdout(`  file    ${options.out}`);
  if (options.note) io.stdout(`  note    ${NOTES_REF} on ${commit.slice(0, 7)}`);
  io.stdout('');
  io.stdout('It is unregistered, which is valid. Verify it with:');
  if (options.note) io.stdout(`  agectl verify --commit ${commit.slice(0, 7)} --repo ${options.repo}`);
  else io.stdout(`  agectl verify ${options.out} --repo ${options.repo}`);
  if (options.note) {
    io.stdout('Notes travel only when pushed. Share it with:');
    io.stdout(`  git push origin ${NOTES_REF}`);
  }
  return 0;
}

// Kept so the public key is part of this module's surface: an emitted receipt
// embeds it, and a caller may want it without reaching into identity.ts.
export { publicJwkOf };
