import * as THREE from 'three';
import type { ReplayEffect, RoundReplay, SmokeVolume } from '@cs-demo-cloud/replay';
import type { PlayerState } from '../../frame.ts';
import { FIELD_RANGE, fractalNoise, smokeField } from './smoke-field.ts';
import { ImpactEffects } from './impacts.ts';
import { GrenadeTrails } from './trails.ts';
import type { WorldShading } from './material.ts';

const SMOKE_RADIUS = 150;
const SMOKE_HEIGHT = 160;
const SMOKE_BLOOM = 1.2;
const SMOKE_FADE = 2.5;
const SMOKE_SLICES = 28;
const SMOKE_TINT = new THREE.Vector3(0.93, 0.95, 1);
const FIRE_RADIUS = 125;
const FIRE_FLAMES = 48;
const FIRE_GROW = 1.4;
const TRACER_SPEED = 7000;
const TRACER_LENGTH = 260;
const TRACER_RANGE = 3000;
const MUZZLE_TICKS = 2;
const DEG = Math.PI / 180;

const noise = /* glsl */ `
float hash3(vec3 p) {
	p = fract(p * 0.3183099 + 0.1);
	p *= 17.0;
	return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float noise3(vec3 x) {
	vec3 i = floor(x);
	vec3 f = fract(x);
	f = f * f * (3.0 - 2.0 * f);
	return mix(
		mix(mix(hash3(i), hash3(i + vec3(1, 0, 0)), f.x), mix(hash3(i + vec3(0, 1, 0)), hash3(i + vec3(1, 1, 0)), f.x), f.y),
		mix(mix(hash3(i + vec3(0, 0, 1)), hash3(i + vec3(1, 0, 1)), f.x), mix(hash3(i + vec3(0, 1, 1)), hash3(i + vec3(1, 1, 1)), f.x), f.y),
		f.z
	);
}
float fbm(vec3 p) {
	float v = 0.0;
	float a = 0.5;
	for (int i = 0; i < 4; i++) {
		v += a * noise3(p);
		p = p * 2.03 + vec3(1.7, 9.2, 3.1);
		a *= 0.5;
	}
	return v;
}
`;

const smokeVertex = /* glsl */ `
in float aSlice;
uniform vec3 uCamera;
uniform vec3 uCenter;
uniform vec3 uForward;
uniform vec3 uRight;
uniform vec3 uUp;
uniform vec2 uRange;
uniform float uExtent;
out vec3 vWorld;
flat out float vRatio;
void main() {
	float step = (uRange.y - uRange.x) / ${SMOKE_SLICES}.0;
	float far = uRange.y - aSlice * step;
	vRatio = max(far - step, 0.0) / far;
	vec3 toCenter = uCenter - uCamera;
	vec3 middle = uCenter + uForward * (far - dot(toCenter, uForward));
	vec3 world = middle + (uRight * position.x + uUp * position.y) * uExtent;
	vWorld = world;
	gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
}
`;

