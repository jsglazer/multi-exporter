import { describe, expect, it } from 'vitest';
import { RunGuard } from '../src/core/run-guard';

/**
 * Update008 regression test. Audit finding (Low): both export modals set their `running` flag
 * only after the file dialog returned, so a second click while the dialog was open started a
 * second export.
 */
describe('RunGuard', () => {
	it('is held from the first call, before the task has awaited anything', async () => {
		const guard = new RunGuard();
		let release: () => void = () => undefined;
		let calls = 0;
		const task = (): Promise<string> => {
			calls++;
			return new Promise((resolve) => {
				release = () => resolve('done');
			});
		};

		const first = guard.run(task);
		expect(guard.running).toBe(true);
		expect(await guard.run(task)).toBeUndefined();
		expect(calls).toBe(1);

		release();
		expect(await first).toBe('done');
		expect(guard.running).toBe(false);
	});

	it('is released when the task throws', async () => {
		const guard = new RunGuard();
		await expect(guard.run(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
		expect(guard.running).toBe(false);
		expect(await guard.run(() => Promise.resolve(1))).toBe(1);
	});
});
