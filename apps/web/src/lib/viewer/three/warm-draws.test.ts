import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as THREE from 'three';
import { WarmDraws } from './warm-draws.ts';

test('draws each geometry and material once and leaves everything as it was', async () => {
	const scene = new THREE.Scene();
	const drawn: THREE.Object3D[][] = [];
	const renderer = {
		autoClear: true,
		getRenderTarget: () => null,
		setRenderTarget: () => {},
		render: (root: THREE.Scene, camera: THREE.Camera) => {
			const list: THREE.Object3D[] = [];
			root.traverseVisible((object) => {
				if ((object as THREE.Mesh).isMesh && object.layers.test(camera.layers)) list.push(object);
			});
			drawn.push(list);
		}
	} as unknown as THREE.WebGLRenderer;
	const geometry = new THREE.BoxGeometry();
	const material = new THREE.ShaderMaterial();
	const group = new THREE.Group();
	group.visible = false;
	const first = new THREE.Mesh(geometry, material);
	const same = new THREE.Mesh(geometry, material);
	const other = new THREE.Mesh(geometry, new THREE.ShaderMaterial());
	other.visible = false;
	group.add(first, same, other);

	const target = new THREE.WebGLRenderTarget(8, 8);
	const warm = new WarmDraws(renderer, scene);
	await warm.run(group, target, () => true);
	await warm.run(group, target, () => true);

	assert.deepEqual(drawn, [[first, other]]);
	assert.equal(group.parent, null);
	assert.equal(group.visible, false);
	assert.equal(other.visible, false);
	assert.equal(first.frustumCulled, true);
	assert.equal(renderer.autoClear, true);
	assert.deepEqual(target.viewport.toArray(), [0, 0, 8, 8]);
});