const smokeFragment = /* glsl */ `
precision highp float;
in vec3 vWorld;
flat in float vRatio;
uniform vec3 uCamera;
uniform vec3 uCenter;
uniform vec3 uRadii;
uniform float uGrowth;
uniform float uSpread;
uniform float uHasVolume;
uniform highp sampler3D uVolume;
uniform highp sampler3D uNoise;
uniform vec3 uVolumeMin;
uniform vec3 uVolumeSize;
uniform float uFade;
uniform float uSeed;
uniform float uTime;
uniform vec3 uLight;
uniform vec3 uShadow;
uniform vec3 uToLight;
out vec4 outColor;
vec2 boxHit(vec3 ro, vec3 rd) {
	vec3 inv = 1.0 / rd;
	vec3 t0 = (-vec3(1.0) - ro) * inv;
	vec3 t1 = (vec3(1.0) - ro) * inv;
	vec3 lo = min(t0, t1);
	vec3 hi = max(t0, t1);
	return vec2(max(max(lo.x, lo.y), lo.z), min(min(hi.x, hi.y), hi.z));
}
float cloud(vec3 p, float edge, float growth) {
	vec3 drift = vec3(uSeed, uSeed * 1.7, uTime * 0.05);
	float lumps = texture(uNoise, (p * 0.011 + drift) * 0.25).r;
	float inside = growth - edge + (lumps - 0.47) * 0.75;
	if (inside <= -0.1) return 0.0;
	float detail = texture(uNoise, (p * 0.034 - drift * 2.3) * 0.25).r;
	inside += (detail - 0.47) * 0.3;
	return smoothstep(0.0, 0.16, inside) * (0.55 + 0.9 * detail);
}
float density(vec3 q) {
	vec3 p = q * uRadii;
	if (uHasVolume > 0.5) {
		vec2 cell = texture(uVolume, (uCenter + p - uVolumeMin) / uVolumeSize).rg;
		float open = smoothstep(0.04, 0.4, cell.r);
		if (open <= 0.0) return 0.0;
		return open * cloud(p, (1.0 - cell.g) * ${FIELD_RANGE}, uSpread);
	}
	if (q.z < -0.92) return 0.0;
	float shape = length(q - vec3(0.0, 0.0, -0.12));
	return cloud(p, shape * 1.2, uGrowth) * smoothstep(-0.92, -0.8, q.z);
}
void main() {
	vec3 rdWorld = normalize(vWorld - uCamera);
	float sliceEnd = length(vWorld - uCamera);
	vec3 ro = (uCamera - uCenter) / uRadii;
	vec3 rd = rdWorld / uRadii;
	float scale = length(rd);
	rd /= scale;
	vec2 hit = boxHit(ro, rd);
	float t = max(max(hit.x, 0.0), sliceEnd * vRatio * scale);
	float tEnd = min(hit.y, sliceEnd * scale);
	if (tEnd <= t) discard;
	const int STEPS = 2;
	float stepLength = (tEnd - t) / float(STEPS);
	float jitter = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))) + vRatio * 7.13);
	t += stepLength * mix(0.5, jitter, 0.6);
	float transmittance = 1.0;
	vec3 light = vec3(0.0);
	float worldStep = stepLength / scale;
	for (int i = 0; i < STEPS; i++) {
		vec3 q = ro + rd * t;
		float d = density(q) * uFade;
		if (d > 0.001) {
			float extinction = d * 0.04 * worldStep;
			float absorbed = transmittance * (1.0 - exp(-extinction));
			float height = clamp(q.z * 0.5 + 0.5, 0.0, 1.0);
			float near = density(q + uToLight * 0.12);
			float far = density(q + uToLight * 0.34);
			float lit = (0.35 + 0.65 * height) * exp(-0.9 * near - 0.7 * far);
			light += absorbed * mix(uShadow, uLight, lit);
			transmittance *= exp(-extinction);
			if (transmittance < 0.02) break;
		}
		t += stepLength;
	}
	outColor = vec4(light, 1.0 - transmittance);
}
`;

const flameVertex = /* glsl */ `
in float aSeed;
out vec2 vUv;
out float vSeed;
void main() {
	vUv = uv;
	vSeed = aSeed;
	gl_Position = projectionMatrix * viewMatrix * modelMatrix * instanceMatrix * vec4(position, 1.0);
}
`;

const flameFragment = /* glsl */ `
precision highp float;
in vec2 vUv;
in float vSeed;
uniform float uTime;
uniform float uIntensity;
uniform highp sampler3D uNoise;
out vec4 outColor;
void main() {
	vec2 uv = vUv;
	float x = uv.x - 0.5;
	float rise = uTime * (1.1 + 0.6 * vSeed);
	float sway = texture(uNoise, vec3(uv.x * 0.2 + vSeed * 7.0, uv.y * 0.3 - rise * 0.35, vSeed * 3.0)).r - 0.47;
	float tongues = texture(uNoise, vec3((x + sway * 0.5) * 0.7 + vSeed * 5.0, uv.y * 0.4 - rise * 0.6, uTime * 0.05 + vSeed)).r;
	float taper = 0.44 * sqrt(max(1.0 - uv.y, 0.0)) * smoothstep(0.0, 0.12, uv.y + 0.05);
	float body = 1.0 - smoothstep(0.0, max(taper, 0.02), abs(x + sway * uv.y * 0.9));
	float flame = body * 1.25 - uv.y * 0.75 + (tongues - 0.5) * 2.1;
	float shape = smoothstep(0.05, 0.4, flame) * smoothstep(0.0, 0.05, body) * smoothstep(0.0, 0.1, uv.y);
	if (shape < 0.01) discard;
	float heat = clamp(flame * 1.1 - uv.y * 0.35, 0.0, 1.0);
	vec3 color = mix(vec3(0.75, 0.09, 0.005), vec3(1.7, 0.62, 0.09), smoothstep(0.0, 0.55, heat));
	color = mix(color, vec3(3.0, 1.9, 0.7), smoothstep(0.6, 1.0, heat));
	outColor = vec4(color * shape, shape * 0.65) * uIntensity;
}
`;

