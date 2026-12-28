import * as THREE from 'three';

export const MAX_SHADOW_PLAYERS = 12;
export const AO_BONES = ['ankle_L', 'ankle_R', 'pelvis', 'spine_2'] as const;
export const AO_REACH = 96;
const AO_RADII = [6, 6, 11, 12];
const COLUMNS = 4;
const ROWS = 3;
const TILE = 512;
const RADIUS = 80;
const MAX_DISTANCE = 3000;
const SHADOW_LENGTH = 600;
export const MAX_TEXTURES = 16;

export interface ShadowCaster {
	index: number;
	root: THREE.Object3D;
	bones: (THREE.Object3D | undefined)[];
	withoutGhosts(draw: () => void): void;
}

export const playerShadowGlsl = /* glsl */ `
precision highp sampler2DShadow;
uniform sampler2DShadow uPlayerShadowMap;
uniform vec4 uPlayerShadow[${MAX_SHADOW_PLAYERS}];
uniform int uPlayerShadowCount;
uniform vec3 uPlayerShadowRight;
uniform vec3 uPlayerShadowUp;

float playerSunlight(vec3 position, vec3 normal) {
	float light = 1.0;
	vec3 p = position + normal * 0.8;
	for (int i = 0; i < ${MAX_SHADOW_PLAYERS}; i++) {
		if (i >= uPlayerShadowCount) break;
		vec4 caster = uPlayerShadow[i];
		if (caster.w < 0.5) continue;
		vec3 local = (p - caster.xyz) / ${RADIUS}.0;
		vec2 uv = vec2(dot(local, uPlayerShadowRight), dot(local, uPlayerShadowUp));
		float depth = 0.5 - 0.5 * dot(local, uSunDir);
		if (max(abs(uv.x), abs(uv.y)) > 0.98 || depth < 0.0) continue;
		depth = min(depth - 0.004, 0.9999);
		vec2 tile = vec2(float(i % ${COLUMNS}), float(i / ${COLUMNS}));
		vec2 at = (tile + uv * 0.5 + 0.5) / vec2(${COLUMNS}.0, ${ROWS}.0);
		vec2 texel = 1.0 / vec2(${COLUMNS * TILE}.0, ${ROWS * TILE}.0);
		float sum = textureLod(uPlayerShadowMap, vec3(at + texel * vec2(-1.5, -0.5), depth), 0.0);
		sum += textureLod(uPlayerShadowMap, vec3(at + texel * vec2(0.5, -1.5), depth), 0.0);
		sum += textureLod(uPlayerShadowMap, vec3(at + texel * vec2(1.5, 0.5), depth), 0.0);
		sum += textureLod(uPlayerShadowMap, vec3(at + texel * vec2(-0.5, 1.5), depth), 0.0);
		light = min(light, sum * 0.25);
	}
	return light;
}

#ifdef PLAYER_AO
uniform vec4 uPlayerAo[${MAX_SHADOW_PLAYERS * AO_BONES.length}];

float playerOcclusion(vec3 position, vec3 normal) {
	float open = 1.0;
	for (int i = 0; i < ${MAX_SHADOW_PLAYERS}; i++) {
		if (i >= uPlayerShadowCount) break;
		vec3 away = uPlayerAo[i * ${AO_BONES.length} + 2].xyz - position;
		if (dot(away, away) > ${AO_REACH * AO_REACH}.0) continue;
		for (int j = 0; j < ${AO_BONES.length}; j++) {
			vec4 ball = uPlayerAo[i * ${AO_BONES.length} + j];
			vec3 d = ball.xyz - position;
			float square = max(dot(d, d), 0.01);
			float facing = max(dot(normal, d), 0.0) / sqrt(square);
			open *= 1.0 - min(facing * ball.w * ball.w / square, 0.8);
		}
	}
	return open;
}
#endif
`;

const vertex = /* glsl */ `
#include <skinning_pars_vertex>
void main() {
	vec3 transformed = position;
	#include <skinbase_vertex>
	#include <skinning_vertex>
	gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4(transformed, 1.0);
}
`;

const fragment = /* glsl */ `
void main() {}
`;

export function playerShadowUniforms(): Record<string, THREE.IUniform> {
	return {
		uPlayerShadowMap: { value: null },
		uPlayerShadow: {
			value: Array.from({ length: MAX_SHADOW_PLAYERS }, () => new THREE.Vector4())
		},
		uPlayerShadowCount: { value: 0 },
		uPlayerShadowRight: { value: new THREE.Vector3(1, 0, 0) },
		uPlayerShadowUp: { value: new THREE.Vector3(0, 1, 0) },
		uPlayerAo: {
			value: Array.from(
				{ length: MAX_SHADOW_PLAYERS * AO_BONES.length },
				() => new THREE.Vector4(0, 0, 1e6, 0)
			)
		}
	};
}

export class PlayerShadows {
	private uniforms: Record<string, THREE.IUniform>;
	private target: THREE.WebGLRenderTarget;
	private camera = new THREE.OrthographicCamera(-RADIUS, RADIUS, RADIUS, -RADIUS, 0, RADIUS * 2);
	private material = new THREE.ShaderMaterial({
		glslVersion: THREE.GLSL3,
		vertexShader: vertex,
		fragmentShader: fragment,
		side: THREE.DoubleSide,
		colorWrite: false
	});
	private center = new THREE.Vector3();
	private reach = new THREE.Sphere(new THREE.Vector3(), SHADOW_LENGTH / 2 + RADIUS);
	private frustum = new THREE.Frustum();
	private matrix = new THREE.Matrix4();
	private indices: number[] = [];
	private swapped: { mesh: THREE.Mesh; material: THREE.Material | THREE.Material[] }[] = [];

