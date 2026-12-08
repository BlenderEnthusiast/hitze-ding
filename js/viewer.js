import * as THREE from '../vendor/three/three.module.js';
import {OrbitControls} from '../vendor/three/addons/controls/OrbitControls.js';
import {GLTFLoader} from '../vendor/three/addons/loaders/GLTFLoader.js';
import {ROOT} from './data.js';
import {daylightMode,deviceLandscapeTier,readDaylight,loadReflectionSky,loadBakedScene,SurfaceDaylight} from './daylight.js';
import {prepareLandscape} from './landscape.js';
import {CampusCrowd} from './campus-crowd.js';
import {CampusBackdrop} from './campus-backdrop.js';
import {ramp} from './field.js';
import {FloorOverlays,legend} from './overlays.js';
import {CAMERA_DURATION_MS,WHEEL_SENSITIVITY,easeInOut,dampZoom,wheelPixels,reducedMotion} from './motion.js';

const asset=path=>new URL(path.split('/').map(encodeURIComponent).join('/'),ROOT);
const colors={normal:0x9cdbbd,warning:0xdfbb74,critical:0xef887f,offline:0x77848e};
function dispose(root) {
  const geometries=new Set(),materials=new Set(),textures=new Set();
  root.traverse(o=>{
    o.userData.daylight?.dispose();
    if(o.geometry) geometries.add(o.geometry);
    for(const m of o.material?(Array.isArray(o.material)?o.material:[o.material]):[]) {
      materials.add(m); for(const v of Object.values(m)) if(v?.isTexture) textures.add(v);
    }
  });
  const images=new Set();
  for(const t of textures){if(t.image?.close)images.add(t.image);t.dispose();}
  for(const bitmap of images)bitmap.close();
  for(const m of materials)m.dispose();
  for(const g of geometries)g.dispose();
}

