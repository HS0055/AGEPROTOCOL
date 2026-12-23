import { appendFileSync, chmodSync, closeSync, existsSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { verifyReceipt, type Receipt } from '@ageprotocol/receipts';

// Where a receipt lives: the git note on the commit it describes, one JSON
// object per line, so several receipts can sit on one commit.
export const NOTES_REF = 'refs/notes/age';

// The link from a receipt to the same agent's previous one. v0.1 needs only a
// string kind and digest on an input, and artifact entries are open-ended, so
// this is a convention on the frozen format rather than a change to it. The
// digest is the previous receipt's id, which covers its core only: a registry
// countersignature added later changes the signature array and not the id, so
// registering a receipt never breaks the chain that runs through it.
export const PREVIOUS_RECEIPT = 'previous_receipt';

const RECEIPT_ID = /^sha256:[0-9a-f]{64}$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface PreviousLink {
  // Undefined when the receipt is the first in its agent's chain.
  digest?: string;
  // Set when the receipt names its predecessor in a way the convention does
  // not allow. A receipt that claims two predecessors, or one that is not a
  // receipt id, states something about its history that cannot be true.
  problem?: string;
}

export function previousOf(receipt: unknown): PreviousLink {
  const inputs = isObject(receipt) ? receipt.inputs : undefined;
  if (!Array.isArray(inputs)) return {};
  const links = inputs.filter((input) => isObject(input) && input.kind === PREVIOUS_RECEIPT) as Record<string, unknown>[];
  if (links.length === 0) return {};
  if (links.length > 1) return { problem: `names ${links.length} previous receipts, not one` };
  const digest = links[0]?.digest;
  if (typeof digest !== 'string' || !RECEIPT_ID.test(digest)) return { problem: 'names a previous receipt whose digest is not a receipt id' };
  return { digest };
}

export interface Line {
  number: number;
  text: string;
  value?: unknown;
  error?: string;
}

// Blank lines are skipped, because git notes append puts one between entries.
// Every other line is kept, including one that is not JSON: a reader reports
// it rather than silently dropping something it was handed.
export function parseLines(text: string): Line[] {
  const lines: Line[] = [];
  text.split('\n').forEach((raw, index) => {
    const line = raw.trim();
    if (line === '') return;
    try {
      lines.push({ number: index + 1, text: line, value: JSON.parse(line) as unknown });
    } catch {
      lines.push({ number: index + 1, text: line, error: 'not JSON' });
    }
  });
  return lines;
}

// The agent's own history, beside its identity. Every receipt the agent signs
// is appended before it is delivered anywhere, so a delivery that fails
// afterwards never leaves the chain pointing at a receipt the agent has no
// record of: the next receipt still links to it, and it is still here.
export function chainPath(home: string): string {
  return join(home, 'receipts.jsonl');
}

export function readChain(home: string): Line[] {
  const path = chainPath(home);
  if (!existsSync(path)) return [];
  return parseLines(readFileSync(path, 'utf8'));
}

// The id of this agent's most recent receipt. Only this agent's: a home whose
// identity was replaced still holds the old agent's receipts, and the new
// agent's first receipt must not claim to follow them.
export function chainHead(home: string, agent: string): string | undefined {
  const lines = readChain(home);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const value = lines[i]?.value;
    if (isObject(value) && value.agent === agent && typeof value.id === 'string') return value.id;
  }
  return undefined;
}

