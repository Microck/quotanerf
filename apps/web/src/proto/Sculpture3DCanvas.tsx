import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import type { Provider } from "@quotanerf/shared";
import { PROVIDER_META } from "./fixtureData.ts";
import antigravityModel from "./models/antigravity.glb.gz?url";
import claudeModel from "./models/claude.glb.gz?url";
import codexModel from "./models/codex.glb.gz?url";
import { createLogoMorph, LOGO_MORPH_SECONDS, prepareOutline } from "./logo-morph.ts";

// The GLBs carry only POSITION and indices: loadProviderGeometry recomputes normals and no
// material samples UVs. Re-export with TEXCOORD_0 if a textured material is ever added.
// Hosts don't compress .glb responses, so the files are gzipped here (`gzip -9n`, about 2x
// smaller) and unpacked in the browser. Importing them gives hashed, long-cached URLs.
const MODEL_PATHS = {
  claude: claudeModel,
  codex: codexModel,
  antigravity: antigravityModel,
} satisfies Record<Provider, string>;

async function fetchModel(url: string): Promise<ArrayBuffer> {
  const response = await fetch(url);
  if (!response.ok || !response.body) throw new Error(`Could not load ${url}: ${response.status}`);
  return new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
}

const geometryCache = new Map<Provider, THREE.BufferGeometry>();
const pendingLoads = new Map<Provider, Promise<THREE.BufferGeometry>>();
const gltfLoader = new GLTFLoader();

function loadProviderGeometry(provider: Provider): Promise<THREE.BufferGeometry> {
  const cached = geometryCache.get(provider);
  if (cached) return Promise.resolve(cached);
  const existing = pendingLoads.get(provider);
  if (existing) return existing;

  const promise = fetchModel(MODEL_PATHS[provider])
    .then((buffer) => gltfLoader.parseAsync(buffer, ""))
    .then((gltf) => {
      const found = gltf.scene.getObjectByProperty("isMesh", true);
      if (!(found instanceof THREE.Mesh)) throw new Error(`No mesh found in ${MODEL_PATHS[provider]}`);
      const geom: THREE.BufferGeometry = found.geometry.clone();
      // Blender glTF exports Z-up -> Y-up (-90deg X); rotate +90deg X so logos stand upright
      geom.rotateX(Math.PI / 2);
      geom.computeBoundingBox();
      if (geom.boundingBox) {
        const center = new THREE.Vector3();
        const size = new THREE.Vector3();
        geom.boundingBox.getCenter(center);
        geom.boundingBox.getSize(size);
        geom.translate(-center.x, -center.y, -center.z);
        const maxDim = Math.max(size.x, size.y, 1e-6);
        const norm = 2.0 / maxDim;
        geom.scale(norm, norm, norm);
      }
      geom.computeVertexNormals();
      geometryCache.set(provider, geom);
      return geom;
    })
    .finally(() => {
      pendingLoads.delete(provider);
    });

  pendingLoads.set(provider, promise);
  return promise;
}

function wrapAngleRad(a: number): number {
  let r = (a + Math.PI) % (Math.PI * 2);
  if (r < 0) r += Math.PI * 2;
  return r - Math.PI;
}

/* ── Pass 1 Mask Material (live 3D bevel edge + alpha + specular for Gem Smoke) ── */

const MASK_VERT = /* glsl */ `
  varying vec3 vViewNormal;
  varying vec3 vViewDir;

  void main() {
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    vViewNormal = normalize(normalMatrix * normal);
    vViewDir = normalize(-mvPos.xyz);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const MASK_FRAG = /* glsl */ `
  precision highp float;
  varying vec3 vViewNormal;
  varying vec3 vViewDir;

  void main() {
    vec3 N = normalize(vViewNormal);
    vec3 V = normalize(vViewDir);
    float ndotv = clamp(abs(dot(N, V)), 0.0, 1.0);
    float edge = pow(1.0 - ndotv, 1.15);

    vec3 L = normalize(vec3(-0.55, 0.72, 0.65));
    vec3 H = normalize(L + V);
    float spec = pow(max(dot(N, H), 0.0), 28.0);
    float rim = pow(1.0 - ndotv, 2.4) * 0.45;
    float shine = clamp(spec * 0.85 + rim, 0.0, 1.0);

    gl_FragColor = vec4(edge, 1.0, shine, 1.0);
  }
