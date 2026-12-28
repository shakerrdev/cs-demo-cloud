import { existsSync } from 'node:fs';
import { maps } from '@cs-demo-cloud/replay';
import type { Storage } from '@cs-demo-cloud/shared';
import { isCurrent, storeMapFile } from './map-files.ts';

const demoManager =
	'https://raw.githubusercontent.com/akiver/cs-demo-manager/5f394d4d628b967ea106fbb08f74108e34aa7c08/static/images/maps/cs2/radars';
const mapIcons =
	'https://raw.githubusercontent.com/MurkyYT/cs2-map-icons/78dac4dcff3238630d8fd3998ee71c20b50a6b96/images/radars';

/** Maps CS Demo Manager has no radar for. */
const fromMapIcons = new Set(['ar_baggage', 'ar_shoots', 'ar_shoots_night', 'de_ancient_night']);

export function radarUrl(map: string, lower = false): string {
	const name = `${map}${lower ? '_lower' : ''}`;
	return fromMapIcons.has(map) ? `${mapIcons}/${name}_radar_psd.png` : `${demoManager}/${name}.png`;
}

export async function ensureRadars(
	storage: Storage,
	map: string,
	fetchImpl: typeof fetch = fetch
): Promise<void> {
	const info = maps[map];
	if (!info) return;
	await download(radarUrl(map), storage.radarPath(map), fetchImpl);
	if (info.lowerBelowZ !== null)
		await download(radarUrl(map, true), storage.radarPath(map, true), fetchImpl);
}

async function download(url: string, target: string, fetchImpl: typeof fetch): Promise<void> {
	if (await isCurrent(target, url)) return;
	try {
		const response = await fetchImpl(url);
		if (!response.ok) throw new Error(`Radar download failed (${response.status}): ${url}`);
		await storeMapFile(target, new Uint8Array(await response.arrayBuffer()), url);
	} catch (error) {
		if (!existsSync(target)) throw error;
	}
}