const spriteVertex = /* glsl */ `
out vec2 vUv;
void main() {
	vUv = uv;
	vec4 center = modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0);
	vec2 scale = vec2(length(modelMatrix[0].xyz), length(modelMatrix[1].xyz));
	center.xy += position.xy * scale;
	gl_Position = projectionMatrix * center;
}
`;

const blastFragment = /* glsl */ `
precision highp float;
in vec2 vUv;
uniform float uAge;
uniform float uKind;
uniform float uSeed;
uniform vec3 uSmoke;
out vec4 outColor;
${noise}
void main() {
	vec2 p = vUv * 2.0 - 1.0;
	float r = length(p);
	float n = fbm(vec3(p * 2.2 + uSeed, uAge * 1.5 + uSeed));
	if (uKind < 0.5) {
		float core = exp(-r * r * 5.0) * (1.0 - smoothstep(0.0, 0.25, uAge));
		float ring = exp(-pow((r - 0.2 - uAge) * 6.0, 2.0)) * (1.0 - smoothstep(0.0, 0.18, uAge));
		vec3 color = vec3(1.0, 0.98, 0.92) * (core * 60.0 + ring * 8.0);
		outColor = vec4(color, 0.0);
		return;
	}
	float edge = 1.0 - smoothstep(0.55 + 0.35 * n, 1.0, r);
	float fire = edge * (1.0 - smoothstep(0.05, 0.45, uAge));
	float smoke = edge * smoothstep(0.08, 0.3, uAge) * (1.0 - smoothstep(0.9, 1.8, uAge)) * 0.7;
	vec3 hot = mix(vec3(1.0, 0.35, 0.05), vec3(1.0, 0.85, 0.5), n) * (6.0 + 20.0 * (1.0 - uAge * 3.0));
	vec3 color = hot * fire * n + uSmoke * smoke * (0.6 + 0.4 * n);
	float alpha = clamp(smoke * (0.4 + 0.6 * n), 0.0, 1.0);
	outColor = vec4(color, alpha);
}
`;

const glowFragment = /* glsl */ `
precision highp float;
in vec2 vUv;
uniform vec3 uColor;
out vec4 outColor;
void main() {
	float r = length(vUv * 2.0 - 1.0);
	float glow = exp(-r * r * 4.0);
	outColor = vec4(uColor * glow, 1.0);
}
`;

const EMPTY_VOLUME = new THREE.Data3DTexture(new Uint8Array(2), 1, 1, 1);
EMPTY_VOLUME.format = THREE.RGFormat;
EMPTY_VOLUME.needsUpdate = true;

let noiseTexture: THREE.Data3DTexture | null = null;

function sharedNoise(): THREE.Data3DTexture {
	if (noiseTexture) return noiseTexture;
	noiseTexture = new THREE.Data3DTexture(fractalNoise(64), 64, 64, 64);
	noiseTexture.format = THREE.RedFormat;
	noiseTexture.minFilter = THREE.LinearFilter;
	noiseTexture.magFilter = THREE.LinearFilter;
	noiseTexture.wrapS = noiseTexture.wrapT = noiseTexture.wrapR = THREE.RepeatWrapping;
	noiseTexture.unpackAlignment = 1;
	noiseTexture.needsUpdate = true;
	return noiseTexture;
}

