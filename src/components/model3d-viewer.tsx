import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { MTLLoader } from 'three/examples/jsm/loaders/MTLLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { AlertTriangle, Camera, Expand, Focus, Grid2x2, Layers, LoaderCircle, RotateCw, Sun } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import type { Model3dExtractedFile } from '@/types';

export const WEBGL_PREVIEWABLE_FORMATS = new Set(['glb', 'gltf', 'obj', 'stl', 'fbx']);

type LightingPreset = 'studio' | 'neutral' | 'dramatic';

const LIGHTING_PRESETS: Record<LightingPreset, { label: string; bg: string; exposure: number; keyIntensity: number; fillIntensity: number; rimIntensity: number; envIntensity: number }> = {
  studio: { label: '棚拍明亮', bg: 'radial-gradient(circle at 50% 35%, #232730 0%, #12141a 70%, #0b0c10 100%)', exposure: 1.15, keyIntensity: 2.0, fillIntensity: 0.9, rimIntensity: 1.2, envIntensity: 0.9 },
  neutral: { label: '柔和中性', bg: 'radial-gradient(circle at 50% 40%, #2c303a 0%, #191c22 75%, #111318 100%)', exposure: 1.0, keyIntensity: 1.3, fillIntensity: 1.1, rimIntensity: 0.7, envIntensity: 1.05 },
  dramatic: { label: '暗调轮廓', bg: 'radial-gradient(circle at 50% 30%, #1b2028 0%, #0d1015 65%, #07080b 100%)', exposure: 1.25, keyIntensity: 2.6, fillIntensity: 0.35, rimIntensity: 2.1, envIntensity: 0.55 },
};

const LIGHTING_ORDER: LightingPreset[] = ['studio', 'neutral', 'dramatic'];

type MeshStats = { triangles: number; vertices: number; meshes: number };

type Props = {
  url: string;
  format: string;
  files?: Model3dExtractedFile[];
  className?: string;
  heightClass?: string;
  onSnapshot?: (file: File) => Promise<void> | void;
  onExpand?: () => void;
};

function formatCompactCount(count: number): string {
  if (count >= 1000000) return `${(count / 1000000).toFixed(2)}M`;
  if (count >= 1000) return `${(count / 1000).toFixed(1)}K`;
  return String(count);
}

function disposeObject3d(root: THREE.Object3D) {
  root.traverse(node => {
    const mesh = node as THREE.Mesh;
    if (mesh.geometry) mesh.geometry.dispose();
    const materials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
    for (const mat of materials) {
      for (const value of Object.values(mat)) {
        if (value && typeof value === 'object' && 'isTexture' in value && typeof (value as THREE.Texture).dispose === 'function') {
          (value as THREE.Texture).dispose();
        }
      }
      mat.dispose();
    }
  });
}

function applyWireframe(root: THREE.Object3D | null, enabled: boolean) {
  if (!root) return;
  root.traverse(node => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh) return;
    const materials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
    for (const mat of materials) {
      if ('wireframe' in mat) (mat as THREE.MeshStandardMaterial).wireframe = enabled;
    }
  });
}

function measureModel(root: THREE.Object3D): MeshStats {
  let triangles = 0;
  let vertices = 0;
  let meshes = 0;
  root.traverse(node => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    meshes++;
    const pos = mesh.geometry.getAttribute('position');
    if (pos) vertices += pos.count;
    const index = mesh.geometry.getIndex();
    if (index) triangles += Math.floor(index.count / 3);
    else if (pos) triangles += Math.floor(pos.count / 3);
  });
  return { triangles, vertices, meshes };
}

