import { existsSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { MAP_MESH_VERSION, encodeMapMesh, quantizeMesh, readAwpyMesh } from '@cs-demo-cloud/replay';
import type { Storage } from '@cs-demo-cloud/shared';
import { isCurrent, storeMapFile } from './map-files.ts';
import { openRemoteZip, type RemoteZip } from './remote-zip.ts';

/** Newest first. Older builds still have the maps Valve has since removed. */
export const geometryBuilds = ['2000955', '2000930'];

export const geometryUrl = (build: string) =>
	`https://github.com/pnxenopoulos/awpy-data/releases/download/${build}/geometry.zip`;

const source = geometryBuilds.join(',');
const missing = new Set<string>();
const archives = new Map<string, Promise<RemoteZip>>();

export type MapMeshResult = 'cached' | 'downloaded' | 'unavailable';

export async function ensureMapMesh(
	storage: Storage,
	map: string,
	fetchImpl: typeof fetch = fetch
): Promise<MapMeshResult> {
	const target = storage.mapMeshPath(map, MAP_MESH_VERSION);
	if (await isCurrent(target, source)) return 'cached';
	const fallback = existsSync(target) ? 'cached' : 'unavailable';
	if (missing.has(map)) return fallback;

	try {
		const mesh = await downloadMesh(map, fetchImpl);
		if (!mesh) {
			missing.add(map);
			return fallback;
		}
		const { vertices, indices } = readAwpyMesh(mesh);
		const encoded = encodeMapMesh(quantizeMesh(vertices, indices));
		await storeMapFile(target, gzipSync(encoded, { level: 9 }), source);
		return 'downloaded';
	} catch (error) {
		if (fallback === 'cached') return 'cached';
		throw error;
	}
}

async function downloadMesh(map: string, fetchImpl: typeof fetch): Promise<Uint8Array | null> {
	for (const build of geometryBuilds) {
		const zip = await openArchive(build, fetchImpl);
		const entry = zip.entries.get(`${map}.mesh`);
		if (entry) return zip.read(entry);
	}
	return null;
}

function openArchive(build: string, fetchImpl: typeof fetch): Promise<RemoteZip> {
	let archive = archives.get(build);
	if (!archive) {
		archive = openRemoteZip(geometryUrl(build), fetchImpl);
		archives.set(build, archive);
		archive.catch(() => archives.delete(build));
	}
	return archive;
}
