/** Shared by the database suites: the throwaway-database guard, the check runner and the summary line. */
import * as assert from 'assert';
import { HttpException } from '@nestjs/common';

const THROWAWAY = /(scratch|throwaway|tmp|temp|test)/i;

/** Refuses port 5432 and any database whose name does not say it is throwaway (CHOICE_TEST_I_MEAN_IT names one that is). */
export function throwawayUrl(variable: string): string {
  const url = process.env[variable];
  if (!url) {
    console.error(`Set ${variable} to a throwaway database.`);
    process.exit(2);
  }
  const parsed = new URL(url);
  const database = parsed.pathname.replace(/^\//, '');
  if ((parsed.port || '5432') === '5432') {
    console.error('Refused: this test never runs against port 5432.');
    process.exit(2);
  }
  if (!THROWAWAY.test(database) && process.env.CHOICE_TEST_I_MEAN_IT !== database) {
    console.error(`Refused: "${database}" does not look like a throwaway database. Set CHOICE_TEST_I_MEAN_IT to its name if it is.`);
    process.exit(2);
  }
  return url;
}

export const codeOf = (err: any) => err?.getResponse?.().error ?? err?.code ?? err?.message;
export const messageOf = (err: any) => String(err?.getResponse?.().message ?? err?.message);

export async function refused(run: () => Promise<unknown>, status: number, code: string) {
  try {
    await run();
  } catch (err) {
    if (!(err instanceof HttpException)) throw err;
    assert.strictEqual(err.getStatus(), status, messageOf(err));
    assert.strictEqual(codeOf(err), code, messageOf(err));
    return;
  }
  assert.fail(`expected ${status} ${code}`);
}

export class Checks {
  private readonly results: { name: string; ok: boolean }[] = [];

  async run(name: string, body: () => Promise<unknown>) {
    try {
      await body();
      this.results.push({ name, ok: true });
      console.log(`PASS  ${name}`);
    } catch (err: any) {
      this.results.push({ name, ok: false });
      console.log(`FAIL  ${name}\n      ${codeOf(err) ?? ''} ${messageOf(err)}`.trimEnd());
    }
  }

  /** The summary line ("N of M passed", or the words given), and the exit code. */
  report(words = 'passed') {
    const passed = this.results.filter((r) => r.ok).length;
    console.log(`\n${passed} of ${this.results.length} ${words}`);
    process.exitCode = passed === this.results.length ? 0 : 1;
  }
}