`;

/* ── Pass 2 Red Gem Smoke Shader (optimized 25-tap dual-ring blur, paper.design/gem-smoke) ── */

const GEM_SMOKE_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const GEM_SMOKE_FRAG = /* glsl */ `
  precision highp float;

  uniform sampler2D u_maskTex;
  uniform vec2 u_texelSize;
  uniform float u_time;
  uniform float u_speed;

  varying vec2 vUv;

  float sst(float a, float b, float x) {
    return smoothstep(a, b, x);
  }

  // Fast 13-tap Poisson-disk blur on R (edge) and G (alpha)
  vec2 blurDiskRG(sampler2D tex, vec2 uv, float radiusPx) {
    vec2 r = u_texelSize * radiusPx;
    vec2 sum = texture2D(tex, uv).rg * 0.22;
    sum += texture2D(tex, clamp(uv + vec2( 1.0,  0.0) * r * 0.55, 0.002, 0.998)).rg * 0.085;
    sum += texture2D(tex, clamp(uv + vec2(-1.0,  0.0) * r * 0.55, 0.002, 0.998)).rg * 0.085;
    sum += texture2D(tex, clamp(uv + vec2( 0.0,  1.0) * r * 0.55, 0.002, 0.998)).rg * 0.085;
    sum += texture2D(tex, clamp(uv + vec2( 0.0, -1.0) * r * 0.55, 0.002, 0.998)).rg * 0.085;
    sum += texture2D(tex, clamp(uv + vec2( 0.707,  0.707) * r, 0.002, 0.998)).rg * 0.055;
    sum += texture2D(tex, clamp(uv + vec2(-0.707,  0.707) * r, 0.002, 0.998)).rg * 0.055;
    sum += texture2D(tex, clamp(uv + vec2( 0.707, -0.707) * r, 0.002, 0.998)).rg * 0.055;
    sum += texture2D(tex, clamp(uv + vec2(-0.707, -0.707) * r, 0.002, 0.998)).rg * 0.055;
    sum += texture2D(tex, clamp(uv + vec2( 1.0,  0.0) * r, 0.002, 0.998)).rg * 0.055;
    sum += texture2D(tex, clamp(uv + vec2(-1.0,  0.0) * r, 0.002, 0.998)).rg * 0.055;
    sum += texture2D(tex, clamp(uv + vec2( 0.0,  1.0) * r, 0.002, 0.998)).rg * 0.055;
    sum += texture2D(tex, clamp(uv + vec2( 0.0, -1.0) * r, 0.002, 0.998)).rg * 0.055;
    return sum;
  }

  void main() {
    float t = u_time * u_speed;

    vec4 centerSample = texture2D(u_maskTex, vUv);
    // Crisp 5-tap anti-aliased alpha
    float imgAlpha =
      centerSample.g * 0.4 +
      texture2D(u_maskTex, clamp(vUv + vec2(u_texelSize.x, 0.0), 0.002, 0.998)).g * 0.15 +
      texture2D(u_maskTex, clamp(vUv - vec2(u_texelSize.x, 0.0), 0.002, 0.998)).g * 0.15 +
      texture2D(u_maskTex, clamp(vUv + vec2(0.0, u_texelSize.y), 0.002, 0.998)).g * 0.15 +
      texture2D(u_maskTex, clamp(vUv - vec2(0.0, u_texelSize.y), 0.002, 0.998)).g * 0.15;

    vec2 nearBlur = blurDiskRG(u_maskTex, vUv, 7.5);
    vec2 wideBlur = blurDiskRG(u_maskTex, vUv, 22.0);

    float bevelEdge = clamp(nearBlur.x * 0.74 + (1.0 - nearBlur.y) * 0.62, 0.0, 1.0);
    float roundness = clamp(1.0 - bevelEdge, 0.0, 1.0);

    // Centered UV space for curling smoke ribbons (paper.design/gem-smoke formulation)
    vec2 p = (vUv - 0.5) * 2.05;
    float angle = -0.35;
    mat2 rot = mat2(cos(angle), -sin(angle), sin(angle), cos(angle));
    vec2 smokeUV = rot * p;

    float innerDist = 0.85;
    float outerDist = 0.72;

    vec2 innerUV = smokeUV * 1.15;
    vec2 outerUV = smokeUV * 1.0;

    innerUV.y += innerDist * (1.0 - sst(0.0, 1.0, length(0.42 * innerUV))) - 0.36 * innerDist;
    outerUV.y += outerDist * (1.0 - sst(0.0, 1.0, length(0.42 * outerUV))) - 0.36 * outerDist;

    float innerSwirl = innerDist * (0.25 + 0.75 * roundness);
    float outerSwirl = outerDist;

    for (int i = 1; i < 5; i++) {
      float fi = float(i);
      innerUV.x += (innerSwirl / fi) * cos(t + fi * 2.85 * innerUV.y);
      innerUV.y += (innerSwirl / fi) * cos(t + fi * 1.55 * innerUV.x);

      outerUV.x += (outerSwirl / fi) * cos(t + fi * 2.85 * outerUV.y);
      outerUV.y += (outerSwirl / fi) * cos(t + fi * 1.55 * outerUV.x);
    }

    float innerShape = exp(-1.55 * dot(innerUV, innerUV));
    float outerShape = exp(-1.5 * dot(outerUV, outerUV));

    float distFromCenter = length(vUv - 0.5);
    float edgeFade = 1.0 - sst(0.28, 0.495, distFromCenter);
    float outerProximity = clamp(wideBlur.y * 1.45 + (1.0 - sst(0.18, 0.47, distFromCenter)) * 0.65, 0.0, 1.0);

    float outerMask = 0.58 * (1.0 - imgAlpha) * edgeFade * outerProximity;
    float innerMask = imgAlpha;

    float innerVal = innerShape * innerMask;
    float outerVal = outerShape * outerMask;

    vec3 colDeepCrimson = vec3(0.49, 0.055, 0.045);
    vec3 colVermilion   = vec3(0.85, 0.22, 0.12);
    vec3 colRoseGlass   = vec3(0.99, 0.87, 0.84);
    vec3 colPearlCore   = vec3(0.995, 0.978, 0.972);

    float field = clamp((innerVal + outerVal) * 2.65, 0.0, 2.65);
    float s1 = sst(0.0, 1.0, clamp(field, 0.0, 1.0));
    float s2 = sst(0.0, 1.0, clamp(field - 0.85, 0.0, 1.0));
    float s3 = sst(0.0, 1.0, clamp(field - 1.65, 0.0, 1.0));

    vec3 smokeCol = mix(colDeepCrimson, colVermilion, s2);
    smokeCol = mix(smokeCol, colRoseGlass, s3 * 0.72);

    float gemOutline = sst(0.12, 0.85, bevelEdge) * imgAlpha;
    vec3 innerBase = mix(colPearlCore, colVermilion * 0.92, gemOutline * 0.62);
    innerBase = mix(innerBase, colDeepCrimson, pow(bevelEdge, 2.2) * 0.55);

    vec3 innerComposite = mix(innerBase, smokeCol, clamp(s1 * 0.88, 0.0, 0.92));
    innerComposite = mix(innerComposite, vec3(1.0, 0.985, 0.98), centerSample.b * 0.55);

    float outerAlpha = clamp(s1 * outerMask * 1.45, 0.0, 0.7);
    vec3 outerCol = mix(colVermilion, colDeepCrimson, 0.35 + 0.35 * (1.0 - s2));

    vec3 finalRgb = mix(outerCol, innerComposite, imgAlpha);
    float finalAlpha = clamp(max(imgAlpha, outerAlpha), 0.0, 1.0);

    gl_FragColor = vec4(finalRgb * finalAlpha, finalAlpha);
  }
