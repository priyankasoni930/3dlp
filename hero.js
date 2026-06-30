import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';

const container = document.querySelector('#world');
const loaderEl = document.querySelector('#loader');
const introEl = document.querySelector('.intro');
const exploreButton = document.querySelector('#explore');
const joystick = document.querySelector('#joystick');
const stick = joystick.querySelector('.stick');
const isTouch = matchMedia('(pointer: coarse)').matches;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x91ded7);
scene.fog = new THREE.Fog(0x9de1d8, 90, 300);

const camera = new THREE.PerspectiveCamera(38, innerWidth / innerHeight, .1, 600);
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.75));
renderer.setSize(innerWidth, innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.08;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
container.appendChild(renderer.domElement);

scene.add(new THREE.HemisphereLight(0xc9fff2, 0x55706b, 2.1));
const sun = new THREE.DirectionalLight(0xfff3d3, 3.4);
sun.position.set(-60, 90, 45);
sun.castShadow = true;
sun.shadow.mapSize.set(1024, 1024);
sun.shadow.camera.left = sun.shadow.camera.bottom = -45;
sun.shadow.camera.right = sun.shadow.camera.top = 45;
scene.add(sun);

const draco = new DRACOLoader();
draco.setDecoderPath('./vendors/draco/');
const gltfLoader = new GLTFLoader();
gltfLoader.setDRACOLoader(draco);
const load = url => gltfLoader.loadAsync(url);

const terrainMeshes = [];
const player = new THREE.Group();
scene.add(player);
let avatar, mixer, action, worldBounds;
let idleAction, walkAction, assetPalette, terrainSplat, splatPattern;
let ready = false;
let started = false;
const keys = new Set();
const touchMove = new THREE.Vector2();
const raycaster = new THREE.Raycaster();
const down = new THREE.Vector3(0, -1, 0);
const clock = new THREE.Clock();
const cameraTarget = new THREE.Vector3();
const cameraGoal = new THREE.Vector3();

function prepModel(root, terrain = false, palette = false) {
  root.traverse(obj => {
    if (!obj.isMesh) return;
    obj.castShadow = !terrain;
    obj.receiveShadow = true;
    if (terrain) terrainMeshes.push(obj);
    if (palette) obj.material = new THREE.MeshStandardMaterial({map:assetPalette,roughness:.82,metalness:0});
    else if (obj.material) { obj.material.roughness = Math.max(obj.material.roughness ?? .8, .65); obj.material.needsUpdate = true; }
  });
}

function makeTerrainMaterial() {
  return new THREE.ShaderMaterial({
    uniforms: { splat:{value:terrainSplat}, pattern:{value:splatPattern}, sun:{value:new THREE.Vector3(-.4,.8,.3).normalize()} },
    vertexShader: `varying vec2 vUv; varying vec3 vNormal; varying vec3 vWorld;
      void main(){vUv=uv;vNormal=normalize(normalMatrix*normal);vWorld=(modelMatrix*vec4(position,1.)).xyz;gl_Position=projectionMatrix*viewMatrix*vec4(vWorld,1.);}`,
    fragmentShader: `uniform sampler2D splat;uniform sampler2D pattern;uniform vec3 sun;varying vec2 vUv;varying vec3 vNormal;varying vec3 vWorld;
      void main(){
        vec4 s=texture2D(splat,vUv);float total=max(.001,s.r+s.g+s.b);
        vec3 sand=vec3(.91,.78,.48);vec3 grass=vec3(.28,.69,.37);vec3 road=vec3(.48,.76,.70);vec3 rock=vec3(.57,.53,.45);
        vec3 color=mix(sand,rock,smoothstep(.05,.75,s.r));color=mix(color,grass,smoothstep(.08,.72,s.g));color=mix(color,road,smoothstep(.08,.7,s.b));
        vec3 detail=texture2D(pattern,vWorld.xz*.035).rgb;color*=mix(.91,1.08,dot(detail,vec3(.333)));
        float light=.72+max(0.,dot(normalize(vNormal),sun))*.38;gl_FragColor=vec4(color*light,1.);
      }`
  });
}

async function hydrateOriginalProps(world) {
  const map = await fetch('./hero-assets.json').then(r => r.json());
  const slots = [];
  world.traverse(node => { if (node.userData?.asset && map[node.userData.asset]) slots.push(node); });
  const unique = [...new Set(slots.map(node => node.userData.asset))];
  const models = new Map();
  await Promise.all(unique.map(async name => {
    try { const gltf=await load(map[name]); prepModel(gltf.scene,false,true); models.set(name,gltf.scene); }
    catch(error){ console.warn(`Skipped world asset: ${name}`,error); }
  }));
  slots.forEach(slot => { const source=models.get(slot.userData.asset); if(source) slot.add(source.clone(true)); });
}

function addOcean(center, size) {
  const geometry = new THREE.CircleGeometry(size, 96);
  const material = new THREE.MeshPhysicalMaterial({color:0x58cbd0,roughness:.22,metalness:.05,transparent:true,opacity:.82,clearcoat:.45});
  const ocean = new THREE.Mesh(geometry, material);
  ocean.rotation.x = -Math.PI / 2;
  ocean.position.set(center.x, -9.5, center.z);
  scene.add(ocean);
}

function addFallbackAvatar() {
  const body = new THREE.Mesh(new THREE.CapsuleGeometry(.45, 1.1, 8, 16), new THREE.MeshStandardMaterial({color:0xff6f7d,roughness:.8}));
  body.position.y = 1.1;
  body.castShadow = true;
  player.add(body);
  avatar = body;
}

function findSpawn(bounds) {
  const center = bounds.getCenter(new THREE.Vector3());
  const size = bounds.getSize(new THREE.Vector3());
  for (let ring = 0; ring < 7; ring++) {
    const radius = ring * Math.min(size.x, size.z) * .06;
    for (let step = 0; step < Math.max(1, ring * 8); step++) {
      const angle = step / Math.max(1, ring * 8) * Math.PI * 2;
      const x = center.x + Math.cos(angle) * radius;
      const z = center.z + Math.sin(angle) * radius;
      const y = groundAt(x, z);
      if (y !== null) return new THREE.Vector3(x, y, z);
    }
  }
  return new THREE.Vector3(center.x, bounds.max.y, center.z);
}

async function init() {
  try {
    const textureLoader = new THREE.TextureLoader();
    [assetPalette,terrainSplat,splatPattern] = await Promise.all([
      textureLoader.loadAsync('./assets/Assets_Gradients.8ac7b3f2cb3d2aa0.png'),
      textureLoader.loadAsync('./assets/Scene_IslandIntro_TerrainSplatting.7b00be95cb3d2aa0.png'),
      textureLoader.loadAsync('./assets/SplattingPatterns.67639f93cb3d2aa0.png')
    ]);
    assetPalette.colorSpace=THREE.SRGBColorSpace;assetPalette.flipY=false;terrainSplat.flipY=false;splatPattern.wrapS=splatPattern.wrapT=THREE.RepeatWrapping;
    const world = await load('./assets/Scene_IslandIntro.7b889c95cb3d2aa0.glb');
    prepModel(world.scene, true);
    world.scene.traverse(obj=>{if(obj.isMesh)obj.material=makeTerrainMaterial();});
    scene.add(world.scene);
    worldBounds = new THREE.Box3().setFromObject(world.scene);
    const center = worldBounds.getCenter(new THREE.Vector3());
    addOcean(center, Math.max(worldBounds.getSize(new THREE.Vector3()).x, worldBounds.getSize(new THREE.Vector3()).z) * 1.25);

    const spawn = findSpawn(worldBounds);
    player.position.copy(spawn);
    await hydrateOriginalProps(world.scene);

    try {
      const character = await load('./assets/perso28.df910e9acb3d2aa0.glb');
      avatar = character.scene;
      avatar.traverse(obj => {
        if (!obj.isMesh) return;
        const name=obj.name;
        const keep=name.includes('BODY_01')||name.includes('Bottom-LowSneakers')||name.includes('Head-Cap')||name.includes('Oeil')||name.includes('Bouche');
        obj.visible=keep;
        const color=name.includes('BODY')?0xf36f78:name.includes('Bottom')?0x3b3777:name.includes('Head')?0xffd55e:0x202046;
        obj.material=new THREE.MeshStandardMaterial({color,roughness:.78,metalness:0,skinning:!!obj.isSkinnedMesh});
        obj.castShadow=true;obj.receiveShadow=true;
      });
      player.add(avatar);
      if (character.animations.length) {
        mixer = new THREE.AnimationMixer(avatar);
        idleAction=mixer.clipAction(THREE.AnimationUtils.subclip(character.animations[0],'Idle',63,104,30));
        walkAction=mixer.clipAction(THREE.AnimationUtils.subclip(character.animations[0],'Walk',3,27,30));
        idleAction.play(); action=idleAction;
      }
    } catch (error) {
      console.warn('Avatar could not load; using fallback.', error);
      addFallbackAvatar();
    }

    camera.position.copy(player.position).add(new THREE.Vector3(17, 11, 22));
    camera.lookAt(player.position.clone().add(new THREE.Vector3(0, 2, 0)));
    ready = true;
    loaderEl.classList.add('done');
  } catch (error) {
    console.error(error);
    loaderEl.querySelector('p').textContent = 'THE WORLD COULD NOT LOAD';
  }
}

function groundAt(x, z) {
  raycaster.set(new THREE.Vector3(x, 80, z), down);
  const hits = raycaster.intersectObjects(terrainMeshes, false);
  return hits.length ? hits[0].point.y : null;
}

function movementInput() {
  const x = (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0) - (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0) + touchMove.x;
  const z = (keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0) - (keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0) + touchMove.y;
  return new THREE.Vector2(x, z).clampLength(0, 1);
}

function updatePlayer(dt) {
  const input = movementInput();
  const moving = input.lengthSq() > .01 && started;
  if (mixer) {
    const wanted=moving?walkAction:idleAction;
    if(wanted&&action!==wanted){wanted.reset().play();wanted.crossFadeFrom(action,.2,true);action=wanted;}
  }
  if (!moving) return;

  const forward = new THREE.Vector3();
  camera.getWorldDirection(forward);
  forward.y = 0;
  forward.normalize();
  const right = new THREE.Vector3().crossVectors(forward, camera.up).normalize();
  const direction = forward.multiplyScalar(-input.y).add(right.multiplyScalar(input.x)).normalize();
  const next = player.position.clone().addScaledVector(direction, 7.5 * dt);
  const y = groundAt(next.x, next.z);
  if (y !== null && y > worldBounds.min.y - 2 && y < player.position.y + 2.5) {
    player.position.set(next.x, THREE.MathUtils.lerp(player.position.y, y, Math.min(1, dt * 12)), next.z);
    player.rotation.y = THREE.MathUtils.lerp(player.rotation.y, Math.atan2(direction.x, direction.z), Math.min(1, dt * 10));
  }
}

function updateCamera(dt) {
  const wide = innerWidth > 760 && !started;
  const offset = wide ? new THREE.Vector3(24, 14, 28) : new THREE.Vector3(13, 8, 15);
  cameraGoal.copy(player.position).add(offset);
  camera.position.lerp(cameraGoal, 1 - Math.exp(-dt * 3.5));
  cameraTarget.copy(player.position).add(new THREE.Vector3(0, 1.7, 0));
  camera.lookAt(cameraTarget);
}

function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), .05);
  if (ready) {
    updatePlayer(dt);
    updateCamera(dt);
    mixer?.update(dt);
  }
  renderer.render(scene, camera);
}