interface SmokeTexture {
	texture: THREE.Data3DTexture;
	min: THREE.Vector3;
	size: THREE.Vector3;
	bounds: THREE.Box3;
}

const smokeTextures = new WeakMap<SmokeVolume, SmokeTexture>();

function smokeTexture(volume: SmokeVolume): SmokeTexture {
	let cached = smokeTextures.get(volume);
	if (cached) return cached;
	const [nx, ny, nz] = volume.dims;
	const { data, inside } = smokeField(volume);
	const bounds = new THREE.Box3();
	const point = new THREE.Vector3();
	for (const cell of inside) {
		const x = cell % nx;
		const y = Math.floor(cell / nx) % ny;
		const z = Math.floor(cell / (nx * ny));
		point.set(x + 0.5, y + 0.5, z + 0.5).multiplyScalar(volume.cell);
		bounds.expandByPoint(point);
	}
	const texture = new THREE.Data3DTexture(data, nx, ny, nz);
	texture.format = THREE.RGFormat;
	texture.minFilter = THREE.LinearFilter;
	texture.magFilter = THREE.LinearFilter;
	texture.unpackAlignment = 1;
	texture.needsUpdate = true;
	const min = new THREE.Vector3(...volume.min);
	bounds.expandByScalar(volume.cell * 2).translate(min);
	cached = {
		texture,
		min,
		size: new THREE.Vector3(nx, ny, nz).multiplyScalar(volume.cell),
		bounds
	};
	smokeTextures.set(volume, cached);
	return cached;
}

interface Smoke {
	mesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
}

function sliceGeometry(): THREE.BufferGeometry {
	const positions: number[] = [];
	const slices: number[] = [];
	for (let k = 0; k < SMOKE_SLICES; k++)
		for (const [x, y] of [
			[-1, -1],
			[1, -1],
			[1, 1],
			[-1, -1],
			[1, 1],
			[-1, 1]
		]) {
			positions.push(x!, y!, 0);
			slices.push(k);
		}
	const geometry = new THREE.BufferGeometry();
	geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
	geometry.setAttribute('aSlice', new THREE.Float32BufferAttribute(slices, 1));
	return geometry;
}

interface Fire {
	flames: THREE.InstancedMesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
	glow: THREE.Mesh<THREE.CircleGeometry, THREE.ShaderMaterial>;
}

function hash(value: number): number {
	let x = Math.imul(value ^ 0x9e3779b9, 0x85ebca6b);
	x ^= x >>> 13;
	x = Math.imul(x, 0xc2b2ae35);
	return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}

function effectSeed(effect: ReplayEffect): number {
	return Math.abs(Math.round(effect.x * 7 + effect.y * 13 + effect.startTick)) % 1000;
}

export class GameEffects {
	readonly root = new THREE.Group();
	private smokes: Smoke[] = [];
	private fires: Fire[] = [];
	private blasts: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>[] = [];
	private muzzles: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>[] = [];
	private slices = sliceGeometry();
	private plane = new THREE.PlaneGeometry(1, 1);
	private flamePlane = new THREE.PlaneGeometry(1, 1).translate(0, 0.5, 0);
	private disc = new THREE.CircleGeometry(1, 32);
	private tracers: THREE.LineSegments;
	private tracerPositions = new Float32Array(3 * 2 * 256);
	private light = new THREE.Vector3(1, 1, 1);
	private shadow = new THREE.Vector3(0.3, 0.3, 0.3);
	private toLight = new THREE.Vector3(0, 0, 1);
	private matrix = new THREE.Matrix4();
	private quaternion = new THREE.Quaternion();
	private vector = new THREE.Vector3();
	private direction = new THREE.Vector3();
	private time = 0;
	private impacts = new ImpactEffects();
	private trails = new GrenadeTrails();

	constructor() {
		this.root.add(this.impacts.root, this.trails.mesh);
		const geometry = new THREE.BufferGeometry();
		geometry.setAttribute(
			'position',
			new THREE.BufferAttribute(this.tracerPositions, 3).setUsage(THREE.DynamicDrawUsage)
		);
		this.tracers = new THREE.LineSegments(
			geometry,
			new THREE.LineBasicMaterial({
				color: new THREE.Color(5, 3.6, 1.6),
				transparent: true,
				blending: THREE.AdditiveBlending,
				depthWrite: false
			})
		);
		this.tracers.frustumCulled = false;
		this.root.add(this.tracers);
	}

