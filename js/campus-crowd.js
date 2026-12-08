import * as THREE from '../vendor/three/three.module.js';
import {decodeStaticGzip} from './daylight.js';
import {CampusClock, DAY_START, DAY_END, readCampusDay, sampleActor} from './crowd-day.js';

const TIERS = {low: 0, medium: 1, high: 2};
const FPS = [15, 20, 24];
const jackets = [
  [.055,.38,.38], [.16,.24,.44], [.36,.12,.08], [.18,.27,.12],
  [.43,.26,.12], [.20,.15,.28], [.13,.17,.19], [.40,.40,.34],
];

function buildMesh(day, capacity, texture) {
  const weighted = Boolean(day.weight);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(Float32Array.from(day.position, v => v * .001), 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(day.normal, 3, true));
  if (weighted) {
    // Two vec4 attributes preserve all seven influences in the selected mesh.
    for (let group = 0; group < 2; group++) {
      const joints = new Uint8Array(day.position.length / 3 * 4);
      const weights = new Uint16Array(joints.length);
      for (let vertex = 0; vertex < joints.length / 4; vertex++) {
        const first = vertex * 8 + group * 4;
        joints.set(day.joint.subarray(first, first + 4), vertex * 4);
        weights.set(day.weight.subarray(first, first + 4), vertex * 4);
      }
      geometry.setAttribute('jointIndex' + group, new THREE.BufferAttribute(joints, 4));
      geometry.setAttribute('jointWeight' + group, new THREE.BufferAttribute(weights, 4, true));
    }
    geometry.setAttribute('uv', new THREE.BufferAttribute(day.uv, 2, true));
  } else {
    geometry.setAttribute('jointIndex', new THREE.BufferAttribute(day.joint, 1));
    geometry.setAttribute('isJacket', new THREE.BufferAttribute(Uint8Array.from(day.material, v => Number(v === 0)), 1));
    const colors = new Float32Array(day.material.length * 3);
    day.material.forEach((v, i) => colors.set(day.palette[v], i * 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  }
  geometry.setIndex(new THREE.BufferAttribute(day.index, 1));

  // Three RGBA pixels encode one bone's affine transform. All people share
  // the same sampled clips, with independent frame indices and interpolation.
  const table = new THREE.DataTexture(Float32Array.from(day.poses, v => v / 8192),
    day.bones * 3, day.clips[0] + day.clips[1], THREE.RGBAFormat, THREE.FloatType);
  table.needsUpdate = true;
  const frames = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('clipFrames', frames);
  if (!weighted) geometry.setAttribute('jacketColor', new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(THREE.DynamicDrawUsage));
  const material = new THREE.MeshLambertMaterial({vertexColors: !weighted, map: texture ?? null});
  material.customProgramCacheKey = () => weighted ? 'campus-weighted-person' : 'campus-rigid-person';
  material.onBeforeCompile = shader => {
    shader.uniforms.crowdPoses = {value: table};
    shader.vertexShader = shader.vertexShader.replace('#include <common>', `
      #include <common>
      uniform highp sampler2D crowdPoses;
      ${weighted ? `attribute vec4 jointIndex0, jointIndex1;
      attribute vec4 jointWeight0, jointWeight1;` : `attribute float jointIndex;
      attribute float isJacket;
      attribute vec3 jacketColor;`}
      attribute vec3 clipFrames;
      vec4 boneRow(int column) {
        return mix(texelFetch(crowdPoses, ivec2(column, int(clipFrames.x)), 0),
                   texelFetch(crowdPoses, ivec2(column, int(clipFrames.y)), 0), clipFrames.z);
      }
      ${weighted ? `mat3x4 boneTransform(float index) {
        int first = int(index) * 3;
        return mat3x4(boneRow(first), boneRow(first + 1), boneRow(first + 2));
      }
      mat3x4 skinTransform() {
        mat3x4 skin = mat3x4(0.0);
        for (int i = 0; i < 4; i++) {
          if (jointWeight0[i] > 0.0) skin += boneTransform(jointIndex0[i]) * jointWeight0[i];
          if (jointWeight1[i] > 0.0) skin += boneTransform(jointIndex1[i]) * jointWeight1[i];
        }
        return skin;
      }` : ''}`)
      .replace('#include <color_vertex>', weighted ? '#include <color_vertex>' : '#include <color_vertex>\n vColor.xyz = mix(vColor.xyz, jacketColor, isJacket);')
      .replace('#include <beginnormal_vertex>', `
        ${weighted ? `mat3x4 skin = skinTransform();
        vec4 rowX = skin[0], rowY = skin[1], rowZ = skin[2];` : `int joint = int(jointIndex) * 3;
        vec4 rowX = boneRow(joint), rowY = boneRow(joint + 1), rowZ = boneRow(joint + 2);`}
        vec3 objectNormal = vec3(dot(rowX.xyz, normal), dot(rowY.xyz, normal), dot(rowZ.xyz, normal));`)
      .replace('#include <begin_vertex>', `
        vec4 rest = vec4(position, 1.0);
        vec3 transformed = vec3(dot(rowX, rest), dot(rowY, rest), dot(rowZ, rest));`);
  };
  const mesh = new THREE.InstancedMesh(geometry, material, capacity);
  mesh.name = 'Surface Flow pedestrians';
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  mesh.count = 0;
  mesh.visible = false;
  // Positions and poses change independently. The sampler culls each person.
  mesh.frustumCulled = false;
  return mesh;
}

export class CampusCrowd {
  constructor(timeZone, tier, lights, playhead) {
    this.clock = new CampusClock(timeZone);
    this.tier = TIERS[tier] ?? 0;
    this.playhead = playhead;
    this.scene = new THREE.Scene();
    for (const light of lights) this.scene.add(light.clone());
    this.frustum = new THREE.Frustum();
    this.projection = new THREE.Matrix4();
    this.bounds = new THREE.Sphere(new THREE.Vector3(), 1.3);
    this.transform = new THREE.Matrix4();
    this.enabled = true;
    this.lastSample = NaN;
    this.nextUpdate = 0;
    this.retryAt = 0;
    this.reduced = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
  }

  async load() {
    this.loading = true;
    let texture;
    try {
      const url = new URL('../models/crowd/campus-schule-v2.bin.gz', import.meta.url);
      const response = await fetch(url);
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const day = readCampusDay(await decodeStaticGzip(await response.arrayBuffer()));
      if (day.texture) {
        texture = await new THREE.TextureLoader().loadAsync(new URL(day.texture, url).href);
        texture.colorSpace = THREE.SRGBColorSpace;
      }
      this.actors = day.actors.filter(actor => actor.tier <= this.tier);
      this.poses = this.actors.map(() => ({}));
      this.seated = new Uint8Array(1 + Math.max(...this.actors.map(actor => actor.group)));
      this.mesh = buildMesh(day, this.actors.length, texture);
      this.scene.add(this.mesh);
      this.day = day;
    } catch (error) {
      texture?.dispose();
      this.retryAt = performance.now() + 60000;
      console.warn('Campus pedestrians unavailable:', error);
    } finally {
      this.loading = false;
    }
  }

  hide() {
    if (!this.mesh?.visible) return false;
    this.mesh.visible = false;
    this.lastSample = NaN;
    return true;
  }

  update(now, show, camera, cameraChanged) {
    if (!show || !this.enabled || document.hidden) return this.hide();
    let second = this.clock.seconds(this.playhead());
    if (second < DAY_START || second >= DAY_END) return this.hide();
    if (!this.mesh) {
      if (!this.loading && now >= this.retryAt) this.load();
      return false;
    }
    if (this.reduced?.matches) second = Math.floor(second / 60) * 60;
    if (!cameraChanged && (second === this.lastSample || now < this.nextUpdate)) return false;
    this.nextUpdate = now + 1000 / FPS[this.tier];
    this.lastSample = second;
    this.frustum.setFromProjectionMatrix(this.projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    const {mesh, actors, poses, seated} = this;
    const {clipFrames, jacketColor} = mesh.geometry.attributes;
    seated.fill(0);
    for (let i = 0; i < actors.length; i++) {
      const pose = poses[i], actor = actors[i];
      pose.active = sampleActor(this.day, actor, second, pose);
      if (pose.active && pose.talking) seated[actor.group]++;
    }
    let count = 0;
    for (let i = 0; i < actors.length; i++) {
      const pose = poses[i], actor = actors[i];
      if (!pose.active) continue;
      this.bounds.center.set(pose.x, pose.y + .85, pose.z);
      if (!this.frustum.intersectsSphere(this.bounds)) continue;
      const scale = actor.scale;
      const cos = Math.cos(pose.yaw) * scale, sin = Math.sin(pose.yaw) * scale;
      this.transform.set(cos,0,sin,pose.x, 0,scale,0,pose.y - this.day.sole * scale,
                         -sin,0,cos,pose.z, 0,0,0,1);
      mesh.setMatrixAt(count, this.transform);
      // A person who arrives first waits until someone else joins their circle.
      if (pose.talking && seated[actor.group] < 2) {
        const idle = this.day.idleFrame ?? 0;
        clipFrames.setXYZ(count, idle, idle, 0);
      }
      else clipFrames.setXYZ(count, pose.frameA, pose.frameB, pose.mix);
      if (jacketColor) {
        const color = jackets[actor.jacket];
        jacketColor.setXYZ(count, color[0], color[1], color[2]);
      }
      count++;
    }
    const wasVisible = mesh.visible;
    mesh.visible = count > 0;
    mesh.count = count;
    if (count) {
      mesh.instanceMatrix.needsUpdate = true;
      clipFrames.needsUpdate = true;
      if (jacketColor) jacketColor.needsUpdate = true;
    }
    return wasVisible || mesh.visible;
  }

  draw(renderer, camera) {
    if (!this.mesh?.visible) return;
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    try { renderer.render(this.scene, camera); }
    finally { renderer.autoClear = autoClear; }
  }
}
