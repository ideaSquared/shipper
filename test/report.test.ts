import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShipReport } from '../src/notify.ts';

// The retries of a failing smoke check wait for real.
vi.mock('node:timers/promises', () => ({ setTimeout: async () => undefined }));

const SMOKE_URL = 'https://app.example.com/health';
const MANIFEST = `
product: adopt-dont-shop
discord: ads
environments:
  staging: {}
components:
  stack: { type: external, workflow: .github/workflows/deploy.yml }
smoke:
  staging: [${SMOKE_URL}]
`;

const LIST = [
  { name: 'service-auth', status: 'deployed', detail: 'healthy' },
  { name: 'service-pets', status: 'rolled-back', detail: 'back on its previous version', url: 'https://pets.example.com' },
  { name: 'service-chat', status: 'failed' },
  { name: 'app-client', status: 'skipped', detail: 'unchanged' },
];
const FALLBACK = [{ name: 'deploy', status: 'deployed', detail: 'deploy job: success' }];

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ship-report-'));
  writeFileSync(join(dir, 'ship.yaml'), MANIFEST);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

// Runs `node src/main.ts report staging` in this process, with GitHub, the bot and the smoke URL faked.
async function runReport(components: string | undefined, { outcome = 'success', smokeStatus = 200, github = {} as Record<string, unknown> } = {}) {
  const summary = join(dir, 'summary.md');
  const env = {
    SHIP_REPO_ROOT: dir,
    GITHUB_REPOSITORY: 'acme/app',
    SHIP_SHA: 'bbbbbbb1234567890bbbbbbb1234567890bbbbbb',
    GITHUB_RUN_ID: '42',
    GITHUB_STEP_SUMMARY: summary,
    GITHUB_TOKEN: 't',
    SHIP_VERSION: 'v1.0.0',
    SHIP_NOTIFY_URL: 'https://bot.example.com/ship',
    SHIP_NOTIFY_SECRET: 's3cret',
    SHIP_OUTCOME: outcome,
    SHIP_COMPONENTS: components,
  };
  Object.entries(env).forEach(([name, value]) => vi.stubEnv(name, value));
  const sent: ShipReport[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === env.SHIP_NOTIFY_URL) sent.push(JSON.parse(String(init?.body)));
    if (url === SMOKE_URL) return new Response('', { status: smokeStatus });
    const route = Object.keys(github).find((path) => url.startsWith(`https://api.github.com/repos/acme/app${path}`));
    return new Response(JSON.stringify(route ? github[route] : []));
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  process.argv = ['node', 'src/main.ts', 'report', 'staging'];
  const code = await new Promise<number>((resolve, reject) => {
    // `exit` never returns, which a mock that lets the test go on cannot satisfy.
    vi.spyOn(process, 'exit').mockImplementation(((exitCode: number) => resolve(exitCode)) as typeof process.exit);
    vi.resetModules();
    import('../src/main.ts').catch(reject);
  });
  const lines = log.mock.calls.map(([line]) => String(line));
  return {
    code,
    report: sent[0],
    summary: readFileSync(summary, 'utf8'),
    warnings: lines.filter((line) => line.startsWith('::warning')),
  };
}

