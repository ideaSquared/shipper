import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { breakGlass, createApprovalBot, type ApprovalRequest, type ApprovalStatus, type BreakGlassOptions } from '../src/break-glass.ts';
import { status, type Context } from '../src/commands.ts';
import { GitHubApiError, type DeploymentSummary, type GitHubClient, type NewDeployment, type NewDeploymentStatus } from '../src/github.ts';
import { parseManifest } from '../src/manifest.ts';
import type { ShipReport } from '../src/notify.ts';
import { commandFor } from '../src/run.ts';
import { plain } from '../src/style.ts';

const HEAD = 'cccccccc11111111cccccccc11111111cccccccc';
const LIVE = 'aaaaaaaa22222222aaaaaaaa22222222aaaaaaaa';

const MANIFEST = `
product: demo
discord: demo
checks: [test]
environments:
  staging: { wranglerEnv: staging }
  production: { requires: [staging] }
components:
  api: { type: cloudflare-worker, path: api, migrations: { d1: DB }, health: 'https://api.example.com/health' }
`;

type Setup = {
  client?: Partial<GitHubClient>;
  options?: Partial<BreakGlassOptions>;
  manifest?: string;
  answers?: ApprovalStatus[];
  // Commands (joined with spaces) that fail.
  failing?: string;
  whoami?: string;
  healthy?: boolean;
};

function setup({
  client = {},
  options = {},
  manifest = MANIFEST,
  answers = [{ status: 'approved', by: 'alex' }],
  failing,
  whoami = '',
  healthy = true,
}: Setup = {}) {
  const lines: string[] = [];
  const commands: { line: string; cwd: string }[] = [];
  const requests: ApprovalRequest[] = [];
  const reports: ShipReport[] = [];
  const created: NewDeployment[] = [];
  const statuses: NewDeploymentStatus[] = [];
  const removed: string[] = [];
  const queue = [...answers];
  const github: Partial<GitHubClient> = {
    isOnBranch: async () => false,
    checkRuns: async () => [{ name: 'test', status: 'completed', conclusion: 'failure' }],
    deployedTo: async () => [],
    deployments: async (environment): Promise<DeploymentSummary[]> =>
      environment.endsWith('-break-glass') ? [] : [{ sha: LIVE, createdAt: '2026-12-16T21:00:00Z', creator: 'octocat', state: 'success' }],
    compare: async () => ({ totalCommits: 1, url: 'u', commits: [{ sha: HEAD, message: 'fix it', author: 'octocat', url: 'u' }] }),
    relation: async () => 'ahead',
    version: async () => 'v1.0.0-beta.3 + 1 commit',
    readVariable: async () => undefined,
    currentUser: async () => 'octocat',
    createDeployment: async (deployment) => created.push(deployment),
    setDeploymentStatus: async (_id, next) => void statuses.push(next),
    ...client,
  };
  const ctx: Context = {
    client: github as GitHubClient,
    repo: 'acme/demo',
    manifest: parseManifest(manifest),
    defaultBranch: 'main',
    head: HEAD,
    print: (line) => lines.push(line),
    canWrite: true,
    timeZone: 'UTC',
    style: plain,
  };
  const all: BreakGlassOptions = {
    reason: 'Actions is down',
    branch: 'fix-it',
    uncommitted: false,
    yes: false,
    confirm: async () => true,
    ask: async () => 'demo',
    now: () => new Date('2026-12-24T01:00:00Z'),
    sleep: async () => {},
    pollMs: 0,
    bot: {
      request: async (request) => {
        requests.push(request);
        return 'req-1';
      },
      status: async () => queue.shift() ?? { status: 'pending' },
      report: async (_id, report) => {
        reports.push(report);
        return { ok: true, detail: '' };
      },
    },
    accountId: undefined,
    checkout: async () => ({ path: '/tmp/copy', remove: async () => void removed.push('/tmp/copy') }),
    run: async (command, args, cwd) => {
      const line = [command, ...args].join(' ');
      commands.push({ line, cwd });
      return { code: failing && line.includes(failing) ? 1 : 0, output: line.includes('whoami') ? whoami : '' };
    },
    fetch: async () => new Response('', { status: healthy ? 200 : 500 }),
    ...options,
  };
  return { ctx, options: all, lines, commands, requests, reports, created, statuses, removed, text: () => lines.join('\n') };
}

const deployed = (commands: readonly { line: string }[]) => commands.some(({ line }) => line.includes('wrangler deploy') || line.includes('d1 migrations'));

