// `ship break-glass`: deploy from this machine when GitHub Actions can't. It skips the gate, so someone has
// to approve it in Discord first (the ideaSquared bot posts the buttons), and everyone sees what it skipped.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { deployComponents } from "./cloudflare.js";
import { approve, pickEnvironment, printCommits, printMigrations } from "./commands.js";
import { describeFreeze, freezeFailure, readFreeze } from "./freeze.js";
import { evaluateGate } from "./gate.js";
import { buildReport, outcomeOf, sendReport, signBody } from "./notify.js";
import { smokeAfterDeploy } from "./smoke.js";
export const BOT_URL = 'https://ideasquared-bot.idea-squared.workers.dev';
export const BREAK_GLASS_SECRET = 'SHIP_BREAK_GLASS_SECRET';
// Break-glass deploys are recorded in a GitHub Environment of their own. The commit may never reach the default
// branch: recorded as a normal deploy, it would make every later one "not built on what is live", and it would
// count as tested on staging for a production that `requires` it.
export const breakGlassEnvironment = (environment) => `${environment}-break-glass`;
const RequestedSchema = z.object({ id: z.string().min(1) });
const StatusSchema = z.object({ status: z.enum(['pending', 'approved', 'denied', 'expired']), by: z.string().optional() });
// The bot answered, and the answer was no: asking again won't change it.
export class ApprovalBotError extends Error {
}
function explain(status, body) {
    if (status === 401)
        return `the bot refused the signature. ${BREAK_GLASS_SECRET} here must be the same value as on the bot.`;
    if (status === 404)
        return `the bot doesn't know this project or doesn't have break glass yet: ${body.slice(0, 200)}`;
    return `the bot answered HTTP ${status}: ${body.slice(0, 200)}`;
}
export function createApprovalBot(baseUrl, secret, fetchImpl = fetch) {
    async function post(path, payload, schema) {
        const body = JSON.stringify(payload);
        const response = await fetchImpl(`${baseUrl}${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-ship-signature-256': signBody(secret, body) },
            body,
            signal: AbortSignal.timeout(15_000),
        });
        if (response.ok)
            return schema.parse(await response.json());
        const message = explain(response.status, await response.text().catch(() => ''));
        throw response.status < 500 && response.status !== 429 ? new ApprovalBotError(message) : new Error(message);
    }
    return {
        request: async (request) => (await post('/break-glass', request, RequestedSchema)).id,
        status: (id) => post('/break-glass/status', { id }, StatusSchema),
        report: (id, report) => sendReport(`${baseUrl}/break-glass/${encodeURIComponent(id)}/report`, secret, report, fetchImpl),
    };
}
const short = (sha) => sha.slice(0, 7);
const messageOf = (error) => (error instanceof Error ? error.message : String(error));
const isLive = (deployment) => ['success', 'inactive', 'error'].includes(deployment.state);
// The break-glass deploy running in the environment, unless a normal deploy has replaced it since.
export async function liveBreakGlass(client, environment, since) {
    const newest = (await client.deployments(breakGlassEnvironment(environment), 20)).find(isLive);
    return newest && (!since || Date.parse(newest.createdAt) > Date.parse(since)) ? newest : undefined;
}
async function liveSha(client, environment) {
    const normal = (await client.deployments(environment, 20)).find(isLive);
    return (await liveBreakGlass(client, environment, normal?.createdAt))?.sha ?? normal?.sha;
}
// Each failure explains how to fix it; only what is wrong matters here.
const ruleOf = (failure) => failure.split('. ')[0] ?? failure;
async function waitForAnswer(ctx, id, options) {
    const deadline = options.now().getTime() + (options.waitMs ?? 16 * 60_000);
    const look = async () => {
        const answer = await options.bot.status(id).catch((error) => {
            if (error instanceof ApprovalBotError)
                throw error;
            // A dropped connection isn't an answer: keep asking until the time is up.
            return { status: 'pending' };
        });
        if (answer.status !== 'pending')
            return answer;
        if (options.now().getTime() >= deadline)
            return { status: 'expired' };
        await options.sleep(options.pollMs ?? 3000);
        return look();
    };
    ctx.print(`⏳ ${ctx.style.warn('Waiting for someone to approve it in Discord (15 minutes at most)…')}`);
    return look();
}
const namesAccount = (folder) => ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml']
    .map((file) => join(folder, file))
    .some((file) => existsSync(file) && /account_id/.test(readFileSync(file, 'utf8')));
// Gets the clean copy ready to deploy. Done before asking Discord, so an approval is never spent on a machine
// that can't deploy.
async function readyToDeploy(ctx, path, options) {
    const s = ctx.style;
    const install = await options.run('pnpm', ['install', '--frozen-lockfile'], path);
    if (install.code !== 0) {
        ctx.print(`❌ ${s.bad('pnpm install failed, so there is nothing to deploy. Its output is above.')}`);
        return false;
    }
    const [worker] = Object.values(ctx.manifest.components);
    const cwd = worker?.type === 'cloudflare-worker' ? `${path}/${worker.path}` : path;
    const login = await options.run('pnpm', ['exec', 'wrangler', 'whoami'], cwd);
    if (login.code !== 0 || /not authenticated/i.test(login.output)) {
        ctx.print(`🔑 ${s.bad('Not signed in to Cloudflare. Run `pnpm exec wrangler login`, or set CLOUDFLARE_API_TOKEN, then try again.')}`);
        return false;
    }
    // With several accounts wrangler asks which one, and here it can't.
    const accounts = new Set(login.output.match(/\b[0-9a-f]{32}\b/g) ?? []);
    if (accounts.size <= 1 || options.accountId || namesAccount(cwd))
        return true;
    ctx.print(`🔑 ${s.bad(`Your Cloudflare login has ${accounts.size} accounts. Set CLOUDFLARE_ACCOUNT_ID to the one ${ctx.manifest.product} is in, then try again.`)}`);
    return false;
}
export async function breakGlass(ctx, environment, options) {
    const { client, manifest, head: sha, style: s } = ctx;
    const env = pickEnvironment(manifest, environment);
    const reason = options.reason?.trim();
    if (!reason)
        throw new Error('Breaking glass needs a reason everyone can see: --reason "…".');
    if (!ctx.canWrite)
        throw new Error('Breaking glass needs a GitHub token. Run `gh auth login` or set GH_TOKEN.');
    const project = manifest.discord;
    if (!project)
        throw new Error('ship.yaml has no discord project, so nobody can approve this. Add `discord:` first.');
    const external = Object.entries(manifest.components).find(([, component]) => component.type === 'external');
    if (external)
        throw new Error(`'${external[0]}' is deployed by its own workflow, so ship can't deploy it from here.`);
    // Unlike the gate's other rules, a freeze is someone saying "not now", and it can be lifted without Actions.
    const freeze = await readFreeze(client);
    if (freeze && freezeFailure(freeze, env)) {
        describeFreeze(ctx, freeze).forEach((line) => ctx.print(line));
        ctx.print(`⛔ ${s.bad(`${env} is frozen, and break glass doesn't skip a freeze.`)} Lift it with ship unfreeze ${manifest.product} ${env}.`);
        return 1;
    }
    const requires = manifest.environments[env]?.requires ?? [];
    const [onDefaultBranch, checkRuns, deployedTo, live, actor] = await Promise.all([
        client.isOnBranch(sha, ctx.defaultBranch).catch((error) => {
            throw new Error(`Could not find ${short(sha)} on GitHub. Push it first, so there is a record of what was deployed. (${messageOf(error)})`);
        }),
        manifest.checks.length > 0 ? client.checkRuns(sha) : Promise.resolve([]),
        client.deployedTo(sha, requires),
        liveSha(client, env),
        client.currentUser(),
    ]);
    const comparison = live && live !== sha ? await client.compare(live, sha).catch(() => undefined) : undefined;
    const relation = live && live !== sha ? await client.relation(live, sha).catch(() => undefined) : undefined;
    const gate = evaluateGate(manifest, env, {
        sha,
        defaultBranch: ctx.defaultBranch,
        onDefaultBranch,
        checkRuns,
        deployedTo,
        live: live && relation ? { sha: live, relation } : undefined,
    });
    const bypassed = gate.failures.map(ruleOf);
    ctx.print(`🧨 ${s.bad(`Break glass: deploys ${short(sha)} (${options.branch}) to ${env} from this machine, without GitHub Actions.`)}`);
    if (comparison) {
        ctx.print(`📦 ${s.sha(short(live ?? ''))} → ${s.sha(short(sha))} · ${s.warn(`${comparison.totalCommits} commits`)}`);
        printCommits(ctx, comparison.commits, comparison.totalCommits, 10);
        printMigrations(ctx, comparison);
    }
    if (bypassed.length > 0) {
        ctx.print(`⚠️  ${s.warn('These rules would normally stop it:')}`);
        bypassed.forEach((rule) => ctx.print(`   • ${s.warn(rule)}`));
    }
    if (options.uncommitted)
        ctx.print(`⚠️  ${s.warn('You have uncommitted changes. They are not deployed: only the commit is.')}`);
    if (!(await approve(ctx, env, `🧨 Ask Discord to approve ${s.sha(short(sha))} for ${s.env(env)}?`, options))) {
        ctx.print(`🙅 ${s.dim('Not shipped.')}`);
        return 1;
    }
    ctx.print(`📥 ${s.dim('Preparing a clean copy of the commit…')}`);
    const checkout = await options.checkout(sha);
    try {
        if (!(await readyToDeploy(ctx, checkout.path, options)))
            return 1;
        const id = await options.bot.request({
            version: 1,
            project,
            product: manifest.product,
            repository: ctx.repo,
            environment: env,
            sha,
            branch: options.branch,
            actor,
            reason,
            bypassed,
            at: options.now().toISOString(),
        });
        const answer = await waitForAnswer(ctx, id, options);
        if (answer.status !== 'approved') {
            ctx.print(`🙅 ${s.bad(answer.status === 'denied' ? `Denied by ${answer.by ?? 'someone'} in Discord.` : 'Nobody approved it in time.')} Not shipped.`);
            return 1;
        }
        ctx.print(`✅ ${s.ok(`Approved by ${answer.by ?? 'someone'} in Discord.`)}`);
        return await ship(ctx, env, checkout.path, { id, project, actor, reason, approvedBy: answer.by ?? 'unknown', live, comparison }, options);
    }
    finally {
        await checkout.remove();
    }
}
async function ship(ctx, env, path, approved, options) {
    const { client, manifest, head: sha, style: s } = ctx;
    const commitUrl = `https://github.com/${ctx.repo}/commit/${sha}`;
    // GitHub's record is for people here, not for the gate, so failing to write it never stops an emergency deploy.
    const warn = (error) => {
        ctx.print(`⚠️  ${s.warn(`GitHub did not record this deploy: ${messageOf(error)}`)}`);
        return undefined;
    };
    const deployment = await client
        .createDeployment({ sha, environment: breakGlassEnvironment(env), actor: approved.actor, production: env === 'production' })
        .catch(warn);
    const record = async (status) => {
        if (deployment !== undefined)
            await client.setDeploymentStatus(deployment, status).catch(warn);
    };
    await record({ state: 'in_progress' });
    const deployed = await deployComponents({
        manifest,
        environment: env,
        sha,
        actor: `${approved.actor} (break glass)`,
        repoRoot: path,
        run: options.run,
        fetch: options.fetch,
        sleep: options.sleep,
    }).catch(async (error) => {
        await record({ state: 'failure' });
        throw error;
    });
    const smoke = await smokeAfterDeploy(manifest, env, deployed, { fetch: options.fetch, sleep: options.sleep });
    const results = smoke ? [...deployed, smoke] : deployed;
    const shipped = results.every((result) => result.status === 'deployed');
    await record(shipped ? { state: 'success', environmentUrl: results.find((result) => result.url)?.url } : { state: smoke ? 'error' : 'failure' });
    ctx.print('');
    results.forEach((result) => ctx.print(`   ${result.status === 'deployed' ? '✅' : result.status === 'skipped' ? '⏭️ ' : '❌'} ${[result.name, result.status, result.detail].filter(Boolean).join(' · ')}`));
    const sent = await options.bot.report(approved.id, buildReport({
        project: approved.project,
        product: manifest.product,
        repository: ctx.repo,
        environment: env,
        outcome: outcomeOf(results),
        actor: approved.actor,
        at: options.now(),
        sha,
        // Not knowing the version only leaves it out of the message.
        productVersion: await ctx.client.version(sha).catch(() => undefined),
        runUrl: commitUrl,
        previousSha: approved.live,
        comparison: approved.comparison,
        components: results,
        breakGlass: { reason: approved.reason, approvedBy: approved.approvedBy },
    }));
    if (!sent.ok)
        ctx.print(`⚠️  ${s.warn(`Discord message not sent: ${sent.detail}`)}`);
    ctx.print(shipped ? `🧨 ${s.ok(`Shipped ${short(sha)} to ${env} by break glass.`)}` : `💥 ${s.bad(`Break glass to ${env} failed.`)}`);
    if (shipped)
        ctx.print(`   ${s.dim(`Once Actions works again, merge it and run ship deploy ${manifest.product} ${env} to get back to normal.`)}`);
    return shipped ? 0 : 1;
}
