import * as THREE from 'three';

const LAYER = 31;
const PER_FRAME = 3;

/**
 * Compiling a shader is not enough on Windows: the browser finishes it at the first draw, which
 * can freeze the picture. This draws each mesh into a single pixel beforehand.
 */
export class WarmDraws {
	private seen = new WeakMap<THREE.BufferGeometry, WeakSet<THREE.Material>>();
	private scene: THREE.Scene;
	private renderer: THREE.WebGLRenderer;
	private camera = new THREE.PerspectiveCamera();

	constructor(renderer: THREE.WebGLRenderer, scene: THREE.Scene) {
		this.renderer = renderer;
		this.scene = scene;
		this.camera.layers.set(LAYER);
	}

	/** Lights must be on the layer too, because they are part of the shader. */
	addLights() {
		for (const object of this.scene.children)
			if ((object as THREE.Light).isLight) object.layers.enable(LAYER);
	}

	unseen(root: THREE.Object3D): THREE.Mesh[] {
		const found: THREE.Mesh[] = [];
		root.traverse((object) => {
			const mesh = object as THREE.Mesh;
			const drawable = mesh.isMesh || (object as THREE.LineSegments).isLineSegments;
			if (!drawable || Array.isArray(mesh.material)) return;
			let materials = this.seen.get(mesh.geometry);
			if (!materials) this.seen.set(mesh.geometry, (materials = new WeakSet()));
			if (materials.has(mesh.material)) return;
			materials.add(mesh.material);
			found.push(mesh);
		});
		return found;
	}

	async run(root: THREE.Object3D, target: THREE.WebGLRenderTarget, valid: () => boolean) {
		const meshes = this.unseen(root);
		for (let i = 0; i < meshes.length; i += PER_FRAME) {
			if (i > 0) await new Promise(requestAnimationFrame);
			if (!valid()) return;
			this.draw(root, meshes.slice(i, i + PER_FRAME), target);
		}
	}

	private draw(root: THREE.Object3D, meshes: THREE.Mesh[], target: THREE.WebGLRenderTarget) {
		const { renderer, scene } = this;
		const undo: (() => void)[] = [];
		const set = <T extends object, K extends keyof T>(object: T, key: K, value: T[K]) => {
			const before = object[key];
			undo.push(() => (object[key] = before));
			object[key] = value;
		};
		if (!root.parent) {
			scene.add(root);
			undo.push(() => scene.remove(root));
		}
		for (const mesh of meshes) {
			mesh.layers.enable(LAYER);
			undo.push(() => mesh.layers.disable(LAYER));
			set(mesh, 'frustumCulled', false);
			const instanced = mesh as THREE.InstancedMesh;
			if (instanced.isInstancedMesh && instanced.count === 0) set(instanced, 'count', 1);
			const { start, count } = mesh.geometry.drawRange;
			if (count === 0) {
				mesh.geometry.setDrawRange(0, 6);
				undo.push(() => mesh.geometry.setDrawRange(start, count));
			}
			for (let object: THREE.Object3D | null = mesh; object; object = object.parent)
				if (!object.visible) set(object, 'visible', true);
		}
		set(scene, 'background', null);
		set(renderer, 'autoClear', false);
		const previous = renderer.getRenderTarget();
		const viewport = target.viewport.clone();
		target.viewport.set(0, 0, 1, 1);
		try {
			renderer.setRenderTarget(target);
			renderer.render(scene, this.camera);
		} finally {
			target.viewport.copy(viewport);
			renderer.setRenderTarget(previous);
			for (const step of undo.reverse()) step();
		}
	}
}
