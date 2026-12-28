import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as THREE from 'three';
import { shareSkeletons } from './players.ts';

test('equal skeletons are shared, different ones are kept', () => {
	const bones = [new THREE.Bone(), new THREE.Bone()];
	const mesh = (inverse = new THREE.Matrix4()) => {
		const skinned = new THREE.SkinnedMesh();
		skinned.bind(new THREE.Skeleton(bones, [new THREE.Matrix4(), inverse]), new THREE.Matrix4());
		return skinned;
	};
	const meshes = [mesh(), mesh(), mesh(new THREE.Matrix4().makeTranslation(1, 0, 0))];
	shareSkeletons(meshes);
	assert.equal(meshes[1]!.skeleton, meshes[0]!.skeleton);
	assert.notEqual(meshes[2]!.skeleton, meshes[0]!.skeleton);
});
