import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from '../vendor/three/three.module.js';
import {prepareLandscape} from '../js/landscape.js';
import {SurfaceDaylight} from '../js/daylight.js';

function triangle(material, x=0, reverse=false) {
  const geometry=new T.BufferGeometry();
  geometry.setAttribute('position',new T.Float32BufferAttribute([0,0,0,1,0,0,0,0,1],3));
  geometry.setIndex(reverse?[0,2,1]:[0,1,2]);
  const mesh=new T.Mesh(geometry,material);mesh.position.x=x;return mesh;
}
test('baked ground wins over a coincident original, preserving nearby and reversed faces',async()=>{
  const root=new T.Group(),baked=new T.MeshStandardMaterial({name:'Plane.041_PBR_Baked.005'}),source=new T.MeshStandardMaterial({name:'das'});
  const intended=triangle(baked),covered=triangle(source),nearby=triangle(source,0.01),back=triangle(source,0,true);
  root.add(intended,covered,nearby,back);prepareLandscape(root,true);
  assert.equal(covered.visible,false);assert.equal(intended.visible,true);assert.equal(nearby.visible,true);assert.equal(back.visible,true);
  assert.equal(baked.userData.stratumSceneLight,true);
  const handle=new SurfaceDaylight(root,{uv:1,maps:{campus:'test.png'}},{base:new URL('https://example.invalid/'),range:4},
    {loadAsync:async()=>new T.Texture()},()=>{});
  await handle.show('campus');assert.equal(baked.lightMap,null);assert.ok(source.lightMap);handle.dispose();
});
test('ground filtering preserves unrelated triangles in the same primitive and shares no changed indices',()=>{
  const root=new T.Group(),source=new T.MeshStandardMaterial({name:'das'}),baked=new T.MeshStandardMaterial({name:'x_PBR_Baked'});
  const intended=triangle(baked),cover=triangle(source);
  cover.geometry.setAttribute('position',new T.Float32BufferAttribute([0,0,0,1,0,0,0,0,1,2,0,0,3,0,0,2,0,1],3));
  cover.geometry.setIndex([0,1,2,3,4,5]);const before=cover.geometry;root.add(intended,cover);
  prepareLandscape(root,true);assert.equal(cover.geometry.index.count,3);assert.equal(cover.visible,true);
  assert.deepEqual([...cover.geometry.index.array],[3,4,5]);assert.deepEqual([...before.index.array],[0,1,2,3,4,5]);
});
test('leaf cutouts write depth while glass and translucent surfaces retain their material settings',()=>{
 const root=new T.Group();
 const make=(name,fields={})=>new T.MeshPhysicalMaterial({name,map:new T.Texture(),transparent:true,depthWrite:false,...fields});
 const leaves=make('Leavs'),needles=make('Needles',{alphaTest:.5}),glass=make('Leaf glass',{transmission:.9}),soft=make('leaf curtain',{opacity:.4});
 root.add(...[leaves,needles,glass,soft].map(m=>triangle(m)));prepareLandscape(root);
 assert.equal(leaves.transparent,false);assert.equal(leaves.depthWrite,true);assert.equal(leaves.depthTest,true);assert.equal(leaves.alphaTest,.35);assert.equal(leaves.alphaToCoverage,true);
 assert.equal(needles.alphaTest,.5);assert.equal(glass.transparent,true);assert.equal(glass.depthWrite,false);assert.equal(soft.transparent,true);
});
