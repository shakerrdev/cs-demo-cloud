import assert from 'node:assert/strict';
import { test } from 'node:test';
import { samplerCount } from './player-shadows.ts';

test('counts the textures a material samples', () => {
	assert.equal(samplerCount({}), 1);
	assert.equal(samplerCount({ NORMAL_MAP: 1, LIGHTMAP: 1, ENV_MAP: 1, DETAIL: 0 }), 8);
	assert.equal(
		samplerCount({ DETAIL: 2, TRANSMISSIVE: 1, TRANSMISSIVE_COLOR: 'albedo', PROBES: 1 }),
		6
	);
});
