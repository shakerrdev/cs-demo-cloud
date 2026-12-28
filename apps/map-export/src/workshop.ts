import { existsSync } from 'node:fs';
import { copyFile, link, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { Vpk } from './vpk.ts';

export interface AddonPaths {
	folder: string;
	vpk: string;
	mapVpk: string;
	gameinfo: string;
}

export function addonGameinfo(gameinfo: string, game: string, addon: string): string {
	const path = (folder: string) => folder.replaceAll('\\', '/');
	let first = true;
	const out = gameinfo.replace(
		/^([ \t]*)Game[ \t]+"?([^"\s]+)"?/gm,
		(_, indent: string, folder: string) => {
			const line = `${indent}Game\t"${path(join(game, folder))}"`;
			if (!first) return line;
			first = false;
			return `${indent}Game\t"${path(addon)}"\n${line}`;
		}
	);
	if (first) throw new Error('gameinfo.gi lists no game folders');
	return out;
}

async function linkOrCopy(from: string, to: string) {
	if (existsSync(to)) return;
	await link(from, to).catch(() => copyFile(from, to));
}

// The names come from whoever made the map, so they must not lead out of the work folder.
export function nestedMaps(paths: string[]): string[] {
	return paths.filter(
		(path) =>
			path.endsWith('.vpk') &&
			!/[\\:]/.test(path) &&
			path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
	);
}

// Workshop downloads hold maps/<map>.vpk inside an outer vpk with the models and textures.
// Source 2 Viewer only finds those when the outer vpk is a game folder listed in gameinfo.gi.
export async function unpackAddon(
	outer: Vpk,
	map: string,
	csgo: string,
	workDir: string
): Promise<AddonPaths | null> {
	const nested = nestedMaps(outer.list('maps/'));
	const mapPath = `maps/${map}.vpk`;
	if (!nested.includes(mapPath)) return null;

	const folder = join(workDir, 'addon');
	await mkdir(folder, { recursive: true });
	for (const path of nested) {
		const target = join(folder, ...path.split('/'));
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, await outer.read(path));
	}

	const vpk = join(folder, 'pak01_dir.vpk');
	const stem = /^(.*)_dir\.vpk$/i.exec(basename(outer.path))?.[1];
	if (stem !== undefined) {
		for (const file of await readdir(dirname(outer.path))) {
			const part = file.startsWith(`${stem}_`) ? file.slice(stem.length) : '';
			if (/^_\d{3}\.vpk$/i.test(part))
				await linkOrCopy(join(dirname(outer.path), file), join(folder, `pak01${part}`));
		}
	}
	await linkOrCopy(outer.path, vpk);

	const gameinfo = join(workDir, 'game', 'csgo', 'gameinfo.gi');
	await mkdir(dirname(gameinfo), { recursive: true });
	const original = await readFile(join(csgo, 'gameinfo.gi'), 'utf8');
	await writeFile(gameinfo, addonGameinfo(original, dirname(csgo), folder));
	return { folder, vpk, mapVpk: join(folder, 'maps', `${map}.vpk`), gameinfo };
}