describe('ship break-glass', () => {
  it('deploys the commit from a clean copy once Discord approves, and reports who approved it', async () => {
    const t = setup({ answers: [{ status: 'pending' }, { status: 'approved', by: 'alex' }] });
    expect(await breakGlass(t.ctx, 'staging', t.options)).toBe(0);
    expect(t.requests[0]).toMatchObject({ environment: 'staging', sha: HEAD, branch: 'fix-it', actor: 'octocat', reason: 'Actions is down' });
    expect(t.commands.map(({ line }) => line)).toEqual([
      'pnpm install --frozen-lockfile',
      'pnpm exec wrangler whoami',
      'pnpm exec wrangler d1 migrations apply DB --remote --env staging',
      'pnpm exec wrangler deploy --message ship ccccccc by octocat (break glass) --env staging',
    ]);
    expect(t.commands.every(({ cwd }) => cwd.startsWith('/tmp/copy'))).toBe(true);
    expect(t.reports[0]).toMatchObject({
      outcome: 'shipped',
      productVersion: 'v1.0.0-beta.3 + 1 commit',
      previousSha: LIVE,
      breakGlass: { reason: 'Actions is down', approvedBy: 'alex' },
    });
    expect(t.removed).toEqual(['/tmp/copy']);
  });

  it('names every rule it skips, here and in the Discord request', async () => {
    const t = setup({ client: { relation: async () => 'behind' } });
    await breakGlass(t.ctx, 'production', t.options);
    expect(t.requests[0]?.bypassed).toEqual([
      'ccccccc is not on main',
      'ccccccc is older than aaaaaaa, which is live on production',
      "check 'test' did not pass",
      'ccccccc has not been deployed successfully to staging',
    ]);
    t.requests[0]?.bypassed.forEach((rule) => expect(t.text()).toContain(rule));
  });

  it.each([
    ['denied', [{ status: 'denied', by: 'sam' }], 'Denied by sam'],
    ['expired', [{ status: 'expired' }], 'Nobody approved it in time'],
  ] as [string, ApprovalStatus[], string][])('deploys nothing when the request is %s', async (_name, answers, message) => {
    const t = setup({ answers });
    expect(await breakGlass(t.ctx, 'staging', t.options)).toBe(1);
    expect(deployed(t.commands)).toBe(false);
    expect(t.created).toEqual([]);
    expect(t.text()).toContain(message);
    expect(t.removed).toEqual(['/tmp/copy']);
  });

  it('gives up by itself when no answer ever comes', async () => {
    const start = Date.parse('2026-12-24T01:00:00Z');
    let minutes = 0;
    const t = setup({ answers: [], options: { now: () => new Date(start + minutes * 60_000), sleep: async () => void (minutes += 1) } });
    expect(await breakGlass(t.ctx, 'staging', t.options)).toBe(1);
    expect(deployed(t.commands)).toBe(false);
  });

  it('keeps waiting through a dropped connection to the bot', async () => {
    let calls = 0;
    const t = setup();
    t.options.bot.status = async () => {
      calls += 1;
      if (calls === 1) throw new Error('fetch failed');
      return { status: 'approved', by: 'alex' };
    };
    expect(await breakGlass(t.ctx, 'staging', t.options)).toBe(0);
  });

  it('asks nobody when it is declined here, or when production is not typed back, even with --yes', async () => {
    const no = setup({ options: { confirm: async () => false } });
    expect(await breakGlass(no.ctx, 'staging', no.options)).toBe(1);
    const typo = setup({ options: { yes: true, ask: async () => 'dmeo' } });
    expect(await breakGlass(typo.ctx, 'production', typo.options)).toBe(1);
    expect([...no.requests, ...typo.requests]).toEqual([]);
  });

  it('does not skip a freeze', async () => {
    const freeze = JSON.stringify({ environments: ['staging'], reason: 'db incident', by: 'sam', at: '2026-12-24T00:00:00Z' });
    const t = setup({ client: { readVariable: async () => freeze } });
    expect(await breakGlass(t.ctx, 'staging', t.options)).toBe(1);
    expect(t.requests).toEqual([]);
    expect(t.text()).toContain('db incident');
  });

  it('refuses without a reason, a Discord project, or a commit that is on GitHub', async () => {
    const reason = setup({ options: { reason: '  ' } });
    await expect(breakGlass(reason.ctx, 'staging', reason.options)).rejects.toThrow('needs a reason');
    const discord = setup({ manifest: MANIFEST.replace('discord: demo\n', '') });
    await expect(breakGlass(discord.ctx, 'staging', discord.options)).rejects.toThrow('nobody can approve this');
    const unpushed = setup({
      client: {
        isOnBranch: async () => {
          throw new GitHubApiError('Not Found', 404);
        },
      },
    });
    await expect(breakGlass(unpushed.ctx, 'staging', unpushed.options)).rejects.toThrow('Push it first');
  });

  it('checks this machine can deploy before asking Discord', async () => {
    const install = setup({ failing: 'install' });
    expect(await breakGlass(install.ctx, 'staging', install.options)).toBe(1);
    const login = setup({ whoami: 'You are not authenticated. Please run `wrangler login`.' });
    expect(await breakGlass(login.ctx, 'staging', login.options)).toBe(1);
    expect(login.text()).toContain('Not signed in to Cloudflare');
    expect([...install.requests, ...login.requests]).toEqual([]);
  });

  it('asks which Cloudflare account to use before asking Discord, when the login has several', async () => {
    const whoami = `│ one │ ${'a'.repeat(32)} │\n│ two │ ${'b'.repeat(32)} │`;
    const unclear = setup({ whoami });
    expect(await breakGlass(unclear.ctx, 'staging', unclear.options)).toBe(1);
    expect(unclear.text()).toContain('Set CLOUDFLARE_ACCOUNT_ID');
    expect(unclear.requests).toEqual([]);
    const chosen = setup({ whoami, options: { accountId: 'a'.repeat(32) } });
    expect(await breakGlass(chosen.ctx, 'staging', chosen.options)).toBe(0);
  });

  it('rolls back and reports it when the health check fails', async () => {
    const t = setup({ healthy: false });
    expect(await breakGlass(t.ctx, 'staging', t.options)).toBe(1);
    expect(t.commands.some(({ line }) => line.includes('wrangler rollback'))).toBe(true);
    expect(t.reports[0]?.outcome).toBe('rolled-back');
    expect(t.statuses.at(-1)?.state).toBe('failure');
  });

  it('records the deploy apart from normal ones, and still ships when GitHub cannot record it', async () => {
    const t = setup();
    await breakGlass(t.ctx, 'staging', t.options);
    expect(t.created).toEqual([{ sha: HEAD, environment: 'staging-break-glass', actor: 'octocat', production: false }]);
    expect(t.statuses.map(({ state }) => state)).toEqual(['in_progress', 'success']);
    const down = setup({
      client: {
        createDeployment: async () => {
          throw new GitHubApiError('Forbidden', 403);
        },
      },
    });
    expect(await breakGlass(down.ctx, 'staging', down.options)).toBe(0);
    expect(down.text()).toContain('GitHub did not record this deploy');
  });
});

