import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SmokeVolume } from '@cs-demo-cloud/replay';
import { FIELD_RANGE, fractalNoise, smokeField } from './smoke-field.ts';

function pyramid(open: (x: number, y: number, z: number) => boolean = () => true): SmokeVolume {
	const [nx, ny, nz] = [33, 33, 11];
	const cells: [number, number][] = [];
	for (let z = 2; z < nz - 1; z++)
		for (let y = 1; y < ny - 1; y++)
			for (let x = 1; x < nx - 1; x++) {
				const order = Math.abs(x - 16) + Math.abs(y - 16) + (z - 2) * 1.3;
				if (order < 12.7 && open(x, y, z)) cells.push([order, (z * ny + y) * nx + x]);
			}
	cells.sort((a, b) => a[0] - b[0]);
	return { min: [0, 0, 0], cell: 20, dims: [nx, ny, nz], cells: cells.map(([, cell]) => cell) };
}

test('an open smoke is about as wide along the axes as on the diagonal', () => {
	const { inside } = smokeField(pyramid());
	const cells = new Set(inside);
	const reach = (dx: number, dy: number) => {
		let steps = 0;
		while (cells.has((2 * 33 + 16 + dy * (steps + 1)) * 33 + 16 + dx * (steps + 1))) steps++;
		return steps * Math.hypot(dx, dy);
	};
	assert.equal(inside.length, 750);
	assert.ok(Math.abs(reach(1, 0) - reach(1, 1)) < 1.5, `${reach(1, 0)} and ${reach(1, 1)}`);
});

test('a smoke in a corridor keeps to it and spreads further', () => {
	const corridor = pyramid((_, y) => Math.abs(y - 16) <= 1);
	const { data, inside } = smokeField(corridor);
	assert.equal(inside.length, corridor.cells.length);
	assert.ok(inside.every((cell) => Math.abs((Math.floor(cell / 33) % 33) - 16) <= 1));
	const last = inside[inside.length - 1]!;
	assert.ok(Math.abs(data[last * 2 + 1]! / 255 - (1 - 1 / FIELD_RANGE)) < 0.01);
});

test('noise is centred and tiles', () => {
	const size = 32;
	const noise = fractalNoise(size);
	const mean = noise.reduce((sum, value) => sum + value, 0) / noise.length;
	assert.ok(mean > 100 && mean < 140, `${mean}`);
	let seam = 0;
	let inner = 0;
	for (let i = 0; i < noise.length; i += size) {
		seam += Math.abs(noise[i]! - noise[i + size - 1]!);
		inner += Math.abs(noise[i + 16]! - noise[i + 15]!);
	}
	assert.ok(seam < inner * 2);
});
