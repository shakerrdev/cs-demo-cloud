import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import type { MapPackManifest, PackTextureRef, PackWorld } from '@cs-demo-cloud/replay';
import { createCs2Material, type MaterialExtras, type WorldShading } from './material.ts';
import { PostProcess, createSkyMesh } from './post.ts';
import { PlayerShadows, playerShadowUniforms, type ShadowCaster } from './player-shadows.ts';
import { DepthPrepass } from './prepass.ts';
import {
	createTexture,
	fetchPackTexture,
	textureUploader,
	type TextureUploader,
	supportsFormat,
	textureSupport,
	type TextureOptions,
	type TextureSupport
} from './textures.ts';
import {
	anglesToMatrix,
	createWorldShading,
	fogBlurMip,
	fogUniforms,
	type WorldShadingSetup
} from './world.ts';

const GLTF_TO_SOURCE = new THREE.Matrix4().set(
	0,
	0,
	1 / 0.0254,
	0,
	1 / 0.0254,
	0,
	0,
	0,
	0,
	1 / 0.0254,
	0,
	0,
	0,
	0,
	0,
	1
);

const CONCURRENT_DOWNLOADS = 6;

export type TextureQuality = 'auto' | 'high' | 'medium' | 'low';

const MEDIUM_TEXTURE_SIZE = 1024;
const AUTO_HIGH_BUDGET = 1.2e9;

export function resolveQuality(
	quality: TextureQuality,
	manifest: MapPackManifest
): Exclude<TextureQuality, 'auto'> {
	if (quality !== 'auto') return quality;
	const bytes = Object.values(manifest.textures).reduce(
		(sum, ref) => sum + (ref.file.startsWith('textures/') ? ref.bytes : 0),
		0
	);
	return bytes > AUTO_HIGH_BUDGET ? 'medium' : 'high';
}

export interface PackProgress {
	textures: number;
	texturesLoaded: number;
	preview: boolean;
	ready: boolean;
}

const PREVIEW_PRIORITY = 1;
const LARGE_BYTES = 48 * 1024 * 1024;

/** Browsers don't keep files this large in their normal cache. HDR data barely compresses. */
function tooLargeForCache(ref: PackTextureRef): boolean {
	return ref.format === 'bc6h' && ref.bytes > LARGE_BYTES;
}

interface LoadedWorld {
	world: PackWorld;
	group: THREE.Group;
	setup: WorldShadingSetup;
}

interface TextureJob {
	key: string;
	file: string;
	ref: PackTextureRef;
	priority: number;
	options: TextureOptions;
	targets: THREE.IUniform[];
	onLoad?: (texture: THREE.Texture) => void;
	low?: TextureJob;
	full?: TextureJob;
	texture?: THREE.Texture;
	done?: boolean;
}

export class UnsupportedPackError extends Error {}

export class MapPack {
	readonly manifest: MapPackManifest;
	readonly main: THREE.Group;
	readonly skyboxScene: THREE.Scene | null;
	readonly sky: THREE.Mesh<THREE.BoxGeometry, THREE.ShaderMaterial>;
	readonly skyboxCamera = new THREE.PerspectiveCamera(50, 1, 0.5, 200000);
	readonly post = new PostProcess();
	readonly progress: PackProgress = {
		textures: 0,
		texturesLoaded: 0,
		preview: false,
		ready: false
	};
	onChange: (() => void) | null = null;

	private base: string;
	private version: string;
	private support: TextureSupport;
	private shared: Record<string, THREE.IUniform>;
	private worlds: LoadedWorld[] = [];
	private jobs = new Map<string, TextureJob>();
	private queue: TextureJob[] = [];
	private active = 0;
	private previewPending = 0;
	private building = true;
	private textures = new Set<THREE.Texture>();
	private uploader: TextureUploader;
	private materials = new Set<THREE.Material>();
	private abort = new AbortController();
	private skyboxWorld: LoadedWorld | null = null;
	private quality: Exclude<TextureQuality, 'auto'>;
	private prepass: DepthPrepass | null = null;
	private playerShadows: PlayerShadows;

	private constructor(
		base: string,
		version: string,
		manifest: MapPackManifest,
		support: TextureSupport,
		quality: TextureQuality,
		uploader: TextureUploader
	) {
		this.uploader = uploader;
		this.quality = resolveQuality(quality, manifest);
		this.base = base;
		this.version = version;
		this.manifest = manifest;
		this.support = support;
		this.main = new THREE.Group();
		this.main.name = `cs2:${manifest.map}`;
		this.sky = createSkyMesh();
		const skybox = manifest.worlds.some((world) => world.kind === 'skybox');
		this.skyboxScene = skybox ? new THREE.Scene() : null;
		this.skyboxCamera.up.set(0, 0, 1);
		this.shared = {
			uCameraWorld: { value: new THREE.Vector3() },
			uCutZ: { value: 1e9 },
			uTime: { value: 0 },
			...playerShadowUniforms(),
			...fogUniforms(manifest, fogBlurMip(manifest))
		};
		this.playerShadows = new PlayerShadows(this.shared);
		(this.skyboxScene ?? this.main).add(this.sky);
	}

