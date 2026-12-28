import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
	bloomBlendMode,
	envMapNormalization,
	limitTextureSize,
	packFileStem,
	readBuffers,
	worldPathIn
} from './export.ts';
import type { Gltf } from './gltf.ts';
import type { Vpk } from './vpk.ts';

test('maps bloom blend modes from names and numbers', () => {
	assert.equal(bloomBlendMode('BLOOM_BLEND_SCREEN'), 'screen');
	assert.equal(bloomBlendMode('BLOOM_BLEND_ADD'), 'add');
	assert.equal(bloomBlendMode(2), 'blur');
	assert.equal(bloomBlendMode('something else'), undefined);
	assert.equal(bloomBlendMode(undefined), undefined);
});

test('drops mips above the size limit', () => {
	const mipData = [16, 8, 4, 2, 1].map((size) => new Uint8Array(size * size * 4));
	const texture = {
		width: 16,
		height: 16,
		depth: 1,
		faces: 1 as const,
		mips: 5,
		format: 'rgba8' as const,
		flags: 0,
		mipData
	};
	const limited = limitTextureSize(texture, 4);
	assert.equal(limited.width, 4);
	assert.equal(limited.height, 4);
	assert.equal(limited.mips, 3);
	assert.equal(limited.mipData[0], mipData[2]);
	assert.equal(limitTextureSize(texture, 64), texture);
});

test('turns a cube map array layer’s radiance into a luminance normalization', () => {
	const sh = new Array(54).fill(0);
	const second = 27;
	for (const [channel, weight] of [
		[0, 0.2125],
		[1, 0.7154],
		[2, 0.0721]
	] as const) {
		sh[second + channel * 9] = 1 / weight / 3;
		sh[second + channel * 9 + 1] = 2 / weight / 3;
		sh[second + channel * 9 + 2] = 3 / weight / 3;
		sh[second + channel * 9 + 3] = 4 / weight / 3;
	}
	const [x, y, z, w] = envMapNormalization(sh, 1);
	assert.ok(Math.abs(x - 4 * 0.325735) < 1e-6);
	assert.ok(Math.abs(y - 2 * 0.325735) < 1e-6);
	assert.ok(Math.abs(z - 3 * 0.325735) < 1e-6);
	assert.ok(Math.abs(w - 0.282095) < 1e-6);
	assert.deepEqual(envMapNormalization(sh, 2), [0, 0, 0, 0]);
	assert.deepEqual(envMapNormalization(undefined, 0), [0, 0, 0, 0]);
});

test('finds the world of a map shipped in its own vpk', () => {
	const files = new Map([
		['maps/thera/world.vwrld_c', 100],
		['maps/thera_skybox/world.vwrld_c', 900],
		['maps/thera_lobby/world.vwrld_c', 10]
	]);
	const vpk = {
		has: (path: string) => files.has(path),
		list: (prefix: string) => [...files.keys()].filter((path) => path.startsWith(prefix)),
		size: (path: string) => files.get(path)
	} as unknown as Vpk;
	assert.equal(worldPathIn(vpk, 'de_thera'), 'maps/thera/world.vwrld_c');
	files.set('maps/de_thera/world.vwrld_c', 1);
	assert.equal(worldPathIn(vpk, 'de_thera'), 'maps/de_thera/world.vwrld_c');
});

test('keeps characters the app rejects out of texture file names', () => {
	assert.equal(
		packFileStem('materials/willow branch_png_f9b5781.vtex_c'),
		'willow_branch_png_f9b5781'
	);
});

test('joins the buffers of a split glTF and moves its views', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'cdc-buffers-'));
	try {
		await writeFile(join(dir, 'world_0.bin'), new Uint8Array([1, 2, 3, 4, 5]));
		await writeFile(join(dir, 'world_1.bin'), new Uint8Array([6, 7, 8, 9]));
		const gltf: Gltf = {
			accessors: [],
			buffers: [
				{ byteLength: 5, uri: 'world_0.bin' },
				{ byteLength: 4, uri: 'world_1.bin' }
			],
			bufferViews: [
				{ buffer: 0, byteOffset: 1, byteLength: 2 },
				{ buffer: 1, byteLength: 4 }
			]
		};
		const bin = await readBuffers(gltf, dir);
		const bytes = gltf.bufferViews.map(({ byteOffset = 0, byteLength }) => [
			...bin.subarray(byteOffset, byteOffset + byteLength)
		]);
		assert.deepEqual(bytes, [
			[2, 3],
			[6, 7, 8, 9]
		]);
		assert.ok(gltf.bufferViews.every((view) => view.buffer === 0));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