	setShading(shading: WorldShading | null) {
		const sky = shading?.uniforms.uAmbientSky?.value as THREE.Vector3 | undefined;
		const sun = shading?.uniforms.uSunColor?.value as THREE.Vector3 | undefined;
		if (sky) {
			const luma = (v: THREE.Vector3) => v.x * 0.2126 + v.y * 0.7152 + v.z * 0.0722;
			const ambient = luma(sky);
			const direct = sun ? luma(sun) : 0;
			this.light.setScalar(ambient * 1.15 + direct * 0.15).multiply(SMOKE_TINT);
			this.shadow.setScalar(ambient * 0.6).multiply(SMOKE_TINT);
			const toSun = shading?.uniforms.uSunDir?.value as THREE.Vector3 | undefined;
			this.toLight.set(0, 0, 1);
			if (toSun && direct > 0) this.toLight.add(toSun).normalize();
			this.impacts.setLight(this.light);
		}
	}

	update(
		replay: RoundReplay,
		tick: number,
		players: PlayerState[],
		camera: THREE.Camera,
		muzzle: (index: number, target: THREE.Vector3) => THREE.Vector3 | null,
		time: number
	) {
		this.time = time;
		const { meta } = replay;
		let smokes = 0;
		let fires = 0;
		let blasts = 0;
		for (const effect of meta.effects) {
			if (tick < effect.startTick || tick > effect.endTick) continue;
			const age = (tick - effect.startTick) / meta.tickRate;
			const left = (effect.endTick - tick) / meta.tickRate;
			if (effect.type === 'smoke')
				this.updateSmoke(this.smoke(smokes++), effect, age, left, camera);
			else if (effect.type === 'molotov')
				this.updateFire(this.fire(fires++), effect, age, left, camera);
			else if (effect.type === 'flash' || effect.type === 'he')
				this.updateBlast(this.blast(blasts++), effect, age);
		}
		for (let i = smokes; i < this.smokes.length; i++) this.smokes[i]!.mesh.visible = false;
		for (let i = fires; i < this.fires.length; i++) {
			this.fires[i]!.flames.visible = false;
			this.fires[i]!.glow.visible = false;
		}
		for (let i = blasts; i < this.blasts.length; i++) this.blasts[i]!.visible = false;
		this.impacts.update(replay, tick);
		this.trails.update(replay, tick);
		this.updateShots(replay, tick, players, muzzle);
	}

	warm() {
		this.smoke(0);
		this.fire(0);
		this.blast(0);
		this.muzzle(0);
		this.impacts.warm();
		const hidden: THREE.Object3D[] = [];
		this.root.traverse((object) => {
			if (object.visible) return;
			hidden.push(object);
			object.visible = true;
		});
		return () => {
			for (const object of hidden) object.visible = false;
		};
	}

	private smoke(index: number): Smoke {
		let smoke = this.smokes[index];
		if (!smoke) {
			const material = new THREE.ShaderMaterial({
				glslVersion: THREE.GLSL3,
				vertexShader: smokeVertex,
				fragmentShader: smokeFragment,
				uniforms: {
					uCamera: { value: new THREE.Vector3() },
					uCenter: { value: new THREE.Vector3() },
					uRadii: { value: new THREE.Vector3() },
					uForward: { value: new THREE.Vector3() },
					uRight: { value: new THREE.Vector3() },
					uUp: { value: new THREE.Vector3() },
					uRange: { value: new THREE.Vector2() },
					uExtent: { value: 1 },
					uGrowth: { value: 1 },
					uSpread: { value: 1 },
					uHasVolume: { value: 0 },
					uVolume: { value: EMPTY_VOLUME },
					uNoise: { value: sharedNoise() },
					uVolumeMin: { value: new THREE.Vector3() },
					uVolumeSize: { value: new THREE.Vector3(1, 1, 1) },
					uFade: { value: 1 },
					uSeed: { value: 0 },
					uTime: { value: 0 },
					uLight: { value: this.light },
					uShadow: { value: this.shadow },
					uToLight: { value: this.toLight }
				},
				transparent: true,
				depthWrite: false,
				side: THREE.DoubleSide,
				blending: THREE.CustomBlending,
				blendSrc: THREE.OneFactor,
				blendDst: THREE.OneMinusSrcAlphaFactor
			});
			smoke = { mesh: new THREE.Mesh(this.slices, material) };
			smoke.mesh.frustumCulled = false;
			smoke.mesh.renderOrder = 5;
			this.root.add(smoke.mesh);
			this.smokes.push(smoke);
		}
		smoke.mesh.visible = true;
		return smoke;
	}