	constructor(uniforms: Record<string, THREE.IUniform>) {
		this.uniforms = uniforms;
		const depth = new THREE.DepthTexture(COLUMNS * TILE, ROWS * TILE, THREE.UnsignedIntType);
		depth.compareFunction = THREE.LessEqualCompare;
		depth.minFilter = THREE.LinearFilter;
		depth.magFilter = THREE.LinearFilter;
		this.target = new THREE.WebGLRenderTarget(COLUMNS * TILE, ROWS * TILE, {
			depthTexture: depth,
			format: THREE.RedFormat,
			generateMipmaps: false
		});
		uniforms.uPlayerShadowMap!.value = depth;
	}

	render(
		renderer: THREE.WebGLRenderer,
		casters: ShadowCaster[],
		toSun: THREE.Vector3,
		viewer: THREE.Camera
	) {
		this.frustum.setFromProjectionMatrix(
			this.matrix.multiplyMatrices(viewer.projectionMatrix, viewer.matrixWorldInverse)
		);
		const target = this.target;
		target.viewport.set(0, 0, target.width, target.height);
		renderer.setRenderTarget(target);
		renderer.clear(true, true, false);
		const slots = this.uniforms.uPlayerShadow!.value as THREE.Vector4[];
		const balls = this.uniforms.uPlayerAo!.value as THREE.Vector4[];
		this.indices.length = 0;
		let count = 0;
		for (const caster of casters) {
			if (count === MAX_SHADOW_PLAYERS) break;
			const [left, right, pelvis, chest] = caster.bones;
			if (!pelvis) continue;
			this.center.setFromMatrixPosition(pelvis.matrixWorld);
			if (this.center.distanceTo(viewer.position) > MAX_DISTANCE) continue;
			this.reach.center.copy(this.center).addScaledVector(toSun, -SHADOW_LENGTH / 2);
			if (!this.frustum.intersectsSphere(this.reach)) continue;
			slots[count]!.set(this.center.x, this.center.y, this.center.z, 1);
			[left, right, pelvis, chest].forEach((bone, i) => {
				const e = (bone ?? pelvis).matrixWorld.elements;
				balls[count * AO_BONES.length + i]!.set(e[12]!, e[13]!, e[14]!, AO_RADII[i]!);
			});
			this.indices[count] = caster.index;
			this.aim(toSun);
			target.viewport.set((count % COLUMNS) * TILE, Math.floor(count / COLUMNS) * TILE, TILE, TILE);
			renderer.setRenderTarget(target);
			this.draw(renderer, caster);
			count++;
		}
		this.uniforms.uPlayerShadowCount!.value = count;
	}

	hide(index: number) {
		const slot = this.indices.indexOf(index);
		if (slot >= 0) (this.uniforms.uPlayerShadow!.value as THREE.Vector4[])[slot]!.w = 0;
	}

	private aim(toSun: THREE.Vector3) {
		const camera = this.camera;
		camera.up.set(0, Math.abs(toSun.z) > 0.99 ? 1 : 0, Math.abs(toSun.z) > 0.99 ? 0 : 1);
		camera.position.copy(this.center).addScaledVector(toSun, RADIUS);
		camera.lookAt(this.center);
		camera.updateMatrixWorld(true);
		(this.uniforms.uPlayerShadowRight!.value as THREE.Vector3).setFromMatrixColumn(
			camera.matrixWorld,
			0
		);
		(this.uniforms.uPlayerShadowUp!.value as THREE.Vector3).setFromMatrixColumn(
			camera.matrixWorld,
			1
		);
	}

	private draw(renderer: THREE.WebGLRenderer, caster: ShadowCaster) {
		caster.withoutGhosts(() => {
			caster.root.traverseVisible((object) => {
				const mesh = object as THREE.Mesh;
				if (!mesh.isMesh) return;
				this.swapped.push({ mesh, material: mesh.material });
				mesh.material = this.material;
			});
			renderer.render(caster.root, this.camera);
			for (const { mesh, material } of this.swapped) mesh.material = material;
			this.swapped.length = 0;
		});
	}

	dispose() {
		this.target.depthTexture?.dispose();
		this.target.dispose();
		this.material.dispose();
	}
}

const SAMPLERS: Record<string, number> = {
	NORMAL_MAP: 1,
	AO_TEXTURE: 1,
	METAL_TEXTURE: 1,
	TINT_MASK: 1,
	LAYERS: 2,
	FANCY_BLENDING: 1,
	SELF_ILLUM: 1,
	TRANSMISSIVE: 1,
	LIGHTMAP: 3,
	PROBES: 3,
	PROBE_SHADOWS: 1,
	ENV_MAP: 3,
	FOG_CUBE: 1
};

export function samplerCount(defines: Record<string, unknown>): number {
	let count = 1;
	for (const [name, samplers] of Object.entries(SAMPLERS))
		if (defines[name] !== undefined) count += samplers;
	if (defines.DETAIL) count += 2;
	if (defines.TRANSMISSIVE_COLOR === 'albedo') count--;
	return count;
}
