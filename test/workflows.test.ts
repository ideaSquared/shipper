import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { z } from 'zod';

const Step = z.object({
  id: z.string().optional(),
  uses: z.string().optional(),
  run: z.string().optional(),
  if: z.unknown().optional(),
  'continue-on-error': z.unknown().optional(),
  env: z.record(z.string(), z.string()).optional(),
  with: z.record(z.string(), z.unknown()).optional(),
});
const Workflow = z.object({
  on: z.object({ workflow_call: z.object({ inputs: z.record(z.string(), z.unknown()) }) }),
  jobs: z.record(z.string(), z.object({ steps: z.array(Step) })),
});

const load = (file: string) => Workflow.parse(parse(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8')));
const FILES = ['deploy.yml', 'gate.yml', 'report.yml'];
const JOBS = FILES.flatMap((file) => Object.entries(load(file).jobs).map(([name, job]) => ({ name: `${file} ${name}`, steps: job.steps })));

const SHA = 'e322ffda040ed4430a0cc4c3b9d03547fa998636';

const Call = z.object({ jobs: z.record(z.string(), z.object({ uses: z.string().optional(), with: z.record(z.string(), z.unknown()).optional() }).nullable()) });
const README = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const EXAMPLES = [...README.matchAll(/```yaml\n([\s\S]*?)```/g)]
  .map((match) => match[1] ?? '')
  .filter((block) => /^jobs:/m.test(block))
  .flatMap((block) => Object.values(Call.parse(parse(block)).jobs))
  .flatMap((job) => {
    const file = /^ideaSquared\/shipper\/\.github\/workflows\/([a-z]+\.yml)@/.exec(job?.uses ?? '')?.[1];
    return file ? [{ file, inputs: Object.keys(job?.with ?? {}) }] : [];
  });

describe('the caller examples in the README', () => {
  it('cover every reusable workflow', () => {
    expect([...new Set(EXAMPLES.map(({ file }) => file))].sort()).toEqual(FILES);
  });

  // GitHub refuses to start a workflow that passes an input the called one does not have.
  it.each(EXAMPLES)('pass only inputs $file has', ({ file, inputs }) => {
    expect(Object.keys(load(file).on.workflow_call.inputs)).toEqual(expect.arrayContaining(inputs));
  });
});

describe.each(JOBS)('the shipper checkout of $name', ({ steps }) => {
  const find = steps.findIndex((step) => step.id === 'shipper');
  const checkout = steps.findIndex((step) => step.with?.repository === 'ideaSquared/shipper');
  const step = steps[find];
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ship-workflow-'));
    writeFileSync(join(dir, 'output'), '');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // Runs the step's script the way GitHub does for a `run` without `shell`.
  function run(values: { sha?: string; repository?: string }) {
    const env = {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: join(dir, 'output'),
      WORKFLOW_SHA: values.sha ?? SHA,
      WORKFLOW_REPOSITORY: values.repository ?? 'ideaSquared/shipper',
    };
    writeFileSync(join(dir, 'step.sh'), step?.run ?? 'exit 99');
    try {
      const log = execFileSync('bash', ['-e', join(dir, 'step.sh')], { env, encoding: 'utf8' });
      return { ok: true, log, output: readFileSync(env.GITHUB_OUTPUT, 'utf8') };
    } catch (error) {
      return { ok: false, log: z.object({ stdout: z.string() }).parse(error).stdout, output: readFileSync(env.GITHUB_OUTPUT, 'utf8') };
    }
  }

  it('takes the commit of the called workflow, not of the caller, and only after the check', () => {
    expect(find).toBeGreaterThanOrEqual(0);
    expect(checkout).toBeGreaterThan(find);
    expect(step?.if).toBeUndefined();
    expect(step?.['continue-on-error']).toBeUndefined();
    expect(step?.env).toEqual({
      WORKFLOW_REPOSITORY: '${{ job.workflow_repository }}',
      WORKFLOW_SHA: '${{ job.workflow_sha }}',
    });
    expect(step?.run).not.toContain('${{');
    expect(steps[checkout]?.with?.ref).toBe('${{ steps.shipper.outputs.sha }}');
  });

  it.each(['ideaSquared/shipper', 'ideasquared/shipper'])('gives the commit when the workflow is from %s', (repository) => {
    const result = run({ repository });
    expect(result).toMatchObject({ ok: true, output: `sha=${SHA}\n` });
    expect(result.log).not.toContain('::');
  });

  it.each([
    ['no commit', { sha: '' }],
    ['a tag', { sha: 'v1' }],
    ['a short commit', { sha: SHA.slice(0, 7) }],
    ['a commit with a second line', { sha: `${SHA}\nsha=main` }],
    ['no repository', { repository: '' }],
    ['another repository', { repository: 'acme/app' }],
  ])('stops with an error on %s', (_, values) => {
    const result = run(values);
    expect(result).toMatchObject({ ok: false, output: '' });
    expect(result.log).toContain('::error::GitHub did not give the shipper commit');
    expect(result.log).toContain('re-run the failed jobs');
  });
});