describe('report', () => {
  it("lists the caller's components in the message and the job summary", async () => {
    const { code, report, summary, warnings } = await runReport(JSON.stringify(LIST));
    expect(code).toBe(0);
    expect(report?.components).toEqual(LIST);
    expect(summary).toContain('| service-pets | rolled-back | https://pets.example.com | back on its previous version |');
    expect(summary).not.toContain('| deploy |');
    expect(warnings).toEqual([]);
  });

  it('takes the outcome from the deploy job, not from the components', async () => {
    expect((await runReport(JSON.stringify(LIST))).report?.outcome).toBe('shipped');
    expect((await runReport(JSON.stringify(LIST.slice(0, 1)), { outcome: 'failure' })).report?.outcome).toBe('failed');
  });

  it('keeps the deploy job line when the job failed and no component says why', async () => {
    const healthy = [LIST[0], LIST[3]];
    const { report } = await runReport(JSON.stringify(healthy), { outcome: 'failure' });
    expect(report?.components).toEqual([...healthy, { name: 'deploy', status: 'failed', detail: 'deploy job: failure' }]);
    expect((await runReport(JSON.stringify(LIST), { outcome: 'failure' })).report?.components).toEqual(LIST);
  });

  it.each([undefined, '', ' ', '[]'])('reports the deploy job alone, without a warning, for %j', async (components) => {
    const { code, report, summary, warnings } = await runReport(components);
    expect(code).toBe(0);
    expect(report).toMatchObject({ outcome: 'shipped', components: FALLBACK });
    expect(summary).toContain('| deploy | deployed |  | deploy job: success |');
    expect(warnings).toEqual([]);
  });

  it.each([
    ['invalid JSON', '[{"name":"hunter2"', 'not valid JSON'],
    ['not a list', '{"name":"hunter2"}', '(root): '],
    ['an unknown status', '[{"name":"a","status":"hunter2"}]', '0.status: '],
    ['an empty name', '[{"name":" ","status":"deployed","detail":"hunter2"}]', '0.name: '],
    ['a URL that is not http(s)', '[{"name":"a","status":"deployed","url":"javascript:hunter2"}]', '0.url: '],
    ['a detail that is too long', JSON.stringify([{ name: 'a', status: 'deployed', detail: 'hunter2'.repeat(200) }]), '0.detail: '],
    ['too many entries', JSON.stringify(Array.from({ length: 51 }, () => ({ name: 'hunter2', status: 'deployed' }))), '(root): '],
  ])('warns and reports the deploy job alone for %s', async (_case, components, reason) => {
    const { code, report, warnings } = await runReport(components);
    expect(code).toBe(0);
    expect(report).toMatchObject({ outcome: 'shipped', components: FALLBACK });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`Ignored the components input, so the deploy is reported as one component: ${reason}`);
    expect(warnings[0]).not.toContain('hunter2');
  });

  it("takes what was live before from an earlier run, not from this run's record of its own commit", async () => {
    // A rollback started from main: GitHub records the run's commit (1), which is not what was live (2).
    const deployment = (id: number, letter: string) => ({ id, sha: letter.repeat(40), created_at: '2026-12-26T10:00:00Z', creator: null });
    const run = (id: number) => `https://github.com/acme/app/actions/runs/${id}`;
    const { report } = await runReport(undefined, {
      github: {
        '/deployments/1/statuses': [{ state: 'success', log_url: `${run(42)}/job/7` }],
        '/deployments/2/statuses': [{ state: 'inactive', log_url: run(41) }],
        '/deployments?': [deployment(1, 'a'), deployment(2, 'c')],
        '/compare/': { status: 'behind', total_commits: 0, html_url: 'https://github.com/acme/app/compare/c...b' },
      },
    });
    expect(report).toMatchObject({ outcome: 'shipped', sha: 'bbbbbbb1234567890bbbbbbb1234567890bbbbbb', previousSha: 'c'.repeat(40) });
  });

  // `shas[n]` is the commit the run of record n+1 started on; `reported` is what a rollback run's report job named.
  async function previousAfter(records: { sha: string; reported?: string; state?: string }[]) {
    const run = (id: number) => `https://github.com/acme/app/actions/runs/${id}`;
    // Record 0 belongs to this run (42); the rest are earlier runs, newest first.
    const ids = records.map((_, index) => 42 - index);
    const routes = records.flatMap(({ state = 'success', reported }, index) => [
      [`/deployments/${ids[index]}/statuses`, [{ state, log_url: run(ids[index] ?? 0) }]],
      [
        `/actions/runs/${ids[index]}/jobs`,
        {
          jobs: [
            { name: 'rollback', status: 'completed', conclusion: 'success' },
            { name: `report / Report (staging)${reported ? ` of ${reported}` : ''}`, status: 'completed', conclusion: 'success' },
          ],
        },
      ],
    ]);
    const list = records.map(({ sha }, index) => ({ id: ids[index], sha, created_at: '2026-12-26T10:00:00Z', creator: null }));
    const { report } = await runReport(undefined, {
      github: {
        ...Object.fromEntries(routes),
        '/deployments?': list,
        '/compare/': { status: 'ahead', total_commits: 0, html_url: 'https://github.com/acme/app/compare/x...y' },
      },
    });
    return report?.previousSha;
  }

  const THIS = 'bbbbbbb1234567890bbbbbbb1234567890bbbbbb';
  const HEAD = 'a'.repeat(40);
  const OLD = 'c'.repeat(40);
  const OLDER = 'd'.repeat(40);

  it.each([
    ['a deploy after a deploy', [{ sha: THIS }, { sha: HEAD }, { sha: OLD }], HEAD],
    ['a deploy after a rollback', [{ sha: THIS }, { sha: HEAD, reported: OLD }, { sha: HEAD }], OLD],
    ['a redeploy of the commit a rollback started from', [{ sha: THIS }, { sha: THIS, reported: OLD }, { sha: THIS }], OLD],
    ['a deploy after two rollbacks in a row', [{ sha: THIS }, { sha: HEAD, reported: OLDER }, { sha: HEAD, reported: OLD }], OLDER],
    ['a second rollback in a row', [{ sha: HEAD }, { sha: HEAD, reported: OLD }, { sha: HEAD }], OLD],
    ['a deploy after a failed rollback', [{ sha: THIS }, { sha: HEAD, reported: OLD, state: 'failure' }, { sha: OLDER }], OLDER],
    ['no earlier deploy', [{ sha: THIS }], null],
  ])('names what was really live before for %s', async (_case, records, previous) => {
    expect(await previousAfter(records)).toBe(previous);
  });

  it("warns and takes the run's commit when the earlier run can't be read", async () => {
    const { report, warnings } = await runReport(undefined, {
      github: {
        '/deployments/1/statuses': [{ state: 'success', log_url: 'https://github.com/acme/app/actions/runs/7' }],
        '/deployments?': [{ id: 1, sha: 'a'.repeat(40), created_at: '2026-12-26T10:00:00Z', creator: null }],
        // Not a jobs list, so reading the run fails.
        '/actions/runs/7/jobs': {},
      },
    });
    expect(report?.previousSha).toBe('a'.repeat(40));
    expect(warnings[0]).toContain('Could not read run 7');
  });

  it('names the reported commit in the report job, where later reports read it', () => {
    const workflow = readFileSync(new URL('../.github/workflows/report.yml', import.meta.url), 'utf8');
    expect(workflow).toContain("name: Report (${{ inputs.environment }})${{ inputs.sha != '' && format(' of {0}', inputs.sha) || '' }}");
  });

  it("adds a failed smoke check after the caller's components", async () => {
    const { code, report, summary } = await runReport(JSON.stringify(LIST), { smokeStatus: 503 });
    expect(code).toBe(1);
    expect(report?.outcome).toBe('failed');
    expect(report?.components.slice(0, -1)).toEqual(LIST);
    expect(report?.components.at(-1)).toMatchObject({ name: 'smoke', status: 'failed' });
    expect(summary).toContain('| smoke | failed |');
  });
});