export default function Model3dViewer({ url, format, files, className, heightClass = 'h-[340px] sm:h-[380px]', onSnapshot, onExpand }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const modelRootRef = useRef<THREE.Object3D | null>(null);
  const gridRef = useRef<THREE.GridHelper | null>(null);
  const lightsRef = useRef<{ key: THREE.DirectionalLight; fill: THREE.DirectionalLight; rim: THREE.DirectionalLight } | null>(null);
  const defaultCameraPosRef = useRef<THREE.Vector3>(new THREE.Vector3(2.4, 1.7, 2.8));
  const defaultTargetRef = useRef<THREE.Vector3>(new THREE.Vector3(0, 0.7, 0));

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [stats, setStats] = useState<MeshStats | null>(null);
  const [autoRotate, setAutoRotate] = useState(true);
  const [wireframe, setWireframe] = useState(false);
  const [showGrid, setShowGrid] = useState(true);
  const [lighting, setLighting] = useState<LightingPreset>('studio');
  const [capturing, setCapturing] = useState(false);

  const autoRotateRef = useRef(autoRotate);
  autoRotateRef.current = autoRotate;
  const wireframeRef = useRef(wireframe);
  wireframeRef.current = wireframe;

  useEffect(() => {
    const controls = controlsRef.current;
    if (controls) controls.autoRotate = autoRotate;
  }, [autoRotate]);

  useEffect(() => {
    applyWireframe(modelRootRef.current, wireframe);
  }, [wireframe]);

  useEffect(() => {
    if (gridRef.current) gridRef.current.visible = showGrid;
  }, [showGrid]);

  useEffect(() => {
    const preset = LIGHTING_PRESETS[lighting];
    const renderer = rendererRef.current;
    const lights = lightsRef.current;
    const scene = sceneRef.current;
    if (renderer) renderer.toneMappingExposure = preset.exposure;
    if (lights) {
      lights.key.intensity = preset.keyIntensity;
      lights.fill.intensity = preset.fillIntensity;
      lights.rim.intensity = preset.rimIntensity;
    }
    if (scene && 'environmentIntensity' in scene) {
      (scene as THREE.Scene & { environmentIntensity: number }).environmentIntensity = preset.envIntensity;
    }
  }, [lighting]);

  function resetCamera() {
    const camera = cameraRef.current;
    const controls = controlsRef.current;
    if (!camera || !controls) return;
    camera.position.copy(defaultCameraPosRef.current);
    controls.target.copy(defaultTargetRef.current);
    controls.update();
  }

  async function captureSnapshot() {
    if (!onSnapshot || capturing) return;
    const renderer = rendererRef.current;
    const scene = sceneRef.current;
    const camera = cameraRef.current;
    if (!renderer || !scene || !camera) return;
    setCapturing(true);
    try {
      renderer.render(scene, camera);
      const blob = await new Promise<Blob | null>(resolve => renderer.domElement.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('无法截取当前 3D 画面。');
      const file = new File([blob], `3d-view-${Date.now()}.png`, { type: 'image/png' });
      await onSnapshot(file);
    } finally {
      setCapturing(false);
    }
  }

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let disposed = false;
    let rafId = 0;

    setLoading(true);
    setError('');
    setStats(null);

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    } catch {
      setLoading(false);
      setError('当前浏览器环境不支持 WebGL 3D 渲染，请直接下载 3D 文件查看。');
      return;
    }

    const width = Math.max(container.clientWidth, 320);
    const height = Math.max(container.clientHeight, 240);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = LIGHTING_PRESETS[lighting].exposure;
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    renderer.domElement.style.display = 'block';
    container.innerHTML = '';
    container.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    const scene = new THREE.Scene();
    sceneRef.current = scene;

    // 离线内置棚拍环境贴图（无需外网 HDRI 请求，完全符合本地 CSP 策略）
    const pmrem = new THREE.PMREMGenerator(renderer);
    const roomEnv = new RoomEnvironment();
    const envTarget = pmrem.fromScene(roomEnv, 0.04);
    scene.environment = envTarget.texture;
    if ('environmentIntensity' in scene) {
      (scene as THREE.Scene & { environmentIntensity: number }).environmentIntensity = LIGHTING_PRESETS[lighting].envIntensity;
    }
    roomEnv.dispose();
    pmrem.dispose();

    const hemi = new THREE.HemisphereLight(0xf5f8ff, 0x222630, 0.65);
    scene.add(hemi);

    const preset = LIGHTING_PRESETS[lighting];
    const keyLight = new THREE.DirectionalLight(0xffffff, preset.keyIntensity);
    keyLight.position.set(4, 6, 5);
    scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0xdce8ff, preset.fillIntensity);
    fillLight.position.set(-5, 3, 2);
    scene.add(fillLight);

    const rimLight = new THREE.DirectionalLight(0xd9ff7a, preset.rimIntensity * 0.45);
    rimLight.position.set(-2, 4, -5);
    scene.add(rimLight);
    lightsRef.current = { key: keyLight, fill: fillLight, rim: rimLight };

    const grid = new THREE.GridHelper(6, 24, 0x3b4252, 0x232730);
    const gridMats = Array.isArray(grid.material) ? grid.material : [grid.material];
    for (const mat of gridMats) {
      mat.transparent = true;
      mat.opacity = 0.42;
    }
    grid.visible = showGrid;
    scene.add(grid);
    gridRef.current = grid;

    const camera = new THREE.PerspectiveCamera(40, width / height, 0.05, 200);
    camera.position.set(2.4, 1.7, 2.8);
    cameraRef.current = camera;

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.07;
    controls.autoRotate = autoRotateRef.current;
    controls.autoRotateSpeed = 1.6;
    controls.minDistance = 0.5;
    controls.maxDistance = 18;
    controls.target.set(0, 0.7, 0);
    controls.update();
    controlsRef.current = controls;

    // 用户开始拖拽交互时暂停自动旋转，避免与手动观察打架
    const onControlStart = () => {
      if (autoRotateRef.current) setAutoRotate(false);
    };
    controls.addEventListener('start', onControlStart);

    const resizeObserver = new ResizeObserver(entries => {
      const rect = entries[0]?.contentRect;
      if (!rect || rect.width <= 0 || rect.height <= 0 || disposed) return;
      camera.aspect = rect.width / rect.height;
      camera.updateProjectionMatrix();
      renderer.setSize(rect.width, rect.height);
    });
    resizeObserver.observe(container);

    const animate = () => {
      if (disposed) return;
      rafId = requestAnimationFrame(animate);
      controls.update();
      renderer.render(scene, camera);
    };
    animate();

    const mountModel = (object: THREE.Object3D) => {
      if (disposed) {
        disposeObject3d(object);
        return;
      }
      // 归一化尺寸并自动贴地居中，保证不同模型初始观感一致
      const box = new THREE.Box3().setFromObject(object);
      const size = new THREE.Vector3();
      const center = new THREE.Vector3();
      box.getSize(size);
      box.getCenter(center);
      const maxDim = Math.max(size.x, size.y, size.z);
      const scale = maxDim > 0 && Number.isFinite(maxDim) ? 2.1 / maxDim : 1;

      const wrapper = new THREE.Group();
      object.scale.setScalar(scale);
      object.position.set(-center.x * scale, -box.min.y * scale, -center.z * scale);
      wrapper.add(object);
      scene.add(wrapper);
      modelRootRef.current = wrapper;

      applyWireframe(wrapper, wireframeRef.current);
      setStats(measureModel(wrapper));

      const scaledBox = new THREE.Box3().setFromObject(wrapper);
      const scaledSize = new THREE.Vector3();
      const scaledCenter = new THREE.Vector3();
      scaledBox.getSize(scaledSize);
      scaledBox.getCenter(scaledCenter);
      const radius = Math.max(scaledSize.length() * 0.5, 0.8);
      const fovRad = (camera.fov * Math.PI) / 180;
      const dist = Math.max(radius / Math.sin(fovRad / 2) * 1.15, 2.2);

      defaultTargetRef.current.copy(scaledCenter);
      defaultCameraPosRef.current.set(scaledCenter.x + dist * 0.62, scaledCenter.y + dist * 0.36, scaledCenter.z + dist * 0.72);
      camera.position.copy(defaultCameraPosRef.current);
      controls.target.copy(defaultTargetRef.current);
      controls.update();
      setLoading(false);
    };

    const loadModel = async () => {
      const normalizedFmt = format.toLowerCase();
      try {
        if (normalizedFmt === 'glb' || normalizedFmt === 'gltf') {
          const loader = new GLTFLoader();
          const gltf = await loader.loadAsync(url);
          mountModel(gltf.scene);
        } else if (normalizedFmt === 'obj') {
          const objLoader = new OBJLoader();
          const baseDir = url.slice(0, url.lastIndexOf('/') + 1);
          const siblingMtl = files?.find(f => f.path.toLowerCase().endsWith('.mtl'));
          if (siblingMtl) {
            try {
              const mtlLoader = new MTLLoader();
              mtlLoader.setResourcePath(baseDir);
              const materials = await mtlLoader.loadAsync(siblingMtl.url);
              materials.preload();
              objLoader.setMaterials(materials);
            } catch { /* 若 MTL 缺失或贴图不完整则回退默认材质继续加载几何体 */ }
          }
          const group = await objLoader.loadAsync(url);
          // 对未带材质的 OBJ 白模补充柔和的 PBR 黏土材质以便立体观察
          const fallbackMat = new THREE.MeshStandardMaterial({ color: 0xd8dce3, roughness: 0.45, metalness: 0.1 });
          group.traverse(node => {
            const mesh = node as THREE.Mesh;
            if (mesh.isMesh && !mesh.material) mesh.material = fallbackMat;
          });
          mountModel(group);
        } else if (normalizedFmt === 'stl') {
          const loader = new STLLoader();
          const geometry = await loader.loadAsync(url);
          geometry.computeVertexNormals();
          const material = new THREE.MeshStandardMaterial({ color: 0xd8dce3, roughness: 0.42, metalness: 0.12 });
          mountModel(new THREE.Mesh(geometry, material));
        } else if (normalizedFmt === 'fbx') {
          const loader = new FBXLoader();
          const group = await loader.loadAsync(url);
          mountModel(group);
        } else {
          throw new Error(`暂不支持在线渲染 ${format.toUpperCase()} 格式。`);
        }
      } catch (err) {
        if (disposed) return;
        setLoading(false);
        setError(err instanceof Error ? err.message : '加载 3D 模型失败，可下载原文件本地查看。');
      }
    };

    void loadModel();

    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      controls.removeEventListener('start', onControlStart);
      controls.dispose();
      if (modelRootRef.current) {
        disposeObject3d(modelRootRef.current);
        modelRootRef.current = null;
      }
      envTarget.dispose();
      renderer.dispose();
      rendererRef.current = null;
      sceneRef.current = null;
      cameraRef.current = null;
      controlsRef.current = null;
      gridRef.current = null;
      lightsRef.current = null;
    };
  }, [url, format]);

  const cycleLighting = () => {
    setLighting(current => LIGHTING_ORDER[(LIGHTING_ORDER.indexOf(current) + 1) % LIGHTING_ORDER.length]);
  };

  return (
    <div
      className={cn('group relative w-full overflow-hidden select-none', heightClass, className)}
      style={{ background: LIGHTING_PRESETS[lighting].bg }}
    >
      <div
        ref={containerRef}
        onDoubleClick={resetCamera}
        className="h-full w-full cursor-grab active:cursor-grabbing"
        aria-label="交互式 3D 模型预览"
      />

      {loading ? (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-black/35 backdrop-blur-[2px]">
          <LoaderCircle className="size-5 animate-spin text-primary" />
          <span className="text-[11px] text-white/80">正在加载 {format.toUpperCase()} 3D 模型…</span>
        </div>
      ) : null}

      {error ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-black/60 px-6 text-center">
          <AlertTriangle className="size-5 text-amber-300/80" />
          <p className="max-w-sm text-xs leading-5 text-white/85">{error}</p>
        </div>
      ) : null}

      {/* 右下角（宽屏展示）：交互操作提示，避免窄屏与顶部工具栏重叠 */}
      {!loading && !error ? (
        <div className="pointer-events-none absolute bottom-3 right-3 hidden items-center gap-1.5 rounded-md bg-black/50 px-2 py-1 text-[10px] text-white/65 backdrop-blur-sm sm:flex">
          <span>左键旋转 · 滚轮缩放 · 右键平移 · 双击复位</span>
        </div>
      ) : null}

      {/* 右上角：3D 视口快捷工具栏 */}
      {!error ? (
        <div className="absolute right-3 top-3 flex items-center gap-1 rounded-lg border border-white/10 bg-black/55 p-1 backdrop-blur-md">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button type="button" variant="ghost" size="icon" aria-label="切换自动旋转" onClick={() => setAutoRotate(v => !v)} className={cn('size-7 text-white/75 hover:bg-white/10 hover:text-white [&_svg]:size-3.5', autoRotate && 'bg-primary/20 text-primary')}>
                <RotateCw className={cn(autoRotate && 'animate-[spin_6s_linear_infinite]')} />
              </Button>
            </TooltipTrigger>
            <TooltipContent className="text-xs">{autoRotate ? '暂停自动旋转' : '开启自动旋转'}</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button type="button" variant="ghost" size="icon" aria-label="切换线框模式" onClick={() => setWireframe(v => !v)} className={cn('size-7 text-white/75 hover:bg-white/10 hover:text-white [&_svg]:size-3.5', wireframe && 'bg-primary/20 text-primary')}>
                <Layers />
              </Button>
            </TooltipTrigger>
            <TooltipContent className="text-xs">{wireframe ? '关闭线框模式' : '查看网格线框'}</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button type="button" variant="ghost" size="icon" aria-label="切换地面网格" onClick={() => setShowGrid(v => !v)} className={cn('size-7 text-white/75 hover:bg-white/10 hover:text-white [&_svg]:size-3.5', showGrid && 'text-white')}>
                <Grid2x2 />
              </Button>
            </TooltipTrigger>
            <TooltipContent className="text-xs">{showGrid ? '隐藏地面网格' : '显示地面网格'}</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button type="button" variant="ghost" size="icon" aria-label="切换棚拍灯光" onClick={cycleLighting} className="size-7 text-white/75 hover:bg-white/10 hover:text-white [&_svg]:size-3.5">
                <Sun />
              </Button>
            </TooltipTrigger>
            <TooltipContent className="text-xs">灯光预设：{LIGHTING_PRESETS[lighting].label}（点击切换）</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button type="button" variant="ghost" size="icon" aria-label="重置视角" onClick={resetCamera} className="size-7 text-white/75 hover:bg-white/10 hover:text-white [&_svg]:size-3.5">
                <Focus />
              </Button>
            </TooltipTrigger>
            <TooltipContent className="text-xs">重置视角</TooltipContent>
          </Tooltip>

          {onSnapshot ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button type="button" variant="ghost" size="icon" aria-label="截取当前视角作为参考图" disabled={loading || capturing} onClick={() => void captureSnapshot()} className="size-7 text-white/75 hover:bg-white/10 hover:text-white [&_svg]:size-3.5">
                  {capturing ? <LoaderCircle className="animate-spin" /> : <Camera />}
                </Button>
              </TooltipTrigger>
              <TooltipContent className="text-xs">截取当前 3D 视角加入参考区</TooltipContent>
            </Tooltip>
          ) : null}

          {onExpand ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button type="button" variant="ghost" size="icon" aria-label="全屏检视 3D 模型" onClick={onExpand} className="size-7 text-white/75 hover:bg-white/10 hover:text-white [&_svg]:size-3.5">
                  <Expand />
                </Button>
              </TooltipTrigger>
              <TooltipContent className="text-xs">放大检视</TooltipContent>
            </Tooltip>
          ) : null}
        </div>
      ) : null}

      {/* 左下角：实时几何面数统计 */}
      {stats && !loading && !error ? (
        <div className="pointer-events-none absolute bottom-3 left-3 flex items-center gap-2 rounded-md bg-black/55 px-2.5 py-1 text-[10px] tabular-nums text-white/80 backdrop-blur-sm">
          <span className="font-medium text-primary">{format.toUpperCase()}</span>
          <span className="opacity-45">·</span>
          <span>{formatCompactCount(stats.triangles)} 三角面</span>
          <span className="opacity-45">·</span>
          <span>{formatCompactCount(stats.vertices)} 顶点</span>
        </div>
      ) : null}
    </div>
  );
}