	static async load(
		renderer: THREE.WebGLRenderer,
		map: string,
		version: string,
		onProgress?: (progress: PackProgress) => void,
		quality: TextureQuality = 'auto'
	): Promise<MapPack> {
		const base = `/maps/3d/${map}`;
		const response = await fetch(`${base}/map.json?v=${version}`);
		if (!response.ok) throw new Error(`The 3D map could not be loaded (${response.status})`);
		const manifest = (await response.json()) as MapPackManifest;
		const support = textureSupport(renderer);
		const missing = (['bc1', 'bc7', 'bc6h'] as const).filter(
			(format) => !supportsFormat(support, format)
		);
		if (missing.length)
			throw new UnsupportedPackError(
				`This browser or GPU can’t show game textures (${missing.join(', ')} not supported)`
			);

		const pack = new MapPack(base, version, manifest, support, quality, textureUploader(renderer));
		try {
			await pack.build(onProgress);
		} catch (error) {
			pack.dispose();
			throw error;
		}
		return pack;
	}

	private url(file: string): string {
		return `${this.base}/${file}?v=${this.version}`;
	}

	private async build(onProgress?: (progress: PackProgress) => void) {
		const manifest = this.manifest;
		this.requestSky();
		this.requestPostProcess();

		const report = () => onProgress?.(this.progress);
		this.onTexture = () => {
			report();
			this.onChange?.();
		};

		const loading = manifest.worlds.map((world) => {
			const setup = createWorldShading(manifest, world, this.shared);
			this.requestWorldTextures(world, setup);
			return this.loadModel(world, setup).then((group) => ({ world, group, setup }));
		});
		this.pump();
		for (const loaded of await Promise.all(loading)) {
			this.worlds.push(loaded);
			if (loaded.world.kind === 'skybox') {
				if (!this.skyboxWorld) this.skyboxWorld = loaded;
				this.skyboxScene?.add(loaded.group);
			} else {
				this.main.add(loaded.group);
			}
		}

		const exposure = manifest.exposure ? (manifest.exposure.min + manifest.exposure.max) / 2 : 1;
		this.post.setTonemap(manifest.postProcess?.tonemap ?? null, exposure);
		this.post.setBloom(manifest.postProcess?.bloom ?? null);

		this.building = false;
		this.pump();
		this.updateProgress();
		report();
	}

	private onTexture: () => void = () => {};

	private async loadModel(world: PackWorld, setup: WorldShadingSetup): Promise<THREE.Group> {
		const response = await fetch(this.url(world.model), { signal: this.abort.signal });
		if (!response.ok) throw new Error(`${world.model} answered ${response.status}`);
		const loader = new GLTFLoader();
		loader.setMeshoptDecoder(MeshoptDecoder);
		const gltf = await loader.parseAsync(await response.arrayBuffer(), '');

		const replaced = new Map<THREE.Material, THREE.Material>();
		gltf.scene.traverse((object) => {
			const mesh = object as THREE.Mesh;
			if (!mesh.isMesh) return;
			const original = mesh.material as THREE.Material;
			let material = replaced.get(original);
			if (!material) {
				material = createCs2Material(
					original.userData as MaterialExtras,
					setup.shading,
					(path, srgb, target) => this.requestTexture(path, srgb, target)
				);
				replaced.set(original, material);
				this.materials.add(material);
				original.dispose();
			}
			mesh.material = material;
			mesh.matrixAutoUpdate = false;
			mesh.updateMatrix();
		});

		const group = new THREE.Group();
		group.name = world.id;
		group.matrixAutoUpdate = false;
		group.matrix.copy(GLTF_TO_SOURCE);
		group.add(gltf.scene);
		group.updateMatrixWorld(true);
		return group;
	}

	private requestTexture(path: string, srgb: boolean, target: THREE.IUniform, priority = 3) {
		const ref = this.manifest.textures[path];
		if (!ref || !supportsFormat(this.support, ref.format)) return;
		this.enqueue(
			`${path}|${srgb}`,
			ref,
			priority,
			{
				srgb,
				anisotropy: Math.min(8, this.support.anisotropy),
				maxSize: this.quality === 'medium' ? MEDIUM_TEXTURE_SIZE : undefined
			},
			target,
			undefined,
			this.quality === 'low'
		);
	}