function startExploring() {
  started = true;
  introEl.classList.add('playing');
  if (isTouch) joystick.classList.add('visible');
  renderer.domElement.focus();
}

addEventListener('keydown', e => {
  if (/^(Key[WASD]|Arrow)/.test(e.code)) { e.preventDefault(); keys.add(e.code); startExploring(); }
});
addEventListener('keyup', e => keys.delete(e.code));
addEventListener('blur', () => keys.clear());
exploreButton.addEventListener('click', startExploring);

let touchId = null;
joystick.addEventListener('pointerdown', e => { touchId = e.pointerId; joystick.setPointerCapture(touchId); });
joystick.addEventListener('pointermove', e => {
  if (e.pointerId !== touchId) return;
  const rect = joystick.getBoundingClientRect();
  touchMove.set((e.clientX - rect.left - rect.width / 2) / 28, (e.clientY - rect.top - rect.height / 2) / 28).clampLength(0, 1);
  stick.style.transform = `translate(${touchMove.x * 22}px, ${touchMove.y * 22}px)`;
});
function releaseStick(e) { if (e.pointerId !== touchId) return; touchId = null; touchMove.set(0, 0); stick.style.transform = ''; }
joystick.addEventListener('pointerup', releaseStick);
joystick.addEventListener('pointercancel', releaseStick);

// Original-game style input: press and drag anywhere on the world to move.
let worldPointer = null;
const worldStart = new THREE.Vector2();
renderer.domElement.addEventListener('pointerdown', e => {
  if (worldPointer !== null) return;
  worldPointer=e.pointerId;worldStart.set(e.clientX,e.clientY);
  renderer.domElement.setPointerCapture(e.pointerId);startExploring();
});
renderer.domElement.addEventListener('pointermove', e => {
  if(e.pointerId!==worldPointer)return;
  touchMove.set((e.clientX-worldStart.x)/65,(e.clientY-worldStart.y)/65).clampLength(0,1);
});
function releaseWorld(e){if(e.pointerId!==worldPointer)return;worldPointer=null;touchMove.set(0,0);}
renderer.domElement.addEventListener('pointerup',releaseWorld);
renderer.domElement.addEventListener('pointercancel',releaseWorld);

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.75));
  renderer.setSize(innerWidth, innerHeight);
});

init();
animate();