	private updateSmoke(
		smoke: Smoke,
		effect: ReplayEffect,
		age: number,
		left: number,
		camera: THREE.Camera
	) {
		const mesh = smoke.mesh;
		const u = mesh.material.uniforms;
		const growth = 1 - Math.pow(1 - Math.min(1, age / SMOKE_BLOOM), 3);
		const center = u.uCenter!.value as THREE.Vector3;
		const radii = u.uRadii!.value as THREE.Vector3;
		const volume = effect.volume ? smokeTexture(effect.volume) : null;
		u.uHasVolume!.value = volume ? 1 : 0;
		u.uSpread!.value = growth;
		if (volume) {
			u.uVolume!.value = volume.texture;
			(u.uVolumeMin!.value as THREE.Vector3).copy(volume.min);
			(u.uVolumeSize!.value as THREE.Vector3).copy(volume.size);
			volume.bounds.getCenter(center);
			volume.bounds.getSize(radii).multiplyScalar(0.5);
		} else {
			center.set(effect.x, effect.y, effect.z + SMOKE_HEIGHT * 0.45);
			radii.set(SMOKE_RADIUS, SMOKE_RADIUS, SMOKE_HEIGHT * 0.6);
		}
		const eye = (u.uCamera!.value as THREE.Vector3).copy(camera.position);
		const forward = camera.getWorldDirection(u.uForward!.value as THREE.Vector3);
		(u.uRight!.value as THREE.Vector3).setFromMatrixColumn(camera.matrixWorld, 0);
		(u.uUp!.value as THREE.Vector3).setFromMatrixColumn(camera.matrixWorld, 1);
		const extent = radii.length();
		const along = this.vector.copy(center).sub(eye).dot(forward);
		const near = (camera as THREE.PerspectiveCamera).near ?? 1;
		(u.uRange!.value as THREE.Vector2).set(Math.max(along - extent, near * 1.5), along + extent);
		u.uExtent!.value = extent;
		mesh.visible = along + extent > near * 1.5;
		u.uGrowth!.value = 0.25 + 0.75 * growth;
		u.uFade!.value = Math.min(1, left / SMOKE_FADE) * Math.min(1, age * 4);
		u.uSeed!.value = effectSeed(effect) * 0.37;
		u.uTime!.value = this.time;
	}

