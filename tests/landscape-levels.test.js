import test from 'node:test';
import assert from 'node:assert/strict';
import {landscapeTier,readDaylight} from '../js/daylight.js';
import {Viewer} from '../js/viewer.js';
import {Group,Scene} from '../vendor/three/three.module.js';

const base='models/lighting/test/';
const part=name=>({version:1,sourceBase:base,uv:8,bytes:1024,files:[name],lighting:'scene',compression:'meshopt'});
const spec={version:2,sourceBase:base,shared:part('terrain'),levels:Object.fromEntries(['low','medium','high'].map(key=>[key,part(key)]))};
const root=new URL('https://example.invalid/stratum/');
const lighting={version:1,base,floors:{},surroundings:[{}],range:4};
function manifest(t,descriptor=spec) {
  t.mock.method(globalThis,'fetch',async url=>Response.json(url.pathname.endsWith('overview.json')?descriptor:lighting));
}
async function load(index, fail) {
  const requests=[];
  const viewer=Object.assign(Object.create(Viewer.prototype),{daylight:index,scope:{},geometryWarnings:new Map(),pending:new Set(),
    scene:new Scene(),status(){},idleStatus(){},async bakedRoot(asset){
      const name=asset.files[0];requests.push(name);
      if(name===fail)throw Error('unavailable');
      return new Group();
    }});
  await viewer.loadSurroundings();
  assert.equal(viewer.landscape.userData.overviewReady,true);
  return requests;
}
test('only protected and the selected detail model are requested',async t=>{
  manifest(t);
  for(const [tier,hints] of [
    ['high',{cores:16,memory:8,renderer:'ANGLE (NVIDIA GeForce RTX 3060 Ti)'}],
    ['medium',{cores:8,renderer:'Intel Iris Xe Graphics'}],
    ['low',{cores:4,memory:4}],['low',{}],['low',{cores:12,renderer:'SwiftShader'}],
    ['low',{cores:16,memory:8,renderer:'GeForce RTX 3060 Ti',saveData:true}],
  ]){
    assert.equal(landscapeTier(hints),tier);
    assert.deepEqual(await load(await readDaylight(root,tier)),['terrain',tier]);
  }
  assert.deepEqual(await load(await readDaylight(root,'high'),'high'),['terrain','high','medium']);
});
test('a protected-only export fetches only the shared mesh',async t=>{
  manifest(t,{...spec,levels:{}});
  assert.deepEqual(await load(await readDaylight(root,'low')),['terrain']);
});
test('an adaptive-only export fetches only the selected mesh',async t=>{
  manifest(t,{...spec,shared:null});
  assert.deepEqual(await load(await readDaylight(root,'medium')),['medium']);
});