export function appendToChain(home: string, receipt: unknown): void {
  const path = chainPath(home);
  appendFileSync(path, `${JSON.stringify(receipt)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 60_000;

// Two emits that both read the head before either appends would each claim
// the same predecessor, and an honest agent would fork its own chain. Reading
// the head and appending the receipt therefore happen under one lock. A lock
// older than a minute is from an emit that died, and is taken over.
export async function withChainLock<T>(home: string, run: () => Promise<T>): Promise<T> {
  const lock = join(home, 'receipts.lock');
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx', 0o600));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          rmSync(lock, { force: true });
          continue;
        }
      } catch {
        continue; // released between the open and the stat
      }
      if (Date.now() > deadline) {
        throw new Error(`another agectl emit holds ${lock}; if none is running, remove that file`);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  try {
    return await run();
  } finally {
    rmSync(lock, { force: true });
  }
}

// ---- Walking a chain ------------------------------------------------------

export interface ChainEntry {
  index: number;
  id: string;
  agent: string;
  timestamp: string;
  commit?: string;
  task?: string;
  follows?: string;
  // Integrity, agent signature and agent identity. Registry entries are not
  // judged here; agectl verify judges them, with the registry's key.
  valid: boolean;
  invalid_reason?: string;
  // Where the receipt was found, when that is a commit's note.
  attached_to?: string;
}

export interface AgentChain {
  agent: string;
  intact: boolean;
  receipts: ChainEntry[];
  problems: string[];
  notes: string[];
}

export interface Found {
  value: unknown;
  // The commit whose note held it, for receipts read from a repository.
  attachedTo?: string;
  where: string;
}

const JUDGED = new Set(['integrity', 'agent_signature', 'agent_identity']);

function judge(receipt: unknown): { valid: boolean; reason?: string } {
  // verifyReceipt answers for any input, as the specification requires.
  const failed = verifyReceipt(receipt as Receipt).checks.find((check) => JUDGED.has(check.name) && check.status !== 'pass');
  return failed === undefined ? { valid: true } : { valid: false, reason: `${failed.name}: ${failed.detail}` };
}

function short(id: string): string {
  return id.slice(0, 'sha256:'.length + 12);
}

// complete: the receipts are an agent's whole history (its own log), so a
// link to a receipt that is not here is a break. Otherwise they are what one
// repository holds, and a link to a receipt in another repository is expected.
export function walkChains(found: Found[], options: { complete: boolean }): { chains: AgentChain[]; unreadable: string[] } {
  const unreadable: string[] = [];
  const byId = new Map<string, { found: Found; receipt: Record<string, unknown> }>();
  // Every place each receipt was found. The chain needs each receipt once, but
  // each placement has to be judged: a receipt describes exactly one commit,
  // so a copy on any other commit is misplaced. Keeping only the first copy
  // seen let a genuine receipt vouch for a misplaced copy of itself.
  const placements = new Map<string, Found[]>();
  for (const item of found) {
    const receipt = item.value;
    if (!isObject(receipt) || typeof receipt.id !== 'string' || typeof receipt.agent !== 'string') {
      unreadable.push(`${item.where} is not a receipt`);
      continue;
    }
    placements.set(receipt.id, [...(placements.get(receipt.id) ?? []), item]);
    const action = isObject(receipt.action) ? receipt.action : {};
    const kept = byId.get(receipt.id);
    // Prefer the placement on the commit the receipt describes, so the entry
    // shown is the right one whichever order git listed the notes in.
    if (kept === undefined || (kept.found.attachedTo !== action.commit && item.attachedTo === action.commit)) {
      byId.set(receipt.id, { found: item, receipt });
    }
  }

  const agents = new Map<string, { found: Found; receipt: Record<string, unknown> }[]>();
  for (const entry of byId.values()) {
    const agent = entry.receipt.agent as string;
    agents.set(agent, [...(agents.get(agent) ?? []), entry]);
  }

  const chains: AgentChain[] = [];
  for (const [agent, entries] of agents) {
    const problems: string[] = [];
    const notes: string[] = [];
    const children = new Map<string, typeof entries>();
    const starts: typeof entries = [];
    const timeOf = (entry: (typeof entries)[number]) => (typeof entry.receipt.timestamp === 'string' ? entry.receipt.timestamp : '');
    const byTime = (a: (typeof entries)[number], b: (typeof entries)[number]) => timeOf(a).localeCompare(timeOf(b));

    for (const entry of entries) {
      const id = entry.receipt.id as string;
      const link = previousOf(entry.receipt);
      if (link.problem !== undefined) {
        problems.push(`${short(id)} ${link.problem}`);
        starts.push(entry);
        continue;
      }
      if (link.digest === undefined) {
        starts.push(entry);
        continue;
      }
      const target = byId.get(link.digest);
      if (target === undefined) {
        if (options.complete) problems.push(`${short(id)} follows ${short(link.digest)}, which is not in the log: the chain has a gap`);
        else notes.push(`${short(id)} follows ${short(link.digest)}, which is not in this repository`);
        starts.push(entry);
        continue;
      }
      if (target.receipt.agent !== agent) {
        problems.push(`${short(id)} follows ${short(link.digest)}, a receipt by another agent`);
        starts.push(entry);
        continue;
      }
      children.set(link.digest, [...(children.get(link.digest) ?? []), entry]);
    }

    // Only a receipt with no predecessor starts a chain. Two of them means the
    // agent began its history twice, which one log under one lock never does.
    const firsts = starts.filter((entry) => previousOf(entry.receipt).digest === undefined && previousOf(entry.receipt).problem === undefined);
    if (firsts.length > 1) problems.push(`${firsts.length} receipts each claim to be this agent's first`);
    for (const [parent, kids] of children) {
      if (kids.length > 1) problems.push(`${kids.length} receipts all follow ${short(parent)}: the chain forks`);
    }

    const ordered: ChainEntry[] = [];
    const visited = new Set<string>();
    const record = (entry: (typeof entries)[number]) => {
      const id = entry.receipt.id as string;
      const verdict = judge(entry.receipt);
      const action = isObject(entry.receipt.action) ? entry.receipt.action : {};
      const task = isObject(entry.receipt.task) ? entry.receipt.task : {};
      const item: ChainEntry = {
        index: ordered.length + 1,
        id,
        agent,
        timestamp: timeOf(entry),
        follows: previousOf(entry.receipt).digest,
        valid: verdict.valid,
      };
      if (typeof action.commit === 'string') item.commit = action.commit;
      if (typeof task.description === 'string') item.task = task.description;
      if (verdict.reason !== undefined) item.invalid_reason = verdict.reason;
      if (entry.found.attachedTo !== undefined) item.attached_to = entry.found.attachedTo;
      const misplaced = new Set((placements.get(id) ?? [])
        .map((place) => place.attachedTo)
        .filter((commit): commit is string => commit !== undefined && commit !== action.commit));
      for (const commit of misplaced) {
        problems.push(`${short(id)} describes ${String(action.commit).slice(0, 7)} but is attached to ${commit.slice(0, 7)}`);
      }
      if (!verdict.valid) problems.push(`${short(id)} does not verify (${verdict.reason ?? 'unknown'})`);
      ordered.push(item);
    };
    // Iterative, so a long history cannot exhaust the stack. Children are
    // pushed latest first so the earliest is walked first.
    const walk = (start: (typeof entries)[number]) => {
      const stack = [start];
      while (stack.length > 0) {
        const entry = stack.pop() as (typeof entries)[number];
        const id = entry.receipt.id as string;
        if (visited.has(id)) continue;
        visited.add(id);
        record(entry);
        stack.push(...[...(children.get(id) ?? [])].sort(byTime).reverse());
      }
    };
    for (const start of starts.sort(byTime)) walk(start);

    // Every receipt has exactly one predecessor, so one that no walk reached
    // is on a loop. Real ids cannot form one, since each id hashes a core that
    // already contains its link, but a receipt can claim any id it likes.
    // Nothing is left out of the report for being strange.
    const unreached = entries.filter((entry) => !visited.has(entry.receipt.id as string)).sort(byTime);
    if (unreached.length > 0) problems.push(`${unreached.length} receipts link to each other in a loop, which real receipt ids cannot do`);
    for (const entry of unreached) walk(entry);

    chains.push({ agent, intact: problems.length === 0, receipts: ordered, problems, notes });
  }
  chains.sort((a, b) => (a.receipts[0]?.timestamp ?? '').localeCompare(b.receipts[0]?.timestamp ?? ''));
  return { chains, unreadable };
}
