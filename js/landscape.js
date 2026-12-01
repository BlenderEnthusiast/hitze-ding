import {Vector3} from '../vendor/three/three.module.js';

const bakedMaterial = material => /(?:^|_)pbr_baked(?:\.|$)/i.test(material?.name || '');

function triangleKey(geometry, offset, matrix, vertex) {
  const positions = geometry.getAttribute('position');
  const indices = geometry.getIndex();
  const corners = [];
  for (let i = 0; i < 3; i++) {
    vertex.fromBufferAttribute(positions, indices ? indices.getX(offset + i) : offset + i).applyMatrix4(matrix);
    corners.push([vertex.x, vertex.y, vertex.z].map(value => Math.round(value * 100000)).join(','));
  }
  // Match cyclic rotations while retaining the face's winding.
  const first = corners.indexOf([...corners].sort()[0]);
  return [corners[first], corners[(first + 1) % 3], corners[(first + 2) % 3]].join('/');
}

function removeCoveredGround(meshes) {
  const surfaces = new Map(), vertex = new Vector3();
  for (const mesh of meshes.filter(mesh => bakedMaterial(mesh.material))) {
    const count = mesh.geometry.index?.count ?? mesh.geometry.attributes.position.count;
    for (let i = 0; i < count; i += 3) {
      surfaces.set(triangleKey(mesh.geometry, i, mesh.matrixWorld, vertex), mesh.material);
    }
  }
  if (!surfaces.size) return;
  for (const mesh of meshes.filter(mesh => !bakedMaterial(mesh.material))) {
    const geometry = mesh.geometry, indices = geometry.getIndex();
    const count = indices?.count ?? geometry.attributes.position.count;
    const remaining = [];
    for (let i = 0; i < count; i += 3) {
      const covering = surfaces.get(triangleKey(geometry, i, mesh.matrixWorld, vertex));
      if (covering) {
        // The older bake saw two surfaces at the same place. Its self-shadow
        // is unusable, so the surviving material uses the scene lights.
        covering.userData.stratumSceneLight = true;
      } else {
        for (let j = 0; j < 3; j++) remaining.push(indices ? indices.getX(i + j) : i + j);
      }
    }
    if (remaining.length === count) continue;
    if (!remaining.length) mesh.visible = false;
    else {
      mesh.geometry = geometry.clone().setIndex(remaining);
      geometry.dispose();
    }
  }
}

function hasCutoutAlpha(texture, alphaMap) {
  const image = texture?.image;
  if (!image?.width || !image?.height) return false;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const context = canvas.getContext('2d', {willReadFrequently: true});
  context.imageSmoothingEnabled = false;
  context.drawImage(image, 0, 0, 64, 64);
  const pixels = context.getImageData(0, 0, 64, 64).data;
  let clear = 0, solid = 0;
  for (let i = alphaMap ? 1 : 3; i < pixels.length; i += 4) {
    if (pixels[i] < 16) clear++;
    if (pixels[i] > 239) solid++;
  }
  return clear > 32 && solid > 32 && clear + solid > 4096 * 0.8;
}

export function prepareLandscape(root, protectedGround = false) {
  root.updateMatrixWorld(true);
  const meshes = [], materials = new Set();
  root.traverse(obj => {
    if (obj.isMesh && !obj.isInstancedMesh && !Array.isArray(obj.material)) meshes.push(obj);
    for (const material of [].concat(obj.material || [])) materials.add(material);
  });
  if (protectedGround) removeCoveredGround(meshes);
  for (const material of materials) {
    if (protectedGround && material.isMeshStandardMaterial) {
      material.roughness = 1;
      material.metalness = 0;
      material.roughnessMap = material.metalnessMap = null;
      material.envMapIntensity = 0;
      if (material.isMeshPhysicalMaterial) {
        material.clearcoat = 0;
        material.specularIntensity = 0.05;
      }
      material.userData.stratumMatteGround = true;
      material.needsUpdate = true;
    }
    if (!material.transparent && material.alphaTest > 0) {
      material.alphaToCoverage = true;
      material.needsUpdate = true;
    }
    if (!material.transparent || material.opacity < 0.99 || material.transmission > 0 ||
        !(material.map || material.alphaMap)) continue;
    const names = [material.name, material.map?.name, material.alphaMap?.name].join(' ');
    let cutout = material.userData.stratumAlphaCutout ||
      /leaf|leav|foliage|needle|frond|laub|blatt|grass|gras|bush/i.test(names);
    if (!cutout) {
      try { cutout = hasCutoutAlpha(material.alphaMap || material.map, Boolean(material.alphaMap)); }
      catch { /* Cross-origin images retain their authored transparency. */ }
    }
    if (!cutout) continue;
    material.transparent = false;
    material.depthTest = material.depthWrite = true;
    material.alphaTest = Math.max(material.alphaTest, 0.35);
    material.alphaToCoverage = true;
    material.needsUpdate = true;
  }
}