	private enqueue(
		key: string,
		ref: PackTextureRef,
		priority: number,
		options: TextureOptions,
		target: THREE.IUniform | null,
		onLoad?: (texture: THREE.Texture) => void,
		lowOnly = false
	) {
		let job = this.jobs.get(key);
		if (!job && lowOnly && ref.low) {
			job = {
				key,
				file: ref.low.file,
				ref,
				priority: Math.min(priority, PREVIEW_PRIORITY),
				options,
				targets: [],
				onLoad
			};
			this.jobs.set(key, job);
			this.queue.push(job);
			this.progress.textures++;
			this.previewPending++;
		}
		if (!job) {
			job = { key, file: ref.file, ref, priority, options, targets: [], onLoad };
			this.jobs.set(key, job);
			this.queue.push(job);
			this.progress.textures++;
			if (ref.low) {
				const low: TextureJob = {
					key: `${key}|low`,
					file: ref.low.file,
					ref,
					priority: Math.min(priority, PREVIEW_PRIORITY),
					options,
					targets: job.targets,
					full: job
				};
				job.low = low;
				job.priority = priority + 2;
				this.queue.push(low);
				this.progress.textures++;
				if (low.priority <= PREVIEW_PRIORITY) this.previewPending++;
			}
			if (job.priority <= PREVIEW_PRIORITY) this.previewPending++;
		}
		if (!target) return;
		job.targets.push(target);
		const loaded = job.texture ?? job.low?.texture;
		if (loaded) target.value = loaded;
	}

	private apply(job: TextureJob, texture: THREE.Texture) {
		if (job.full?.done) {
			texture.dispose();
			return;
		}
		this.textures.add(texture);
		for (const target of job.targets) target.value = texture;
		job.texture = texture;
		const low = job.low?.texture;
		if (low) {
			low.dispose();
			this.textures.delete(low);
			job.low!.texture = undefined;
		}
		if (!job.full) job.onLoad?.(texture);
	}

	private requestWorldTextures(world: PackWorld, setup: WorldShadingSetup) {
		const textures = this.manifest.textures;
		const lightmaps = world.lightmaps;
		if (lightmaps) {
			const add = (
				path: string | null,
				target: THREE.IUniform,
				filter: TextureOptions['filter']
			) => {
				const ref = path ? textures[path] : undefined;
				if (ref && supportsFormat(this.support, ref.format))
					this.enqueue(`${path}|lightmap`, ref, 0, { clamp: true, filter }, target);
			};
			add(lightmaps.irradiance, setup.lightmapUniforms.irradiance, 'trilinear');
			add(
				lightmaps.directional ?? lightmaps.directionalSh?.[0] ?? null,
				setup.lightmapUniforms.directional,
				'trilinear'
			);
			add(lightmaps.shadows, setup.lightmapUniforms.shadows, 'linear');
		}
		const envMaps = world.envMaps;
		const envRef = envMaps ? textures[envMaps.texture] : undefined;
		if (
			envMaps &&
			envRef &&
			supportsFormat(this.support, envRef.format) &&
			envRef.depth * envRef.faces <= this.support.maxArrayLayers
		)
			this.enqueue(
				`${envMaps.texture}|envmap`,
				envRef,
				2,
				{ clamp: true, filter: 'trilinear', array: true },
				setup.envUniforms.texture,
				(texture) => {
					setup.envUniforms.mips.value = Math.max(0, texture.mipmaps.length - 1);
				}
			);
		const probes = world.probes;
		if (probes) {
			const irradiance = textures[probes.irradiance];
			if (
				irradiance &&
				supportsFormat(this.support, irradiance.format) &&
				irradiance.depth <= this.support.maxArrayLayers
			)
				this.enqueue(
					`${probes.irradiance}|probes`,
					irradiance,
					1,
					{ clamp: true, filter: 'linear', array: true },
					setup.probeUniforms.irradiance
				);
			const shadows = probes.shadows ? textures[probes.shadows] : undefined;
			if (shadows && supportsFormat(this.support, shadows.format))
				this.enqueue(
					`${probes.shadows}|probes`,
					shadows,
					1,
					{ clamp: true, filter: 'linear', array: true },
					setup.probeUniforms.shadows
				);
		}
	}

