import type { SmokeVolume } from '@cs-demo-cloud/replay';

/** Distances are stored as 1 - d / FIELD_RANGE, where d = 1 is the edge of the smoke. */
export const FIELD_RANGE = 1.6;
const CELLS = 750;
const UP_COST = 1.1;

const STEPS: [number, number, number, number][] = [];
for (let z = -1; z <= 1; z++)
	for (let y = -1; y <= 1; y++)
		for (let x = -1; x <= 1; x++)
			if (x || y || z) STEPS.push([x, y, z, Math.hypot(x, y, z > 0 ? z * UP_COST : z)]);

/**
 * The replay stores the open cells around a smoke in the order of a flood fill along the axes,
 * which is a pyramid. This measures the real distance through those cells, which is a dome.
 */
export function smokeField(volume: SmokeVolume): { data: Uint8Array; inside: number[] } {
	const [nx, ny, nz] = volume.dims;
	const total = nx * ny * nz;
	const open = new Uint8Array(total);
	for (const cell of volume.cells) open[cell] = 1;
	const cost = new Float32Array(total).fill(Infinity);

	const relax = (from: number[], allowed: (cell: number) => boolean) => {
		let queue = from;
		while (queue.length) {
			const next = new Set<number>();
			for (const cell of queue) {
				const x = cell % nx;
				const y = Math.floor(cell / nx) % ny;
				const z = Math.floor(cell / (nx * ny));
				for (const [dx, dy, dz, step] of STEPS) {
					const X = x + dx;
					const Y = y + dy;
					const Z = z + dz;
					if (X < 0 || Y < 0 || Z < 0 || X >= nx || Y >= ny || Z >= nz) continue;
					const to = (Z * ny + Y) * nx + X;
					const reached = cost[cell]! + step;
					if (reached < cost[to]! - 1e-4 && allowed(to)) {
						cost[to] = reached;
						next.add(to);
					}
				}
			}
			queue = [...next];
		}
	};

	const start = volume.cells[0];
	if (start !== undefined) {
		cost[start] = 0;
		relax([start], (cell) => open[cell] === 1);
	}
	const reached = volume.cells
		.filter((cell) => cost[cell]! < Infinity)
		.sort((a, b) => cost[a]! - cost[b]!);
	const inside = reached.slice(0, CELLS);
	const edge = Math.max(1, cost[inside[inside.length - 1] ?? 0]!);
	const limit = edge * FIELD_RANGE;
	relax(reached, (cell) => open[cell] === 0 && cost[cell] === Infinity);

	const data = new Uint8Array(total * 2);
	for (let i = 0; i < total; i++) {
		data[i * 2] = open[i] ? 255 : 0;
		data[i * 2 + 1] = Math.round(255 * Math.max(0, 1 - cost[i]! / limit));
	}
	return { data, inside };
}

/** Tileable fractal noise in one byte per voxel. The first octave has 4 cells per edge. */
export function fractalNoise(size: number, octaves = 4): Uint8Array {
	const sum = new Float32Array(size ** 3);
	let seed = 1;
	const random = () => {
		seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9;
		const mixed = Math.imul(seed ^ (seed >>> 12), 0x297a2d39);
		return ((mixed ^ (mixed >>> 15)) >>> 0) / 4294967296;
	};
	let amplitude = 0.5;
	for (let octave = 0, period = 4; octave < octaves; octave++, period *= 2, amplitude /= 2) {
		const lattice = Float32Array.from({ length: period ** 3 }, random);
		const low = new Uint16Array(size);
		const high = new Uint16Array(size);
		const blend = new Float32Array(size);
		for (let i = 0; i < size; i++) {
			const at = (i / size) * period;
			const f = at - Math.floor(at);
			low[i] = Math.floor(at);
			high[i] = (low[i]! + 1) % period;
			blend[i] = f * f * (3 - 2 * f);
		}
		let o = 0;
		for (let z = 0; z < size; z++)
			for (let y = 0; y < size; y++) {
				const rows = [
					(low[z]! * period + low[y]!) * period,
					(low[z]! * period + high[y]!) * period,
					(high[z]! * period + low[y]!) * period,
					(high[z]! * period + high[y]!) * period
				] as const;
				for (let x = 0; x < size; x++) {
					const mix = (row: number) =>
						lattice[row + low[x]!]! * (1 - blend[x]!) + lattice[row + high[x]!]! * blend[x]!;
					const near = mix(rows[0]) * (1 - blend[y]!) + mix(rows[1]) * blend[y]!;
					const far = mix(rows[2]) * (1 - blend[y]!) + mix(rows[3]) * blend[y]!;
					sum[o++]! += amplitude * (near * (1 - blend[z]!) + far * blend[z]!);
				}
			}
	}
	return Uint8Array.from(sum, (value) => Math.round(value * 255));
}
