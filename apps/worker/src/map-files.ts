import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const sourcePath = (target: string) => `${target}.source`;

/** Whether a stored map file exists and came from this source. */
export async function isCurrent(target: string, source: string): Promise<boolean> {
	if (!existsSync(target)) return false;
	return (await readFile(sourcePath(target), 'utf8').catch(() => null)) === source;
}

/** Replaces a map file in one step, so readers never see half of it, and records its source. */
export async function storeMapFile(
	target: string,
	data: Uint8Array,
	source: string
): Promise<void> {
	await mkdir(dirname(target), { recursive: true });
	const partial = `${target}.${randomUUID()}.partial`;
	await writeFile(partial, data);
	await rename(partial, target);
	await writeFile(sourcePath(target), source);
}