`;

export function Sculpture3DCanvas({
  provider,
  isNerf = false,
  size = 240,
}: {
  readonly provider: Provider;
  readonly isNerf?: boolean;
  readonly size?: number;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const shadowRef = useRef<HTMLSpanElement>(null);
  const [webglFailed, setWebglFailed] = useState(false);
  const [dragging, setDragging] = useState(false);

  const propsRef = useRef({ provider, isNerf });
  propsRef.current = { provider, isNerf };

  const changeRef = useRef<((geometry: THREE.BufferGeometry) => void) | null>(null);
  const renderOnceRef = useRef<(() => void) | null>(null);

  // Once the visible logo has loaded, fetch the other two so switching providers has no wait.
  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const prepare = async (id: Provider) => {
      const geometry = await loadProviderGeometry(id);
      window.requestIdleCallback?.(() => prepareOutline(geometry));
    };
    void prepare(propsRef.current.provider)
      .then(() => Promise.all((["claude", "codex", "antigravity"] as const).map(prepare)))
      .catch(() => {});
  }, []);

  // Single authoritative geometry loader (race-safe on rapid provider clicks)
  useEffect(() => {
    let cancelled = false;
    void loadProviderGeometry(provider)
      .then((geom) => {
        if (cancelled) return;
        changeRef.current?.(geom);
      })
      .catch(() => {
        if (!cancelled) setWebglFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [provider]);

  // Trigger an immediate paint when isNerf changes (needed in reduced-motion on-demand mode)
  useEffect(() => {
    renderOnceRef.current?.();
  }, [isNerf]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: true,
        powerPreference: "high-performance",
      });
    } catch {
      setWebglFailed(true);
      return;
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    renderer.setPixelRatio(dpr);
    renderer.setSize(size, size);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.02;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.domElement.style.display = "block";
    renderer.domElement.style.width = `${size}px`;
    renderer.domElement.style.height = `${size}px`;
    host.innerHTML = "";
    host.appendChild(renderer.domElement);

    const scene = new THREE.Scene();

    const pmrem = new THREE.PMREMGenerator(renderer);
    const roomEnv = new RoomEnvironment();
    const envRT = pmrem.fromScene(roomEnv, 0.05);
    roomEnv.dispose();
    scene.environment = envRT.texture;
    scene.environmentIntensity = 0.3;

    const camera = new THREE.PerspectiveCamera(28, 1, 0.1, 30);
    camera.position.set(0, 0.03, 6.2);

    // 100% pure achromatic neutral-white studio lighting — ZERO cool tint, ZERO red shadow
    const keyLight = new THREE.DirectionalLight(0xffffff, 2.35);
    keyLight.position.set(-3.4, 4.4, 4.2);
    scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0xe5e5e5, 0.56);
    fillLight.position.set(4.2, -1.8, 2.2);
    scene.add(fillLight);

    const neutralRim = new THREE.DirectionalLight(0xebebeb, 0.9);
    neutralRim.position.set(2.4, -2.2, -3.2);
    scene.add(neutralRim);

    const hemi = new THREE.HemisphereLight(0xffffff, 0xa3a3a3, 0.5);
    scene.add(hemi);

    const porcelainMat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(0xf5f5f5),
      roughness: 0.34,
      metalness: 0.0,
      clearcoat: 0.4,
      clearcoatRoughness: 0.22,
      sheen: 0.2,
      sheenRoughness: 0.65,
      sheenColor: new THREE.Color(0xffffff),
    });

    const maskMat = new THREE.ShaderMaterial({
      vertexShader: MASK_VERT,
      fragmentShader: MASK_FRAG,
    });

    const pivot = new THREE.Group();
    scene.add(pivot);

    const mesh = new THREE.Mesh<THREE.BufferGeometry, THREE.Material>(
      new THREE.BufferGeometry(),
      porcelainMat,
    );
    pivot.add(mesh);

    // Assign already-cached geometry immediately on mount if present
    const alreadyCached = geometryCache.get(propsRef.current.provider);
    if (alreadyCached) {
      mesh.geometry = alreadyCached;
    }

    const rtSize = Math.round(size * dpr);
    const maskRT = new THREE.WebGLRenderTarget(rtSize, rtSize, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      depthBuffer: true,
    });

    const postScene = new THREE.Scene();
    const postCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const gemSmokeMat = new THREE.ShaderMaterial({
      vertexShader: GEM_SMOKE_VERT,
      fragmentShader: GEM_SMOKE_FRAG,
      // Crossfade premultiplied layers, including the translucent smoke outside the mesh.
      blending: THREE.CustomBlending,
      blendSrc: THREE.ConstantAlphaFactor,
      blendDst: THREE.OneMinusConstantAlphaFactor,
      depthTest: false,
      depthWrite: false,
      transparent: true,
      uniforms: {
        u_maskTex: { value: maskRT.texture },
        u_texelSize: { value: new THREE.Vector2(1 / rtSize, 1 / rtSize) },
        u_time: { value: 1.8 },
        u_speed: { value: 0.82 },
      },
    });
    const postQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), gemSmokeMat);
    postScene.add(postQuad);

    const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    let reducedMotion = motionQuery.matches;
    let isVisible = true;

    let isPointerDown = false;
    let lastX = 0;
    let lastY = 0;
    let velX = 0; // rad/s
    let velY = 0; // rad/s
    let userOffsetX = 0;
    let userOffsetY = 0;
    let hoverTargetX = 0;
    let hoverTargetY = 0;
    let hoverX = 0;
    let hoverY = 0;
    const morph = createLogoMorph(mesh);
    let aura = Number(propsRef.current.isNerf);
    let auraTarget = aura;
    let auraStart = 0;
    renderer.autoClear = false;
    renderer.setClearColor(0x000000, 0);

    const renderFrame = (timeSec: number) => {
      const idleYaw = reducedMotion ? -0.24 : Math.sin(timeSec * 0.65) * 0.36 - 0.1;
      const idlePitch = reducedMotion ? 0.14 : 0.12 + Math.cos(timeSec * 0.5) * 0.1;
      const idleRoll = reducedMotion ? 0 : Math.sin(timeSec * 0.4) * 0.04;
      const bobY = reducedMotion ? 0 : Math.sin(timeSec * 1.1) * 0.05;

      pivot.position.y = bobY;
      pivot.rotation.set(
        idlePitch + userOffsetX + (reducedMotion ? 0 : hoverX),
        idleYaw + userOffsetY + (reducedMotion ? 0 : hoverY),
        idleRoll,
      );
      morph.update(timeSec, reducedMotion);

      const target = Number(propsRef.current.isNerf);
      if (target !== auraTarget) {
        // Reverse from the current mix, even if a second click interrupts the morph.
        auraTarget = target;
        auraStart = timeSec - (target ? aura : 1 - aura) * LOGO_MORPH_SECONDS;
      }
      if (reducedMotion) aura = target;
      else if (aura !== target) {
        const progress = THREE.MathUtils.clamp((timeSec - auraStart) / LOGO_MORPH_SECONDS, 0, 1);
        aura = target ? progress : 1 - progress;
      }
      const mix = THREE.MathUtils.smoothstep(aura, 0, 1);
      const shadow = shadowRef.current;
      if (shadow && shadow.style.opacity !== String(1 - mix)) shadow.style.opacity = String(1 - mix);
      gemSmokeMat.blendAlpha = mix;

      if (mix > 0) {
        mesh.material = maskMat;
        renderer.setRenderTarget(maskRT);
        renderer.clear();
        renderer.render(scene, camera);
        renderer.setRenderTarget(null);
      }

      renderer.clear();
      if (mix < 1) {
        mesh.material = porcelainMat;
        renderer.render(scene, camera);
      }
      if (mix > 0) {
        gemSmokeMat.uniforms.u_time!.value = reducedMotion ? 1.8 : timeSec;
        renderer.render(postScene, postCam);
      }
    };

    renderOnceRef.current = () => {
      renderFrame(performance.now() * 0.001);
    };

    changeRef.current = (geometry) => {
      userOffsetY = wrapAngleRad(userOffsetY);
      morph.change(geometry, isVisible && !reducedMotion);
      renderOnceRef.current?.();
    };

    const canvas = renderer.domElement;

    const endDrag = (pointerId?: number) => {
      if (!isPointerDown) return;
      isPointerDown = false;
      setDragging(false);
      if (pointerId !== undefined) {
        try {
          canvas.releasePointerCapture(pointerId);
        } catch {
          // ignore if capture was already lost
        }
      }
      if (reducedMotion) {
        velX = 0;
        velY = 0;
        renderFrame(performance.now() * 0.001);
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      isPointerDown = true;
      lastX = e.clientX;
      lastY = e.clientY;
      velX = 0;
      velY = 0;
      setDragging(true);
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        // ignore if unsupported
      }
    };

    const onCanvasPointerMove = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      if (isPointerDown) {
        const dx = e.clientX - lastX;
        const dy = e.clientY - lastY;
        lastX = e.clientX;
        lastY = e.clientY;
        const stepY = dx * 0.012;
        const stepX = dy * 0.012;
        userOffsetY += stepY;
        userOffsetX = Math.max(-1.05, Math.min(1.05, userOffsetX + stepX));
        // Framerate-independent angular velocity estimate (rad/s)
        velY = stepY * 52;
        velX = stepX * 52;
        if (reducedMotion) {
          renderFrame(performance.now() * 0.001);
        }
      } else if (e.pointerType === "mouse" && !reducedMotion) {
        const nx = ((e.clientX - rect.left) / rect.width - 0.5) * 2;
        const ny = ((e.clientY - rect.top) / rect.height - 0.5) * 2;
        hoverTargetY = nx * 0.24;
        hoverTargetX = ny * 0.18;
      }
    };

    const onPointerUp = (e: PointerEvent) => endDrag(e.pointerId);
    const onPointerCancel = (e: PointerEvent) => endDrag(e.pointerId);
    const onLostCapture = () => endDrag();
    const onPointerLeave = () => {
      hoverTargetX = 0;
      hoverTargetY = 0;
    };

    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointermove", onCanvasPointerMove);
    canvas.addEventListener("pointerup", onPointerUp);
    canvas.addEventListener("pointercancel", onPointerCancel);
    canvas.addEventListener("lostpointercapture", onLostCapture);
    canvas.addEventListener("pointerleave", onPointerLeave);

    let rafId: number | null = null;
    let prevTime = performance.now();

    const stopLoop = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const tick = (now: number) => {
      if (reducedMotion || !isVisible) {
        rafId = null;
        return;
      }
      rafId = requestAnimationFrame(tick);
      const dt = Math.min(0.05, (now - prevTime) / 1000);
      prevTime = now;

      if (!isPointerDown) {
        // Framerate-independent exponential damping
        const velDecay = Math.exp(-4.8 * dt);
        velX *= velDecay;
        velY *= velDecay;
        userOffsetY += velY * dt;
        userOffsetX += velX * dt;

        // Once flick slows down, smoothly return yaw & pitch toward front-facing so logo never stalls edge-on
        userOffsetX *= Math.exp(-3.2 * dt);
        if (Math.abs(velY) < 0.35) {
          userOffsetY = wrapAngleRad(userOffsetY) * Math.exp(-2.2 * dt);
        }
      }

      const hoverAlpha = 1 - Math.exp(-7 * dt);
      hoverX += (hoverTargetX - hoverX) * hoverAlpha;
      hoverY += (hoverTargetY - hoverY) * hoverAlpha;

      renderFrame(now * 0.001);
    };

    const startLoop = () => {
      if (reducedMotion || !isVisible || rafId !== null) return;
      prevTime = performance.now();
      rafId = requestAnimationFrame(tick);
    };

    const onMotionChange = (evt: MediaQueryListEvent) => {
      reducedMotion = evt.matches;
      if (reducedMotion) {
        stopLoop();
        velX = 0;
        velY = 0;
        userOffsetX = 0;
        userOffsetY = 0;
        hoverX = 0;
        hoverY = 0;
        renderFrame(performance.now() * 0.001);
      } else {
        startLoop();
      }
    };
    motionQuery.addEventListener("change", onMotionChange);

    const observer = new IntersectionObserver(
      (entries) => {
        isVisible = entries[0]?.isIntersecting ?? true;
        if (isVisible) {
          if (reducedMotion) {
            renderFrame(performance.now() * 0.001);
          } else {
            startLoop();
          }
        } else {
          stopLoop();
        }
      },
      { threshold: 0.05 },
    );
    observer.observe(host);

    // Initial paint + start loop if motion allowed
    renderFrame(performance.now() * 0.001);
    startLoop();

    return () => {
      stopLoop();
      observer.disconnect();
      motionQuery.removeEventListener("change", onMotionChange);
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onCanvasPointerMove);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointercancel", onPointerCancel);
      canvas.removeEventListener("lostpointercapture", onLostCapture);
      canvas.removeEventListener("pointerleave", onPointerLeave);
      changeRef.current = null;
      renderOnceRef.current = null;
      morph.dispose();
      porcelainMat.dispose();
      maskMat.dispose();
      gemSmokeMat.dispose();
      postQuad.geometry.dispose();
      maskRT.dispose();
      envRT.dispose();
      pmrem.dispose();
      renderer.dispose();
    };
  }, [size]);

  if (webglFailed) {
    return (
      <img
        src={PROVIDER_META[provider].model3d}
        alt={`${PROVIDER_META[provider].name} 3D mark`}
        width={size}
        height={size}
        className="block object-contain select-none"
        style={{
          width: size,
          height: size,
          filter: "drop-shadow(0 8px 18px rgba(0, 0, 0, 0.08))",
        }}
      />
    );
  }

  return (
    <div className="relative inline-flex flex-col items-center select-none">
      <div
        ref={hostRef}
        role="img"
        aria-label={`Interactive 3D ${PROVIDER_META[provider].name} mark — drag to rotate`}
        className="touch-none"
        style={{
          width: size,
          height: size,
          cursor: dragging ? "grabbing" : "grab",
        }}
      />
      <span
        ref={shadowRef}
        aria-hidden="true"
        className="pointer-events-none absolute bottom-[21px] rounded-full"
        style={{
          width: Math.round(size * 0.3),
          height: 7,
          background: "radial-gradient(ellipse at center, rgba(0,0,0,0.085) 0%, transparent 72%)",
          filter: "blur(3px)",
        }}
      />
    </div>
  );
}
