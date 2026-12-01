// Build a small, static campus landscape from the existing Cycles bake.
import {createHash} from 'node:crypto';
import {mkdtemp, open, readdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {gzipSync} from 'node:zlib';
import {Document, Logger, NodeIO} from '@gltf-transform/core';
import {ALL_EXTENSIONS, EXTTextureWebP} from '@gltf-transform/extensions';
import {
  compactPrimitive, dedup, join, listTextureInfoByMaterial, mergeDocuments,
  meshopt, prune, unpartition,
} from '@gltf-transform/functions';
import {MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier} from 'meshoptimizer';
import sharp from 'sharp';

const ATLAS_UV = '_STRATUM_DAYLIGHT';
const DENSE_TRIANGLES = 1800;
const logger = new Logger(Logger.Verbosity.ERROR);
const io = new NodeIO().setLogger(logger).registerExtensions(ALL_EXTENSIONS)
  .registerDependencies({'meshopt.encoder': MeshoptEncoder, 'meshopt.decoder': MeshoptDecoder});
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
sharp.cache(false);
sharp.concurrency(2);

function assetPath(base, relative) {
  const file = path.resolve(base, relative);
  if (!file.startsWith(base + path.sep)) throw new Error('Asset outside the bake folder: ' + relative);
  return file;
}

async function readGeometry(base, spec) {
  if (spec.files.length === 1) {
    const bytes = await readFile(assetPath(base, spec.files[0]));
    if (bytes.length !== spec.bytes) throw new Error('Wrong byte count: ' + spec.files[0]);
    return bytes;
  }
  // A single scenery page can have hundreds of MB of textures. Read its parts
  // into the final allocation rather than retaining a second copy of every part.
  const bytes = Buffer.allocUnsafe(spec.bytes);
  let offset = 0;
  for (const name of spec.files) {
    const input = await open(assetPath(base, name));
    try {
      const end = offset + (await input.stat()).size;
      if (end > bytes.length) throw new Error('Wrong part size: ' + name);
      while (offset < end) {
        const {bytesRead} = await input.read(bytes, offset, end - offset);
        if (!bytesRead) throw new Error('Incomplete part: ' + name);
        offset += bytesRead;
      }
    } finally { await input.close(); }
  }
  if (offset !== bytes.length) throw new Error('Incomplete geometry: ' + spec.files[0]);
  return bytes;
}

class LightAtlas {
  constructor(count, tier) {
    this.cols = Math.ceil(Math.sqrt(count));
    // At 128 px, small leaf UV islands get averaged with the empty, black
    // padding around them. Preserve the baker's 512 px tiles when they fit.
    const maxSide = tier === 'low' ? 2048 : 4096;
    this.cell = Math.min(tier === 'protected' ? 1024 : 512, Math.floor(maxSide / this.cols));
    if (this.cell < 8) throw new Error('Too many pages for the overview lightmap.');
    this.width = this.cols * this.cell;
    this.height = Math.ceil(count / this.cols) * this.cell;
    this.rgb = Buffer.alloc(this.width * this.height * 3);
  }

  async add(file, index) {
    const x = index % this.cols * this.cell;
    const y = Math.floor(index / this.cols) * this.cell;
    const inside = this.cell - 4;
    const tile = await sharp(file).resize(inside, inside, {fit: 'fill'})
      .extend({top: 2, left: 2, bottom: 2, right: 2, extendWith: 'copy'})
      .removeAlpha().toColourspace('srgb').raw().toBuffer();
    const stride = 3 * this.cell;
    for (let row = 0; row < this.cell; row++) {
      tile.copy(this.rgb, 3 * ((y + row) * this.width + x), row * stride, (row + 1) * stride);
    }
    return [x + 2.5, y + 2.5, inside - 1];
  }

  remap(doc, prim, sourceUV, rect, samples) {
    // The baker uses a custom VEC3 if all eight Blender UV layers were taken.
    const source = prim.getAttribute(sourceUV);
    if (!source) throw new Error('Missing baked lighting coordinates ' + sourceUV);
    const uv = new Uint16Array(source.getCount() * 2);
    const v = [];
    for (let i = 0; i < source.getCount(); i++) {
      source.getElement(i, v);
      const x = rect[0] + Math.min(1, Math.max(0, v[0])) * rect[2];
      const y = rect[1] + Math.min(1, Math.max(0, v[1])) * rect[2];
      uv[i * 2] = Math.round(x / this.width * 65535);
      uv[i * 2 + 1] = Math.round(y / this.height * 65535);
      const pixel = (Math.floor(y) * this.width + Math.floor(x)) * 3;
      if (v[0] >= -1e-5 && v[0] <= 1.00001 && v[1] >= -1e-5 && v[1] <= 1.00001 &&
          Math.max(this.rgb[pixel], this.rgb[pixel + 1], this.rgb[pixel + 2]) >= 20) samples.lit++;
    }
    prim.setAttribute(ATLAS_UV, doc.createAccessor().setType('VEC2').setArray(uv).setNormalized(true));
    samples.total += source.getCount();
  }

  png() {
    return sharp(this.rgb, {raw: {width: this.width, height: this.height, channels: 3}}).png().toBuffer();
  }
}

function sampleLeafCards(indices, positions, target) {
  const parents = Int32Array.from({length: positions.length / 3}, (_, i) => i);
  const find = value => {
    while (parents[value] !== value) {
      parents[value] = parents[parents[value]];
      value = parents[value];
    }
    return value;
  };
  for (let i = 0; i < indices.length; i += 3) {
    const root = find(indices[i]);
    parents[find(indices[i + 1])] = root;
    parents[find(indices[i + 2])] = root;
  }
  const cards = new Map();
  for (let i = 0; i < indices.length; i += 3) {
    const root = find(indices[i]);
    if (!cards.has(root)) cards.set(root, {root, triangles: []});
    cards.get(root).triangles.push(indices[i], indices[i + 1], indices[i + 2]);
  }
  if (cards.size < 2) return indices;
  const ordered = [...cards.values()].sort((a, b) => {
    for (const axis of [0, 2, 1]) {
      const difference = positions[a.root * 3 + axis] - positions[b.root * 3 + axis];
      if (difference) return difference;
    }
    return a.root - b.root;
  });
  const count = Math.max(1, Math.min(ordered.length, Math.round(target * cards.size * 3 / indices.length)));
  const selected = [];
  for (let i = 0; i < count; i++) {
    const card = ordered[Math.floor((i + 0.5) * ordered.length / count)];
    for (const index of card.triangles) selected.push(index);
  }
  return Uint32Array.from(selected);
}

export function simplifyPrimitive(doc, prim, detail, tier) {
  const pos = prim.getAttribute('POSITION');
  const count = prim.getIndices()?.getCount() ?? pos.getCount();
  if (prim.getMode() !== 4) return [0, 0];
  const triangles = count / 3;
  if (tier === 'protected' || triangles <= (tier === 'legacy' ? DENSE_TRIANGLES : 32)) return [triangles, triangles];
  const indices = prim.getIndices()
    ? Uint32Array.from(prim.getIndices().getArray())
    : Uint32Array.from({length: count}, (_, i) => i);
  const positions = pos.getArray();
  if (!(positions instanceof Float32Array)) throw new Error('Expected positions from an uncompressed Stratum bake.');
  // Spend more triangles on geometrically complex patches, while capping the
  // cost of thousands of tiny branches in a campus-scale view.
  const material = prim.getMaterial();
  const alphaCards = Boolean(material && material.getAlphaMode() !== 'OPAQUE');
  const budget = Math.sqrt(triangles) * detail * (alphaCards ? 1.5 : 1);
  const cap = {low: 0.15, medium: 0.4, high: 0.8, legacy: 1}[tier];
  // Keep enough complete cards for a recognizable canopy in the low tier.
  const leafBudget = tier === 'low' && alphaCards ? Math.floor(triangles * 0.12) : 0;
  const target = Math.max(16, leafBudget, Math.min(Math.floor(triangles * cap), Math.round(budget)));
  const uvInfo = material?.getBaseColorTextureInfo();
  const uv = uvInfo && prim.getAttribute('TEXCOORD_' + uvInfo.getTexCoord());
  // A disconnected cutout can represent an entire spray of leaves. Protect
  // its silhouette more closely and keep disconnected components eligible.
  const flags = alphaCards ? [] : ['Permissive', 'Prune'];
  const errorScale = {low: 4, medium: 1, high: 0.35, legacy: 1}[tier];
  const error = (alphaCards ? 0.04 : 0.12) * errorScale;
  let reduced;
  if (tier === 'low' && alphaCards) {
    // Complete disconnected leaf cards retain their original texture mapping.
    reduced = sampleLeafCards(indices, positions, target);
  } else if (uv?.getArray() instanceof Float32Array) {
    [reduced] = MeshoptSimplifier.simplifyWithAttributes(indices, positions, 3,
      uv.getArray(), 2, [0.15, 0.15], null, target * 3, error, flags);
  } else {
    [reduced] = MeshoptSimplifier.simplify(indices, positions, 3, target * 3, error, flags);
  }
  // Preserve a nonempty representative even for disconnected leaf cards.
  if (reduced.length >= 3 && reduced.length < count) {
    prim.setIndices(doc.createAccessor().setType('SCALAR').setArray(reduced));
    compactPrimitive(prim);
    return [triangles, reduced.length / 3];
  }
  return [triangles, triangles];
}

async function prepareCutouts(doc) {
  for (const material of doc.getRoot().listMaterials()) {
    const texture = material.getBaseColorTexture();
    if (material.getAlphaMode() !== 'BLEND' || material.getBaseColorFactor()[3] < 0.99 || !texture ||
        material.getExtension('KHR_materials_transmission')?.getTransmissionFactor() > 0) continue;
    let cutout = /leaf|leav|foliage|needle|frond|laub|blatt|grass|gras|bush/i.test(
      material.getName() + ' ' + texture.getName());
    if (!cutout) {
      const {data, info} = await sharp(texture.getImage()).resize(64, 64, {fit: 'fill', kernel: 'nearest'})
        .ensureAlpha().raw().toBuffer({resolveWithObject: true});
      let clear = 0, solid = 0;
      for (let i = 3; i < data.length; i += info.channels) {
        if (data[i] < 16) clear++;
        if (data[i] > 239) solid++;
      }
      cutout = clear > 32 && solid > 32 && clear + solid > 64 * 64 * 0.8;
    }
    if (cutout) material.setAlphaMode('MASK').setAlphaCutoff(0.35);
  }
}

async function optimizeTextures(doc, images, tier) {
  const colorTextures = new Set(doc.getRoot().listMaterials().map(material => material.getBaseColorTexture()));
  for (const texture of doc.getRoot().listTextures()) {
    const original = texture.getImage();
    // The ground's colour atlas covers the entire campus, so a 1K copy
    // erased most of the paving detail even on high-resolution devices.
    const size = tier === 'protected' ? (colorTextures.has(texture) ? 4096 : 2048) : 1024;
    const key = size + '-' + digest(original);
    let image = images.get(key);
    if (!image) {
      image = await sharp(original).resize(size, size, {fit: 'inside', withoutEnlargement: true})
        .webp({quality: tier === 'protected' ? 92 : 82, alphaQuality: 100}).toBuffer();
      images.set(key, image);
    }
    texture.setImage(image).setMimeType('image/webp').setURI('');
  }
  if (images.size) doc.createExtension(EXTTextureWebP).setRequired(true);
}

export async function build(root, detail, initialIndex) {
  await Promise.all([MeshoptSimplifier.ready, MeshoptEncoder.ready, MeshoptDecoder.ready]);
  const indexFile = path.join(root, 'models', 'lighting.json');
  const initial = initialIndex ?? await readFile(indexFile);
  const index = JSON.parse(initial);
  if (index.version !== 1) throw new Error('Unsupported Stratum lighting index.');
  if (!index.surroundings?.length) { console.log('There is no baked landscape to optimize.'); return; }
  const base = assetPath(root, index.base);
  const pages = index.surroundings;
  const classified = pages.some(p => ['protected', 'adaptive'].includes(p.landscapeClass));
  const staging = await mkdtemp(path.join(base, '.overview-'));
  try {
    let spec;
    if (classified) {
      const fixed = pages.filter(p => p.landscapeClass !== 'adaptive');
      const eligible = pages.filter(p => p.landscapeClass === 'adaptive');
      const shared = fixed.length ? await buildPart(base, staging, index.base, fixed, detail, 'protected') : null;
      const levels = {};
      if (eligible.length) {
        for (const [tier, scale] of Object.entries({low: 0.5, medium: 1, high: 4})) {
          levels[tier] = await buildPart(base, staging, index.base, eligible, detail * scale, tier);
        }
      }
      spec = {version: 2, sourceBase: index.base, shared, levels};
    } else {
      spec = await buildPart(base, staging, index.base, pages, detail, 'legacy');
    }
    spec.campusMaps = {};
    const floorAssets = Object.values(index.floors).map(floor => floor.asset);
    for (const part of floorAssets.concat(Object.values(index.exteriors || {}))) {
      const original = part.maps.campus;
      if (!original || spec.campusMaps[original]) continue;
      const full = await readFile(assetPath(base, original));
      const bytes = await sharp(full).webp({quality: 88, alphaQuality: 100}).toBuffer();
      if (bytes.length >= full.length) continue;
      const name = 'overview-light-' + digest(bytes).slice(0, 16) + '.webp';
      spec.campusMaps[original] = name;
      await writeFile(path.join(staging, name), bytes);
    }
    for (const name of await readdir(staging)) await rename(path.join(staging, name), path.join(base, name));
    if (!(await readFile(indexFile)).equals(initial)) throw new Error('The active bake changed. Run the optimizer again.');
    await writeFile(path.join(staging, 'overview.json'), JSON.stringify(spec, null, 2) + '\n');
    await rename(path.join(staging, 'overview.json'), path.join(base, 'overview.json'));
    console.log('Ready in ' + base);
  } finally { await rm(staging, {recursive: true, force: true}); }
}

async function buildPart(base, staging, sourceBase, pages, detail, tier) {
  const output = new Document().setLogger(logger);
  const scene = output.createScene('Campus landscape');
  output.getRoot().setDefaultScene(scene);
  const images = new Map(), cells = new Map();
  const atlas = new LightAtlas(pages.length, tier);
  let before = 0, after = 0, bakedPages = 0;
  for (const [i, page] of pages.entries()) {
    const doc = await io.readBinary(await readGeometry(base, page));
    doc.setLogger(logger);
    await prepareCutouts(doc);
    const rect = await atlas.add(assetPath(base, page.maps.campus), i);
    const sourceUV = page.uv === 8 ? ATLAS_UV : 'TEXCOORD_' + page.uv;
    const samples = {total: 0, lit: 0};
    for (const mesh of doc.getRoot().listMeshes()) {
      for (const prim of mesh.listPrimitives()) {
        const [full, compact] = simplifyPrimitive(doc, prim, detail, tier);
        before += full; after += compact;
        atlas.remap(doc, prim, sourceUV, rect, samples);
        // Keep the UV sets used by an authored material, including extensions.
        const material = prim.getMaterial();
        const keep = new Set();
        for (const info of material ? listTextureInfoByMaterial(material) : []) {
          keep.add('TEXCOORD_' + info.getTexCoord());
          const transform = info.getExtension('KHR_texture_transform');
          if (transform?.getTexCoord() != null) keep.add('TEXCOORD_' + transform.getTexCoord());
        }
        for (const key of prim.listSemantics()) {
          if (key.startsWith('TEXCOORD_') && !keep.has(key)) prim.setAttribute(key, null);
        }
      }
    }
    // Some existing outdoor bakes are effectively black even at the UVs
    // actually used by the surface. Keep the original PBR response on those
    // pages. Other pages still use their own baked shadows.
    if (tier !== 'low' && samples.lit > samples.total * 0.05) {
      bakedPages++;
    } else {
      for (const mesh of doc.getRoot().listMeshes()) {
        for (const prim of mesh.listPrimitives()) {
          prim.setAttribute(ATLAS_UV, null);
          const material = prim.getMaterial();
          if (material) material.setExtras({...material.getExtras(), stratumSceneLight: true});
        }
      }
    }
    await doc.transform(prune({keepAttributes: true, keepSolidTextures: true}));
    await optimizeTextures(doc, images, tier);
    const originalScene = doc.getRoot().getDefaultScene() || doc.getRoot().listScenes()[0];
    const copy = mergeDocuments(output, doc);
    const copiedScene = copy.get(originalScene);
    for (const node of copiedScene.listChildren()) {
      const [x, , z] = node.getTranslation();
      const key = Math.floor(x / 32) + ',' + Math.floor(z / 32);
      if (!cells.has(key)) {
        const cell = output.createNode('Grounds ' + key);
        scene.addChild(cell); cells.set(key, cell);
      }
      cells.get(key).addChild(node);
    }
    copiedScene.dispose();
    if ((i + 1) % 50 === 0 || i + 1 === pages.length) {
      console.log(`Landscape pages ${i + 1}/${pages.length}`);
    }
  }
  await output.transform(unpartition(), dedup(), join({cleanup: false}),
    prune({keepAttributes: true, keepSolidTextures: true}),
    meshopt({encoder: MeshoptEncoder, level: 'high', quantizePosition: 14, quantizeTexcoord: 14}));
  const geometry = await io.writeBinary(output);
  const packed = gzipSync(geometry, {level: 9});
  const lighting = bakedPages ? await atlas.png() : null;
  const glb = 'overview-' + digest(packed).slice(0, 16) + '.glb.gz';
  const map = lighting && 'overview-' + digest(lighting).slice(0, 16) + '.png';
  await writeFile(path.join(staging, glb), packed);
  if (map) await writeFile(path.join(staging, map), lighting);
  console.log(tier + ': ' + before.toLocaleString() + ' -> ' + after.toLocaleString() + ' triangles');
  return {version: 1, bytes: geometry.length, transferBytes: packed.length, transport: 'gzip', files: [glb],
    uv: 8, maps: map ? {campus: map} : {}, lighting: bakedPages ? 'baked' : 'scene', bakedPages,
    compression: 'meshopt', sourceBase, sourceTriangles: before, triangles: after};
}