	private requestSky() {
		const sky = this.manifest.sky;
		const fog = this.manifest.fog?.cubemap;
		const uniforms = this.sky.material.uniforms;
		if (sky) {
			const ref = this.manifest.textures[sky.texture];
			const bias = 2 ** sky.exposureBias;
			(uniforms.uScale!.value as THREE.Vector3).set(
				sky.tint[0] * bias,
				sky.tint[1] * bias,
				sky.tint[2] * bias
			);
			(uniforms.uRotation!.value as THREE.Matrix3)
				.setFromMatrix4(anglesToMatrix(sky.angles))
				.transpose();
			if (ref && supportsFormat(this.support, ref.format))
				this.enqueue(`${sky.texture}|sky`, ref, 0, { filter: 'trilinear' }, uniforms.uSky!, () => {
					this.sky.visible = true;
				});
		}
		if (fog) {
			const ref = this.manifest.textures[fog.texture];
			if (ref && supportsFormat(this.support, ref.format)) {
				const key = fog.texture === sky?.texture ? `${sky.texture}|sky` : `${fog.texture}|fog`;
				this.enqueue(key, ref, 0, { filter: 'trilinear' }, this.shared.uFogCube!);
			}
		}
	}

	private requestPostProcess() {
		const lut = this.manifest.postProcess?.lut;
		const ref = lut ? this.manifest.textures[lut] : undefined;
		if (lut && ref)
			this.enqueue(`${lut}|lut`, ref, 0, { clamp: true, filter: 'linear' }, null, (texture) =>
				this.post.setLut(texture as THREE.Data3DTexture)
			);
	}

	private pump() {
		this.queue.sort((a, b) => a.priority - b.priority);
		while (this.active < CONCURRENT_DOWNLOADS && this.queue.length) {
			const job = this.queue.shift()!;
			this.active++;
			fetchPackTexture(
				this.url(job.file),
				this.abort.signal,
				job.file === job.ref.file && tooLargeForCache(job.ref)
			)
				.then((packed) => {
					if (this.abort.signal.aborted) return;
					this.uploader.add(
						createTexture(packed, job.options),
						(texture) => {
							this.apply(job, texture);
							this.onChange?.();
						},
						() => this.abort.signal.aborted
					);
				})
				.catch((error: Error) => {
					if (!this.abort.signal.aborted)
						console.warn(`Texture ${job.key} failed: ${error.message}`);
				})
				.finally(() => {
					this.active--;
					job.done = true;
					this.progress.texturesLoaded++;
					if (job.priority <= PREVIEW_PRIORITY) this.previewPending--;
					this.updateProgress();
					if (!this.abort.signal.aborted) {
						this.onTexture();
						this.pump();
					}
				});
		}
	}

	/** Textures arrive while the models still load, so nothing counts as done before those are in. */
	private updateProgress() {
		if (this.building) return;
		const ready = !this.queue.length && this.active === 0;
		if (ready) this.progress.ready = true;
		if (ready || this.previewPending === 0) this.progress.preview = true;
	}

	update(camera: THREE.PerspectiveCamera, time: number) {
		(this.shared.uCameraWorld!.value as THREE.Vector3).copy(camera.position);
		this.shared.uTime!.value = time;
		const skybox = this.skyboxWorld?.world.skyCamera;
		if (skybox) {
			const cam = this.skyboxCamera;
			cam.position
				.copy(camera.position)
				.divideScalar(skybox.scale)
				.add(new THREE.Vector3(...skybox.origin));
			cam.quaternion.copy(camera.quaternion);
			cam.fov = camera.fov;
			cam.aspect = camera.aspect;
			cam.near = Math.max(0.5, camera.near / skybox.scale);
			cam.far = 200000;
			cam.updateProjectionMatrix();
			cam.updateMatrixWorld(true);
		}
	}

	get characterShading(): WorldShading | null {
		return this.worlds.find((loaded) => loaded.world.kind === 'world')?.setup.shading ?? null;
	}

	renderPrepass(renderer: THREE.WebGLRenderer, camera: THREE.Camera) {
		if (!this.prepass) {
			const world = this.worlds.find((loaded) => loaded.world.kind === 'world');
			if (!world) return;
			this.prepass = new DepthPrepass(world.group, this.shared);
		}
		this.prepass.render(renderer, camera);
	}

	renderPlayerShadows(
		renderer: THREE.WebGLRenderer,
		casters: ShadowCaster[],
		viewer: THREE.Camera
	) {
		const toSun = this.characterShading?.uniforms.uSunDir?.value as THREE.Vector3 | undefined;
		if (toSun) this.playerShadows.render(renderer, casters, toSun, viewer);
	}

	hidePlayerShadow(index: number) {
		this.playerShadows.hide(index);
	}

	setCutZ(z: number) {
		this.shared.uCutZ!.value = z;
	}

	dispose() {
		this.abort.abort();
		this.queue = [];
		for (const texture of this.textures) texture.dispose();
		for (const material of this.materials) material.dispose();
		for (const { group, setup } of this.worlds) {
			group.traverse((object) => (object as THREE.Mesh).geometry?.dispose());
			setup.dispose();
		}
		this.prepass?.dispose();
		this.playerShadows.dispose();
		this.sky.geometry.dispose();
		this.sky.material.dispose();
		this.post.dispose();
	}
}