describe('ship status after a break glass', () => {
  const deployments =
    (at: string) =>
    async (environment: string): Promise<DeploymentSummary[]> =>
      environment === 'staging-break-glass'
        ? [{ sha: HEAD, createdAt: at, creator: 'octocat', state: 'success' }]
        : [{ sha: LIVE, createdAt: '2026-12-16T21:00:00Z', creator: 'octocat', state: 'success' }];

  it('says what is really running, until a normal deploy replaces it', async () => {
    const newer = setup({ client: { deployments: deployments('2026-12-24T01:00:00Z') } });
    await status(newer.ctx);
    expect(newer.text()).toContain('running ccccccc by break glass');
    const older = setup({ client: { deployments: deployments('2026-12-01T01:00:00Z') } });
    await status(older.ctx);
    expect(older.text()).not.toContain('break glass');
  });
});

describe('the approval bot client', () => {
  it('signs what it sends', async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const bot = createApprovalBot('https://bot.example.com', 'key', async (url, init) => {
      seen.push({ url: String(url), init });
      return Response.json({ status: 'approved', by: 'alex' });
    });
    expect(await bot.status('req-1')).toEqual({ status: 'approved', by: 'alex' });
    const body = String(seen[0]?.init?.body);
    expect(seen[0]?.url).toBe('https://bot.example.com/break-glass/status');
    expect(new Headers(seen[0]?.init?.headers).get('x-ship-signature-256')).toBe(`sha256=${createHmac('sha256', 'key').update(body).digest('hex')}`);
  });

  it('says what to fix when the secret is wrong', async () => {
    const bot = createApprovalBot('https://bot.example.com', 'key', async () => new Response('Invalid signature', { status: 401 }));
    await expect(bot.status('req-1')).rejects.toThrow('SHIP_BREAK_GLASS_SECRET here must be the same value');
  });
});

describe('commandFor', () => {
  it('starts pnpm through bash on Windows, with each argument kept whole', () => {
    expect(commandFor('linux', 'pnpm', ['a b'])).toEqual({ command: 'pnpm', args: ['a b'] });
    expect(commandFor('win32', 'pnpm', ['a b'])).toEqual({ command: 'bash', args: ['-c', 'exec "$0" "$@"', 'pnpm', 'a b'] });
    expect(commandFor('win32', 'bash', ['-c', 'x'])).toEqual({ command: 'bash', args: ['-c', 'x'] });
  });
});