export class Viewer {
  constructor(canvas,catalog,sensors,config,onSelect,playhead=Date.now,timeZone=config.timezone||'Europe/Berlin') {
    this.canvas=canvas;this.sensors=sensors;this.config=config;this.onSelect=onSelect;
    this.floors=catalog.buildings.flatMap(b=>b.floors.map(f=>({...f,building:b.id,key:`${b.id}/${f.id}`})));
    this.loaded=new Map();this.pending=new Set();this.failures=new Set();this.desired=new Set();this.mapCache=new Map();
    this.scope={};this.selected=null;this.values=new Map();this.dirty=true;this.job=0;this.mapSignature='';this.metric='off';
    this.scene=new THREE.Scene();
    const context=canvas.getContext('webgl2',{antialias:true,alpha:true,powerPreference:'high-performance'});
    if(!context)throw new Error('WebGL2 is unavailable');
    this.renderer=new THREE.WebGLRenderer({canvas,context,antialias:true,alpha:true,powerPreference:'high-performance'});
    this.renderer.setPixelRatio(Math.min(devicePixelRatio,2));this.renderer.outputColorSpace=THREE.SRGBColorSpace;
    this.renderer.shadowMap.enabled=false;
    this.renderer.toneMapping=THREE.ACESFilmicToneMapping;this.renderer.toneMappingExposure=1.18;
    this.perspective=new THREE.PerspectiveCamera(40,1,0.025,10000);
    this.orthographic=new THREE.OrthographicCamera(-10,10,10,-10,0.025,10000);
    this.camera=this.perspective;this.camera.position.set(29,27,32);this.makeControls();
    canvas.addEventListener('wheel',event=>{
      event.preventDefault();event.stopImmediatePropagation();
      this.queueZoom(wheelPixels(event,canvas.clientHeight));
    },{capture:true,passive:false});
    canvas.addEventListener('pointerdown',()=>{this.flight=null;this.wheelZoom=null;},{capture:true});
    this.scene.add(new THREE.HemisphereLight(0xe6efff,0x72786a,2.6));
    const sun=new THREE.DirectionalLight(0xfff0dd,3.2);sun.position.set(-15,30,15);this.scene.add(sun);
    const fill=new THREE.DirectionalLight(0xafcfe8,1.5);fill.position.set(20,15,-20);this.scene.add(fill);
    const tier=deviceLandscapeTier(context,navigator);
    this.crowd=new CampusCrowd(timeZone,tier,this.scene.children.filter(object=>object.isLight),playhead);
    this.campusBackdrop=new CampusBackdrop();
    this.markers=new THREE.Group();this.scene.add(this.markers);this.markerObjects=new Map();this.labels=new Map();
    const dot=document.createElement('canvas');dot.width=128;dot.height=128;
    const ctx=dot.getContext('2d');ctx.strokeStyle='#fff';ctx.lineWidth=9;ctx.beginPath();ctx.arc(64,64,42,0,Math.PI*2);ctx.stroke();ctx.fillStyle='#fff';ctx.beginPath();ctx.arc(64,64,15,0,Math.PI*2);ctx.fill();
    this.markerTexture=new THREE.CanvasTexture(dot);
    for(const sensor of sensors) {
      const sprite=new THREE.Sprite(new THREE.SpriteMaterial({map:this.markerTexture,color:colors.offline,depthTest:false,depthWrite:false,transparent:true}));
      const p=sensor.position;sprite.position.set(p.x,p.z,-p.y);sprite.scale.set(.5,.5,.5);sprite.userData.sensor=sensor;sprite.renderOrder=20;this.markers.add(sprite);this.markerObjects.set(sensor.id,sprite);
      this.labels.set(sensor.id,{hidden:true});
    }
    this.loader=new GLTFLoader();this.raycaster=new THREE.Raycaster();
    this.lightTextureLoader=new THREE.TextureLoader();
    this.floorRequests=new Map();this.geometryWarnings=new Map();
    this.daylightReady=false;
    readDaylight(ROOT,tier).then(async index=>{
      this.daylight=index;
      if(index?.sky) {
        try {index.skyTexture=await loadReflectionSky(index,this.lightTextureLoader);}
        catch(error){this.warnGeometry('daylight','Sky reflections unavailable: '+error.message);}
      }
      this.exteriors=new Map(Object.entries(index?.exteriors||{}).map(([building,asset])=>{
        const layer={key:'@exterior/'+building,id:'Exterior',building,asset};
        return [layer.key,layer];
      }));
    })
      .catch(error=>this.warnGeometry('daylight','Daylight unavailable: '+error.message))
      .finally(()=>{this.daylightReady=true;this.loadMore();});
    let down=null;
    canvas.addEventListener('pointerdown',e=>{down={x:e.clientX,y:e.clientY,button:e.button};});
    canvas.addEventListener('pointerup',e=>{
      if(!down||down.button!==0||Math.hypot(e.clientX-down.x,e.clientY-down.y)>5) return;
      const rect=canvas.getBoundingClientRect();this.raycaster.setFromCamera(new THREE.Vector2((e.clientX-rect.left)/rect.width*2-1,-(e.clientY-rect.top)/rect.height*2+1),this.camera);
      const objects=[...this.markerObjects.values()].filter(s=>s.visible);
      this.raycaster.far=Infinity;
      const hits=this.raycaster.intersectObjects(objects,false);
      const hit=hits.find(h=>!this.isOccluded(h.object.position));if(hit)this.onSelect(hit.object.userData.sensor);
    });
    canvas.addEventListener('contextmenu',e=>e.preventDefault());
    canvas.addEventListener('webglcontextlost',e=>{e.preventDefault();this.status('Graphics context lost. Reload the page to restore the viewport.',true);});
    this.worker=new Worker(new URL('./heatmap-worker.js',import.meta.url),{type:'module'});
    this.mapPlanes=new Map();
    this.overlays=new FloorOverlays(this.worker,(r,e)=>this.mapResult(r,e),key=>{const plane=this.mapPlanes.get(key);if(plane){this.scene.remove(plane);dispose(plane);this.mapPlanes.delete(key);this.dirty=true;}},legend);
    this.worker.onerror=()=>this.status('The map worker could not start.',true);
    this.observer=new ResizeObserver(()=>this.resize());this.observer.observe(canvas.parentElement);
    this.resize();this.animate=now=>{this.loop(now);requestAnimationFrame(this.animate);};requestAnimationFrame(this.animate);
  }
  makeControls(target) {
    this.controls?.dispose();this.controls=new OrbitControls(this.camera,this.canvas);this.controls.enableDamping=true;this.controls.dampingFactor=.065;
    this.controls.rotateSpeed=.8;this.controls.panSpeed=.85;this.controls.zoomSpeed=.65;
    this.controls.minDistance=.35;this.controls.maxDistance=3000;this.controls.maxPolarAngle=Math.PI*.95;
    this.controls.minZoom=.05;this.controls.maxZoom=100;
    this.controls.mouseButtons={LEFT:-1,MIDDLE:THREE.MOUSE.ROTATE,RIGHT:THREE.MOUSE.PAN};
    if(target) this.controls.target.copy(target);
    this.controls.addEventListener('start',()=>{this.flight=null;this.wheelZoom=null;this.dirty=true;});
    this.controls.addEventListener('change',()=>{this.dirty=true;});
  }
  status(message,error=false) {
    const el=document.querySelector('#scene-loading');el.textContent=message;el.hidden=!message;el.classList.toggle('error',error);
  }
  resize() {
    const w=this.canvas.clientWidth,h=this.canvas.clientHeight;if(!w||!h)return;
    this.renderer.setSize(w,h,false);this.perspective.aspect=w/h;this.perspective.updateProjectionMatrix();
    this.setOrthoSpan(this.orthoSpan||12);this.dirty=true;
  }
  setOrthoSpan(span) {
    this.orthoSpan=span;const aspect=this.perspective.aspect;
    this.orthographic.left=-span*aspect;this.orthographic.right=span*aspect;
    this.orthographic.top=span;this.orthographic.bottom=-span;this.orthographic.updateProjectionMatrix();
  }
  visibleFloors() { return this.floors.filter(f=>this.desired.has(f.key)); }
  setScope(scope,selected,visible) {
    const scopeChanged=this.scope.building!==scope.building||this.scope.floor!==scope.floor;
    const selectionChanged=this.selected!==selected;
    this.scope=scope;this.selected=selected;
    const desired=new Set(this.floors.filter(f=>(!scope.building||f.building===scope.building)&&(!scope.floor||f.id===scope.floor)&&visible.get(f.key)!==false).map(f=>f.key));
    this.desired=desired;
    for(const [key,request] of this.floorRequests || []) if(!this.geometryWanted(key)) request.abort();
    const mode=daylightMode(scope);
    if(mode!=='campus') this.hideSurroundings();
    for(const [key,root] of this.loaded) {
      if(this.geometryWanted(key) && root.userData.daylight) {
        root.userData.daylight.show(this.floorLightMode(key)).catch(e=>this.warnGeometry(key,e.message));
      }
    }
    for(const [key,root] of this.loaded) if(!this.geometryWanted(key)) { this.scene.remove(root);dispose(root);this.loaded.delete(key); }
    this.loadMore();
    for(const s of this.sensors) {
      this.markerObjects.get(s.id).visible=desired.has(`${s.building}/${s.floor}`);
      this.markerObjects.get(s.id).material.depthTest=!scope.floor;
      this.labels.get(s.id).hidden=!this.markerObjects.get(s.id).visible;
    }
    if(scopeChanged||selectionChanged) { this.clearMap();this.mapSignature='';if(selected)this.focusSensor(selected);else this.frame(); }
    this.updateValues(this.values);this.dirty=true;
  }
  geometryWanted(key) {
    const shell=this.exteriors?.get(key);
    if(!shell)return this.desired.has(key);
    if(daylightMode(this.scope)==='floor'||(this.scope.building&&shell.building!==this.scope.building))return false;
    return this.floors.filter(f=>f.building===shell.building).every(f=>this.desired.has(f.key));
  }
  floorLightMode(key) {
    const mode=daylightMode(this.scope);
    if(mode==='floor'||this.exteriors?.has(key))return mode;
    const building=key.slice(0,key.indexOf('/'));
    // A manually isolated storey also uses its cutaway bake.
    const siblings=this.floors.filter(f=>f.building===building);
    if(siblings.some(f=>!this.desired.has(f.key)))return 'floor';
    return mode;
  }
  warnGeometry(key,message) {
    this.geometryWarnings.set(key,message);this.status(message,true);
  }
  idleStatus() {
    const warnings=[...this.geometryWarnings].filter(([key])=>
      key==='daylight'||(key==='surroundings'?daylightMode(this.scope)==='campus':this.geometryWanted(key)));
    this.status(warnings.map(([,message])=>message).join(' · '),warnings.length>0);
  }
  async bakedRoot(spec,signal,mode,landscape=false) {
    const root=await loadBakedScene(this.loader,spec,this.daylight.base,signal);
    try {
      signal.throwIfAborted();
      if(landscape)prepareLandscape(root,spec.landscapeClass==='protected'||spec===this.daylight.overview?.shared);
      if(spec.lighting==='scene')return root;
      const surface=new SurfaceDaylight(root,spec,this.daylight,this.lightTextureLoader,()=>{this.dirty=true;},landscape);
      root.userData.daylight=surface;
      // The user may change floors while the original atlas is downloading.
      let wanted;
      do {
        wanted=mode();
        await surface.show(wanted);signal.throwIfAborted();
      } while(wanted!==mode());
      return root;
    } catch(error) {dispose(root);throw error;}
  }
  hideSurroundings() {
    if(this.landscape?.userData.overviewReady) {
      this.landscape.visible=false;this.dirty=true;return;
    }
    this.landscapeRequest?.abort();
    if(this.landscape) {
      this.scene.remove(this.landscape);dispose(this.landscape);this.landscape=null;this.dirty=true;
    }
  }
  async loadSurroundings() {
    const overview=this.daylight?.overview;
    // Each entry is one part, with ordered recovery options. Successful loads
    // fetch the protected part once and exactly one adaptive tier.
    const pages=overview?.candidates
      ? [overview.shared ? [overview.shared] : [],overview.candidates].filter(options=>options.length)
      : (overview ? [overview] : this.daylight?.surroundings)?.map(spec=>[spec]);
    if(!pages?.length||daylightMode(this.scope)!=='campus'||
       this.geometryWarnings.has('surroundings'))return;
    if(this.landscape) {
      if(!this.landscape.visible && this.landscape.userData.overviewReady) {
        this.landscape.visible=true;this.dirty=true;
      }
      return;
    }
    if(this.landscapeRequest)return;
    const request=new AbortController();this.landscapeRequest=request;
    const group=new THREE.Group();this.landscape=group;this.scene.add(group);
    try {
      for(const [i,options] of pages.entries()) {
        this.status(overview ? 'Loading campus landscape…' : `Loading campus surroundings (${i+1}/${pages.length})…`);
        let tile;
        for(const spec of options) {
          try {tile=await this.bakedRoot(spec,request.signal,()=>'campus',true);break;}
          catch(error) {if(request.signal.aborted||spec===options.at(-1))throw error;}
        }
        if(request.signal.aborted||daylightMode(this.scope)!=='campus'){dispose(tile);return;}
        group.add(tile);tile.updateMatrixWorld(true);this.dirty=true;
        if(options[0]===overview?.shared || i===pages.length-1)group.userData.crowdGroundReady=true;
      }
      if(overview)group.userData.overviewReady=true;
    } catch(error) {
      if(!request.signal.aborted) {
        if(overview) {
          this.scene.remove(group);dispose(group);this.landscape=null;
          this.daylight.overview=null;
          console.warn('Compact campus unavailable, loading original surroundings:',error);
        } else this.warnGeometry('surroundings','Could not load surroundings: '+error.message);
      }
    } finally {
      this.landscapeRequest=null;
      if(!this.pending.size)this.idleStatus();
      if(request.signal.aborted||(overview&&!this.daylight.overview))this.loadMore();
    }
  }
  async loadMore() {
    if(!this.daylightReady)return;
    if(this.daylight?.overview && daylightMode(this.scope)==='campus')this.loadSurroundings();
    const candidates=this.floors.concat(Array.from(this.exteriors?.values()||[]));
    const next=candidates.find(f=>this.geometryWanted(f.key)&&!this.loaded.has(f.key)&&!this.pending.has(f.key)&&!this.failures.has(f.key));
    if(!next) {
      if(!this.pending.size&&!this.landscapeRequest){this.idleStatus();this.loadSurroundings();}
      return;
    }
    if(this.pending.size>=2)return;
    const request=new AbortController();
    this.pending.add(next.key);this.floorRequests.set(next.key,request);
    this.status(`Loading ${next.building} / ${next.id.replaceAll('_',' ')}…`);this.loadMore();
    let root;
    try {
      const baked=this.daylight?.floors[next.key];
      const spec=next.asset||(baked && JSON.stringify(next.files)===JSON.stringify(baked.sources) ? baked.asset : null);
      if(spec) {
        try {
          root=await this.bakedRoot(spec,request.signal,()=>this.floorLightMode(next.key));
        } catch(error) {
          if(request.signal.aborted||next.asset)throw error;
          this.warnGeometry(next.key,'Using original geometry for '+next.key+': '+error.message);
        }
      }
      if(!root) {
        root=new THREE.Group();
        for(const path of next.files) {
          request.signal.throwIfAborted();
          const gltf=await this.loader.loadAsync(asset(path).href);root.add(gltf.scene);
        }
      }
      request.signal.throwIfAborted();
      root.name=next.key;this.scene.add(root);root.updateMatrixWorld(true);this.loaded.set(next.key,root);
    } catch(error) {
      if(root)dispose(root);
      if(!request.signal.aborted) {
        this.failures.add(next.key);this.warnGeometry(next.key,'Could not load '+next.key+': '+error.message);
      }
    } finally {
      this.floorRequests.delete(next.key);this.pending.delete(next.key);this.dirty=true;this.loadMore();
    }
  }
  bounds() {
    const box=new THREE.Box3();for(const f of this.visibleFloors())box.union(new THREE.Box3(new THREE.Vector3(...f.bounds[0]),new THREE.Vector3(...f.bounds[1])));
    if(box.isEmpty())box.set(new THREE.Vector3(-3,0,-3),new THREE.Vector3(3,3,3));return box;
  }
  fly(target,position,span=this.orthoSpan||12) {
    this.wheelZoom=null;
    const fromTarget=this.controls.target.clone(),fromPosition=this.camera.position.clone();
    const fromSpan=(this.orthoSpan||12)/(this.camera.isOrthographicCamera?this.camera.zoom:1);
    // Start the new flight from the visible pose, without old drag momentum.
    this.makeControls(fromTarget);
    if(this.camera.isOrthographicCamera){this.camera.zoom=1;this.setOrthoSpan(fromSpan);}
    if(reducedMotion()) {
      this.flight=null;this.controls.target.copy(target);this.camera.position.copy(position);
      this.setOrthoSpan(span);this.controls.update();this.dirty=true;return;
    }
    this.flight={start:performance.now(),fromTarget,fromPosition,fromSpan,
      target:target.clone(),position:position.clone(),span};this.dirty=true;
  }
  frame(fixedDirection=null) {
    const box=this.bounds(),center=box.getCenter(new THREE.Vector3()),size=box.getSize(new THREE.Vector3());
    const radius=size.length()/2;const distance=radius/Math.sin(THREE.MathUtils.degToRad(20))*1.15/Math.min(1,this.perspective.aspect);
    const direction=fixedDirection?fixedDirection.clone().normalize():this.camera.position.clone().sub(this.controls.target).normalize();if(direction.length()<.1)direction.set(1,.9,1).normalize();
    this.fly(center,center.clone().addScaledVector(direction,distance),radius*1.2);
  }
  focusSensor(sensor) {
    const p=sensor.position,target=new THREE.Vector3(p.x,p.z,-p.y),direction=this.camera.position.clone().sub(this.controls.target).normalize();
    this.fly(target,target.clone().addScaledVector(direction,3.8),2);
  }
  view(axis) {
    if(axis==='perspective') {if(this.camera.isOrthographicCamera)this.toggleProjection();this.frame(new THREE.Vector3(18,18,20));return;}
    const center=this.selected?this.markerObjects.get(this.selected.id).position.clone():this.bounds().getCenter(new THREE.Vector3());
    const distance=this.camera.position.distanceTo(this.controls.target);
    const direction={top:new THREE.Vector3(0,1,.0001),front:new THREE.Vector3(0,0,1),side:new THREE.Vector3(1,0,0)}[axis];
    this.fly(center,center.clone().addScaledVector(direction,distance));
  }
  toggleProjection() {
    this.flight=null;this.wheelZoom=null;
    const old=this.camera,target=this.controls.target.clone();this.camera=old.isPerspectiveCamera?this.orthographic:this.perspective;
    this.camera.position.copy(old.position);this.camera.quaternion.copy(old.quaternion);
    if(this.camera.isOrthographicCamera)this.orthoSpan=old.position.distanceTo(target)*Math.tan(THREE.MathUtils.degToRad(20));
    this.makeControls(target);this.resize();this.dirty=true;
  }
  updateValues(values) {
    this.values=values;
    for(const sensor of this.sensors) {
      const status=values.get(sensor.id)?.status||'offline',sprite=this.markerObjects.get(sensor.id);
      if(sprite.userData.status!==status) {
        sprite.userData.status=status;sprite.material.color.setHex(colors[status]);this.dirty=true;
      }
    }
  }
  clearMap() {this.overlays.clear();}
  updateMap(metric) {
    this.metric=metric;
    this.overlays.update(metric,this.visibleFloors(),this.sensors,this.values,async floor=>{
      let map=this.mapCache.get(floor.key);
      if(!map){const response=await fetch(asset(floor.map));if(!response.ok)throw new Error('Floor raster not found');map=await response.json();this.mapCache.set(floor.key,map);}
      return map;
    },this.config.wallConductivity);
  }
  mapResult(result,current) {
    const {map,min,max,metric}=current,rgba=new Uint8Array(result.field.length*4);
    for(let i=0;i<result.field.length;i++)if(Number.isFinite(result.field[i])) {
      const t=max-min>1e-9?(result.field[i]-min)/(max-min):.5;
      const color=ramp(t,metric);rgba.set([...color,255],i*4);
    }
    const geometryKey=JSON.stringify([map.cols,map.rows,map.step,map.origin,map.render_height]);
    const previous=this.mapPlanes.get(current.key),existing=previous?.material.map;
    if(previous?.userData.geometryKey===geometryKey&&existing?.image.width===map.cols&&existing.image.height===map.rows) {
      existing.image.data.set(rgba);existing.needsUpdate=true;this.dirty=true;
      return;
    }
    const texture=new THREE.DataTexture(rgba,map.cols,map.rows,THREE.RGBAFormat);
    texture.magFilter=THREE.LinearFilter;texture.minFilter=THREE.LinearFilter;texture.colorSpace=THREE.SRGBColorSpace;texture.needsUpdate=true;
    const material=new THREE.MeshBasicMaterial({map:texture,transparent:true,opacity:this.config.mapOpacity||.58,depthWrite:false,side:THREE.DoubleSide,toneMapped:false});
    const plane=new THREE.Mesh(new THREE.PlaneGeometry(map.cols*map.step,map.rows*map.step),material);plane.rotation.x=Math.PI/2;
    plane.position.set(map.origin[0]+(map.cols-1)*map.step/2,map.render_height,map.origin[1]+(map.rows-1)*map.step/2);plane.renderOrder=5;plane.userData.geometryKey=geometryKey;
    this.scene.add(plane);this.mapPlanes.set(current.key,plane);
    if(previous){this.scene.remove(previous);dispose(previous);}
    this.dirty=true;
  }
  isOccluded(position) {
    if(this.scope.floor)return false;
    const point=position.clone().project(this.camera);
    this.raycaster.setFromCamera(new THREE.Vector2(point.x,point.y),this.camera);
    const distance=position.clone().sub(this.raycaster.ray.origin).dot(this.raycaster.ray.direction);
    this.raycaster.far=Math.max(0,distance-.05);
    const obstacles=[...this.loaded.values()];
    if(this.landscape)obstacles.push(this.landscape);
    const hidden=this.raycaster.intersectObjects(obstacles,true).length>0;
    this.raycaster.far=Infinity;
    return hidden;
  }
  queueZoom(delta) {
    this.flight=null;
    const ortho=this.camera.isOrthographicCamera;
    const current=ortho?this.camera.zoom:this.camera.position.distanceTo(this.controls.target);
    const target=(this.wheelZoom?.target||current)*Math.exp(delta*WHEEL_SENSITIVITY*(ortho?-1:1));
    this.wheelZoom={target:Math.max(ortho?this.controls.minZoom:this.controls.minDistance,
      Math.min(ortho?this.controls.maxZoom:this.controls.maxDistance,target))};
    if(reducedMotion())this.applyZoom(this.wheelZoom.target);
    this.dirty=true;
  }
  applyZoom(value) {
    if(this.camera.isOrthographicCamera){this.camera.zoom=value;this.camera.updateProjectionMatrix();}
    else {
      const direction=this.camera.position.clone().sub(this.controls.target).normalize();
      this.camera.position.copy(this.controls.target).addScaledVector(direction,value);
    }
    if(this.wheelZoom?.target===value)this.wheelZoom=null;
  }
  advanceMotion(now) {
    const elapsed=Math.min(64,Math.max(0,now-(this.lastMotionTime??now-1000/60)));this.lastMotionTime=now;
    if(this.flight) {
      const flight=this.flight,progress=Math.min(1,Math.max(0,(now-flight.start)/CAMERA_DURATION_MS)),t=easeInOut(progress);
      this.camera.position.lerpVectors(flight.fromPosition,flight.position,t);
      this.controls.target.lerpVectors(flight.fromTarget,flight.target,t);
      this.setOrthoSpan(Math.exp(Math.log(flight.fromSpan)+(Math.log(flight.span)-Math.log(flight.fromSpan))*t));
      if(progress===1){this.camera.position.copy(flight.position);this.controls.target.copy(flight.target);this.setOrthoSpan(flight.span);this.flight=null;}
      this.dirty=true;
    } else if(this.wheelZoom) {
      const current=this.camera.isOrthographicCamera?this.camera.zoom:this.camera.position.distanceTo(this.controls.target);
      this.applyZoom(dampZoom(current,this.wheelZoom.target,elapsed));
      this.dirty=true;
    }
  }
  loop(now=performance.now()) {
    this.advanceMotion(now);
    this.controls.update();
    if(document.hidden)return;
    const campus=daylightMode(this.scope)==='campus' && this.landscape?.visible && this.landscape.userData.crowdGroundReady;
    if(this.dirty)this.camera.updateMatrixWorld();
    const crowdChanged=this.crowd.update(now,campus,this.camera,this.dirty);
    if(!this.dirty&&!crowdChanged)return;
    if(this.dirty) {
      this.campusBackdrop.valid=false;
      this.scene.updateMatrixWorld(true);
      const h=this.canvas.clientHeight,forward=this.camera.getWorldDirection(new THREE.Vector3());
      for(const [id,sprite] of this.markerObjects) {
        const label=this.labels.get(id);if(!sprite.visible){label.hidden=true;continue;}
        const depth=sprite.position.clone().sub(this.camera.position).dot(forward);
        const size=this.camera.isPerspectiveCamera?depth*2*Math.tan(THREE.MathUtils.degToRad(20))*27/Math.max(1,h):(this.camera.top-this.camera.bottom)/this.camera.zoom*27/Math.max(1,h);
        sprite.scale.setScalar(Math.max(.03,size));
      }
    }
    if(this.campusBackdrop.valid) {
      this.campusBackdrop.restore(this.renderer);
    } else {
      this.renderer.render(this.scene,this.camera);
      if(!this.dirty&&this.crowd.mesh?.visible)this.campusBackdrop.capture(this.renderer);
    }
    this.crowd.draw(this.renderer,this.camera);
    if(!this.crowd.mesh?.visible&&this.campusBackdrop.target)this.campusBackdrop.release();
    this.dirty=false;
    if(!this.campusReadyMeasured && this.landscape?.userData.overviewReady && this.landscape.visible &&
       daylightMode(this.scope)==='campus' && !this.pending.size && !this.failures.size) {
      this.campusReadyMeasured=true;
      performance.mark('stratum-campus-ready');
    }
  }
}
