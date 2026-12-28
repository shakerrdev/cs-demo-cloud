import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Storage } from '@cs-demo-cloud/shared';
import { isCurrent, storeMapFile } from './map-files.ts';
import { ensureRadars, radarUrl } from './radars.ts';

const dir = await mkdtemp(join(tmpdir(), 'cdc-maps-'));
after(() => rm(dir, { recursive: true, force: true }));

const storage = {
	radarPath: (map: string, lower = false) => join(dir, `${map}${lower ? '_lower' : ''}.png`)
} as Storage;

test('a map file is current only for the source it came from', async () => {
	const target = join(dir, 'file');
	assert.equal(await isCurrent(target, 'a'), false);
	await storeMapFile(target, new Uint8Array([1]), 'a');
	assert.equal(await isCurrent(target, 'a'), true);
	assert.equal(await isCurrent(target, 'b'), false);
	assert.deepEqual(
		(await readdir(dir)).filter((name) => name.endsWith('.partial')),
		[]
	);
});

test('radars stored before sources were recorded are replaced once', async () => {
	await writeFile(storage.radarPath('de_cbble'), 'old');
	const urls: string[] = [];
	const fetchImpl = (async (url: string) => {
		urls.push(url);
		return new Response('new');
	}) as unknown as typeof fetch;
	await ensureRadars(storage, 'de_cbble', fetchImpl);
	await ensureRadars(storage, 'de_cbble', fetchImpl);
	assert.deepEqual(urls, [radarUrl('de_cbble')]);
	assert.equal(await readFile(storage.radarPath('de_cbble'), 'utf8'), 'new');
});

test('an old radar stays when its replacement cannot be downloaded', async () => {
	await writeFile(storage.radarPath('de_mirage'), 'old');
	const offline = (async () => {
		throw new Error('offline');
	}) as unknown as typeof fetch;
	await ensureRadars(storage, 'de_mirage', offline);
	assert.equal(await readFile(storage.radarPath('de_mirage'), 'utf8'), 'old');
	await assert.rejects(ensureRadars(storage, 'de_dust2', offline), /offline/);
});
