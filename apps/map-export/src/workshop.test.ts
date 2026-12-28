import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addonGameinfo, nestedMaps } from './workshop.ts';

test('puts the Workshop download before the game folders', () => {
	const gameinfo =
		'\tgame "Counter-Strike 2"\n\t\tGame_LowViolence\tcsgo_lv\n\t\tGame\tcsgo\r\n\t\tGame\tcore\r\n\t\tMod\tcsgo\n';
	assert.equal(
		addonGameinfo(gameinfo, '/games/cs 2/game', '/tmp/addon'),
		'\tgame "Counter-Strike 2"\n\t\tGame_LowViolence\tcsgo_lv\n\t\tGame\t"/tmp/addon"\n\t\tGame\t"/games/cs 2/game/csgo"\r\n\t\tGame\t"/games/cs 2/game/core"\r\n\t\tMod\tcsgo\n'
	);
	assert.throws(() => addonGameinfo('nothing here', '/game', '/addon'));
});

test('ignores nested maps that would be written outside the work folder', () => {
	assert.deepEqual(
		nestedMaps([
			'maps/de_a.vpk',
			'maps/prefabs/sky box.vpk',
			'maps/de_a.vmap_c',
			'maps/../../evil.vpk',
			'maps/..\\..\\evil.vpk',
			'maps/c:evil.vpk'
		]),
		['maps/de_a.vpk', 'maps/prefabs/sky box.vpk']
	);
});
