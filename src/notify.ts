import { createHmac } from 'node:crypto';
import { z } from 'zod';
import type { ComponentResult } from './cloudflare.ts';

export type Outcome = 'shipped' | 'rolled-back' | 'failed' | 'blocked';

export type CommitSummary = { sha: string; message: string; author: string; url: string };

// A file changed between two commits, as GitHub's compare reports it.
export type ChangedFile = { filename: string; status: string; previousFilename?: string };

export type Comparison = { totalCommits: number; url: string; commits: CommitSummary[]; files?: ChangedFile[] };

// The message the ideaSquared bot turns into a Discord embed (POST /ship).
export type ShipReport = {
  version: 1;
  project: string;
  product: string;
  repository: string;
  environment: string;
  outcome: Outcome;
  actor: string;
  at: string;
  sha: string;
  // The product's version, e.g. `v1.0.0-beta.3` or `v1.0.0-beta.3 + 5 commits` (`version` is this format's own).
  productVersion?: string;
  previousSha: string | null;
  compareUrl: string | null;
  runUrl: string;
  totalCommits: number;
  commits: CommitSummary[];
  components: ComponentResult[];
  failures: string[];
  // Set when `ship break-glass` deployed it, outside GitHub Actions.
  breakGlass?: BreakGlassNote;
};

export type BreakGlassNote = { reason: string; approvedBy: string };

const MAX_COMMITS = 10;

export function outcomeOf(results: readonly ComponentResult[]): Outcome {
  if (results.every((result) => result.status === 'deployed')) return 'shipped';
  if (results.some((result) => result.status === 'rolled-back')) return 'rolled-back';
  return 'failed';
}

// What a repo that deploys with its own workflow says it did, one entry per component. The bot clips what it
// shows further; these limits only stop something that can't be a component list.
const ComponentsSchema = z
  .array(
    z.object({
      name: z.string().trim().min(1).max(256),
      status: z.enum(['deployed', 'failed', 'rolled-back', 'skipped']),
      url: z
        .url({ protocol: /^https?$/ })
        .max(2048)
        .optional(),
      detail: z.string().max(1024).optional(),
    }),
  )
  .max(50);

// Reads `report.yml`'s `components` input. No components when it is empty or unusable; `problem` says why it is unusable.
export function componentsFromInput(value: string | undefined): { components: ComponentResult[]; problem?: string } {
  if (!value?.trim()) return { components: [] };
  let json: unknown;
  try {
    json = JSON.parse(value);
  } catch {
    // Not passing on the parser's message: it quotes the input.
    return { components: [], problem: 'not valid JSON' };
  }
  const result = ComponentsSchema.safeParse(json);
  if (result.success) return { components: result.data };
  const [issue] = result.error.issues;
  return { components: [], problem: `${issue?.path.join('.') || '(root)'}: ${issue?.message}` };
}

export type ReportInput = {
  project: string;
  product: string;
  repository: string;
  environment: string;
  outcome: Outcome;
  actor: string;
  at: Date;
  sha: string;
  runUrl: string;
  productVersion?: string;
  previousSha?: string;
  comparison?: Comparison;
  components?: ComponentResult[];
  failures?: string[];
  breakGlass?: BreakGlassNote;
};

export function buildReport(input: ReportInput): ShipReport {
  return {
    version: 1,
    project: input.project,
    product: input.product,
    repository: input.repository,
    environment: input.environment,
    outcome: input.outcome,
    actor: input.actor,
    at: input.at.toISOString(),
    sha: input.sha,
    ...(input.productVersion ? { productVersion: input.productVersion } : {}),
    previousSha: input.previousSha ?? null,
    compareUrl: input.comparison?.url ?? null,
    runUrl: input.runUrl,
    totalCommits: input.comparison?.totalCommits ?? 0,
    // Newest first, like a changelog.
    commits: [...(input.comparison?.commits ?? [])].reverse().slice(0, MAX_COMMITS),
    components: input.components ?? [],
    failures: input.failures ?? [],
    ...(input.breakGlass ? { breakGlass: input.breakGlass } : {}),
  };
}

export function signBody(secret: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

// Posts the report. Never throws: a Discord message must not decide whether a deploy passed.
export async function sendReport(url: string, secret: string, report: ShipReport, fetchImpl: typeof fetch = fetch): Promise<{ ok: boolean; detail: string }> {
  const body = JSON.stringify(report);
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ship-signature-256': signBody(secret, body) },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) return { ok: true, detail: 'Discord message sent' };
    const text = await response.text().catch(() => '');
    return { ok: false, detail: `bot answered HTTP ${response.status}: ${text.slice(0, 200)}` };
  } catch (error) {
    // fetch puts the URL in some errors (e.g. "Failed to parse URL from ..."), and it is a secret.
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, detail: message.replaceAll(url, '[webhook url]') };
  }
}

// Who a deploy is credited to. A deploy that runs because something was merged to the default branch is
// automatic, so it is credited to GitHub Actions; `ship deploy` and `ship rollback` name the person who ran them.
export const shipActor = (eventName: string | undefined, actor: string): string => (eventName === 'push' ? 'GitHub Actions' : actor);