	private fire(index: number): Fire {
		let fire = this.fires[index];
		if (!fire) {
			const material = new THREE.ShaderMaterial({
				glslVersion: THREE.GLSL3,
				vertexShader: flameVertex,
				fragmentShader: flameFragment,
				uniforms: {
					uTime: { value: 0 },
					uIntensity: { value: 1 },
					uNoise: { value: sharedNoise() }
				},
				transparent: true,
				depthWrite: false,
				blending: THREE.CustomBlending,
				blendSrc: THREE.OneFactor,
				blendDst: THREE.OneMinusSrcAlphaFactor,
				side: THREE.DoubleSide
			});
			const flames = new THREE.InstancedMesh(this.flamePlane, material, FIRE_FLAMES);
			const seeds = new Float32Array(FIRE_FLAMES).map((_, i) => hash(i * 17 + index * 101));
			flames.geometry = this.flamePlane.clone();
			flames.geometry.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 1));
			flames.frustumCulled = false;
			flames.renderOrder = 6;
			const glow = new THREE.Mesh(
				this.disc,
				new THREE.ShaderMaterial({
					glslVersion: THREE.GLSL3,
					vertexShader: /* glsl */ `out vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
					fragmentShader: glowFragment,
					uniforms: { uColor: { value: new THREE.Vector3(3, 0.9, 0.2) } },
					transparent: true,
					depthWrite: false,
					blending: THREE.AdditiveBlending,
					polygonOffset: true,
					polygonOffsetFactor: -2,
					polygonOffsetUnits: -8
				})
			);
			glow.renderOrder = 5;
			fire = { flames, glow };
			this.root.add(flames, glow);
			this.fires.push(fire);
		}
		fire.flames.visible = true;
		fire.glow.visible = true;
		return fire;
	}

	private updateFire(
		fire: Fire,
		effect: ReplayEffect,
		age: number,
		left: number,
		camera: THREE.Camera
	) {
		const seed = effectSeed(effect);
		const spread = Math.min(1, 0.3 + age / FIRE_GROW);
		const fade = Math.min(1, left / 0.8, age * 3);
		const yaw = Math.atan2(camera.position.y - effect.y, camera.position.x - effect.x);
		this.quaternion.setFromEuler(new THREE.Euler(Math.PI / 2, 0, yaw - Math.PI / 2, 'ZXY'));
		for (let i = 0; i < FIRE_FLAMES; i++) {
			const angle = hash(seed * 31 + i) * Math.PI * 2;
			const distance = Math.sqrt(hash(seed * 57 + i * 3)) * FIRE_RADIUS * spread;
			const height = (28 + 44 * hash(seed + i * 11)) * (0.6 + 0.4 * fade);
			const width = height * (0.55 + 0.25 * hash(seed + i * 5));
			this.vector.set(
				effect.x + Math.cos(angle) * distance,
				effect.y + Math.sin(angle) * distance,
				effect.z + 1
			);
			this.matrix.compose(this.vector, this.quaternion, new THREE.Vector3(width, height, 1));
			fire.flames.setMatrixAt(i, this.matrix);
		}
		fire.flames.instanceMatrix.needsUpdate = true;
		fire.flames.material.uniforms.uTime!.value = this.time + seed;
		fire.flames.material.uniforms.uIntensity!.value = fade;
		fire.glow.position.set(effect.x, effect.y, effect.z + 2);
		fire.glow.scale.setScalar(FIRE_RADIUS * spread * 1.4);
		(fire.glow.material.uniforms.uColor!.value as THREE.Vector3)
			.set(1.6, 0.5, 0.08)
			.multiplyScalar(fade);
	}

	private blast(index: number) {
		let mesh = this.blasts[index];
		if (!mesh) {
			mesh = new THREE.Mesh(
				this.plane,
				new THREE.ShaderMaterial({
					glslVersion: THREE.GLSL3,
					vertexShader: spriteVertex,
					fragmentShader: blastFragment,
					uniforms: {
						uAge: { value: 0 },
						uKind: { value: 0 },
						uSeed: { value: 0 },
						uSmoke: { value: this.shadow }
					},
					transparent: true,
					depthWrite: false,
					blending: THREE.CustomBlending,
					blendSrc: THREE.OneFactor,
					blendDst: THREE.OneMinusSrcAlphaFactor
				})
			);
			mesh.frustumCulled = false;
			mesh.renderOrder = 7;
			this.root.add(mesh);
			this.blasts.push(mesh);
		}
		mesh.visible = true;
		return mesh;
	}

	private updateBlast(
		mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>,
		effect: ReplayEffect,
		age: number
	) {
		const flash = effect.type === 'flash';
		if (age > (flash ? 0.4 : 2)) {
			mesh.visible = false;
			return;
		}
		const u = mesh.material.uniforms;
		u.uAge!.value = age;
		u.uKind!.value = flash ? 0 : 1;
		u.uSeed!.value = effectSeed(effect) * 0.1;
		mesh.position.set(effect.x, effect.y, effect.z + (flash ? 0 : 30));
		mesh.scale.setScalar(flash ? 160 : 260 * Math.min(1, 0.35 + age * 4));
	}

	private updateShots(
		replay: RoundReplay,
		tick: number,
		players: PlayerState[],
		muzzle: (index: number, target: THREE.Vector3) => THREE.Vector3 | null
	) {
		const { meta } = replay;
		let segments = 0;
		let flashes = 0;
		const maxAge = (TRACER_RANGE / TRACER_SPEED) * meta.tickRate;
		for (let i = 0; i < meta.shots.length; i += 2) {
			const shotTick = meta.shots[i]!;
			if (shotTick > tick) break;
			if (shotTick < tick - maxAge) continue;
			const index = meta.shots[i + 1]!;
			const shooter = players[index];
			if (!shooter?.alive) continue;
			const origin = muzzle(index, this.vector);
			if (!origin) continue;
			const impact = this.impacts.impactFor(shotTick, index, 0);
			let range = TRACER_RANGE;
			if (impact) {
				this.direction.copy(impact.position).sub(origin);
				range = Math.min(TRACER_RANGE, this.direction.length());
				this.direction.normalize();
			} else {
				const yaw = shooter.yaw * DEG;
				const pitch = shooter.pitch * DEG;
				this.direction.set(
					Math.cos(pitch) * Math.cos(yaw),
					Math.cos(pitch) * Math.sin(yaw),
					-Math.sin(pitch)
				);
			}
			const age = (tick - shotTick) / meta.tickRate;
			if (tick - shotTick <= MUZZLE_TICKS) {
				const flash = this.muzzle(flashes++);
				flash.position.copy(origin).addScaledVector(this.direction, 4);
				flash.scale.setScalar(18 + 10 * hash(shotTick + index));
			}
			if (
				segments < this.tracerPositions.length / 6 &&
				hash(shotTick * 13 + index) < 0.5 &&
				age * TRACER_SPEED - TRACER_LENGTH < range
			) {
				const travelled = age * TRACER_SPEED;
				const head = Math.min(range, travelled);
				const tail = Math.min(head, Math.max(0, travelled - TRACER_LENGTH));
				const o = segments * 6;
				this.tracerPositions[o] = origin.x + this.direction.x * tail;
				this.tracerPositions[o + 1] = origin.y + this.direction.y * tail;
				this.tracerPositions[o + 2] = origin.z + this.direction.z * tail;
				this.tracerPositions[o + 3] = origin.x + this.direction.x * head;
				this.tracerPositions[o + 4] = origin.y + this.direction.y * head;
				this.tracerPositions[o + 5] = origin.z + this.direction.z * head;
				segments++;
			}
		}
		const geometry = this.tracers.geometry;
		geometry.setDrawRange(0, segments * 2);
		(geometry.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
		for (let i = flashes; i < this.muzzles.length; i++) this.muzzles[i]!.visible = false;
	}

	private muzzle(index: number) {
		let mesh = this.muzzles[index];
		if (!mesh) {
			mesh = new THREE.Mesh(
				this.plane,
				new THREE.ShaderMaterial({
					glslVersion: THREE.GLSL3,
					vertexShader: spriteVertex,
					fragmentShader: glowFragment,
					uniforms: { uColor: { value: new THREE.Vector3(30, 18, 6) } },
					transparent: true,
					depthWrite: false,
					blending: THREE.AdditiveBlending
				})
			);
			mesh.frustumCulled = false;
			mesh.renderOrder = 7;
			this.root.add(mesh);
			this.muzzles.push(mesh);
		}
		mesh.visible = true;
		return mesh;
	}

	dispose() {
		for (const smoke of this.smokes) smoke.mesh.material.dispose();
		for (const fire of this.fires) {
			fire.flames.geometry.dispose();
			fire.flames.material.dispose();
			fire.flames.dispose();
			fire.glow.material.dispose();
		}
		for (const mesh of [...this.blasts, ...this.muzzles]) mesh.material.dispose();
		this.impacts.dispose();
		this.trails.dispose();
		this.tracers.geometry.dispose();
		(this.tracers.material as THREE.Material).dispose();
		for (const geometry of [this.slices, this.plane, this.flamePlane, this.disc])
			geometry.dispose();
	}
}
