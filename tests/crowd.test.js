import test from 'node:test';
import assert from 'node:assert/strict';
import {gunzipSync} from 'node:zlib';
import {readFileSync} from 'node:fs';
import {CampusClock, DAY_START, DAY_END, readCampusDay, sampleActor} from '../js/crowd-day.js';

const file = gunzipSync(readFileSync(new URL('../models/crowd/campus-day-v1.bin.gz', import.meta.url)));
const day = readCampusDay(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength));
const t = (h, m) => h * 3600 + m * 60;
function count(second, tier = 2) {
  const pose = {};
  return day.actors.filter(a => a.tier <= tier && sampleActor(day, a, second, pose)).length;
}

test('the same Berlin clock time replays identical people, positions and poses across dates and DST', () => {
  const clock = new CampusClock('Europe/Berlin');
  function snapshot(date) {
    const second = clock.seconds(Date.parse(date));
    return day.actors.map(actor => {
      const pose = {};
      return sampleActor(day, actor, second, pose) && pose;
    });
  }
  const winter = snapshot('2026-12-07T08:36:03.450Z');
  assert.deepEqual(winter, snapshot('2026-12-08T08:36:03.450Z'));
  assert.deepEqual(winter, snapshot('2027-06-08T07:36:03.450Z'));
  assert.notDeepEqual(winter, snapshot('2026-12-07T08:36:04.450Z'));
  snapshot('2026-12-07T19:11:00.000Z');
  assert.deepEqual(winter, snapshot('2026-12-07T08:36:03.450Z'));
});

test('each device tier follows all four peaks, opening time, evening and night', () => {
  for (const tier of [0,1,2]) {
    const medium = count(t(8,40), tier);
    const evening = count(t(17,30), tier);
    assert.ok(evening >= 1 && evening <= 7 && medium > evening * 2);
    assert.ok(count(t(7,38), tier) > evening * 2);
    for (const second of [t(7,51), t(9,36), t(11,26), t(13,16)])
      assert.ok(count(second, tier) > medium * 1.4);
    for (const second of [0, DAY_START - .01, DAY_END, 86399])
      assert.equal(count(second, tier), 0);
    for (const second of [t(8,0), t(9,45), t(11,35), t(13,25)]) {
      for (const a of day.actors.filter(a => a.band === 2)) assert.equal(sampleActor(day,a,second,{}),false);
    }
    assert.ok(count(t(16,19), tier) > count(t(16,20), tier));
  }
});

test('baked arrivals and departures stay in their windows and never overlap', () => {
  const windows = [
    [[DAY_START,DAY_END]], [[DAY_START,t(16,20)]],
    [[t(7,45),t(8,0)],[t(9,30),t(9,45)],[t(11,20),t(11,35)],[t(13,10),t(13,25)]],
  ];
  for (const actor of day.actors) {
    let lastEnd = 0;
    for (let j = 0; j < actor.visits[1]; j++) {
      const offset = (j + actor.visits[0]) * 2;
      const start = DAY_START + day.visits[offset];
      const end = start + actor.arrival + day.visits[offset + 1] + actor.departure;
      assert.ok(lastEnd <= start && windows[actor.band].some(([lo,hi]) => lo <= start && end <= hi));
      lastEnd = end;
    }
  }
});

test('every walking track has strictly increasing distance and shared endpoints with the talk pose', () => {
  for (const actor of day.actors) {
    for (const [first, count] of [actor.inbound, actor.outbound]) {
      if (!count) continue;
      assert.ok(count >= 2 && first >= 0 && (first + count) * 4 <= day.points.length);
      assert.equal(day.points[first * 4 + 3], 0);
      for (let i = first + 1; i < first + count; i++) assert.ok(day.points[i * 4 + 3] > day.points[(i-1) * 4 + 3]);
    }
    if (!actor.outbound[1]) continue;
    const end = (actor.inbound[0]+actor.inbound[1]-1)*4, start = actor.outbound[0]*4;
    assert.deepEqual(day.points.slice(end,end+3), day.points.slice(start,start+3));
    const sec = DAY_START + day.visits[actor.visits[0]*2] + actor.arrival;
    const before = {}, after = {};
    assert.ok(sampleActor(day,actor,sec-.001,before) && sampleActor(day,actor,sec+.001,after));
    assert.ok(after.talking && !before.talking);
    assert.ok(Math.hypot(before.x-after.x,before.y-after.y,before.z-after.z)<.003);
    assert.ok(Math.abs(Math.cos(before.yaw-after.yaw)-1)<.001);
  }
  assert.ok(day.poses.length === day.bones * day.clips.reduce((a,b) => a+b,0) * 12);
  for (const joint of day.joint) assert.ok(joint < day.bones);
});

test('the 3D crowd loads once, stops for a paused playhead and hides in indoor views or at night', async tcase => {
  const {CampusCrowd} = await import('../js/campus-crowd.js');
  const {PerspectiveCamera, Vector3} = await import('../vendor/three/three.module.js');
  const compressed = readFileSync(new URL('../models/crowd/campus-day-v1.bin.gz', import.meta.url));
  const fetch = tcase.mock.method(globalThis, 'fetch', async () => new Response(compressed));
  const original = globalThis.document;
  globalThis.document = {hidden:false};
  tcase.after(() => { if (original === undefined) delete globalThis.document; else globalThis.document = original; });
  let epoch = Date.parse('2026-12-07T08:36:03.450Z');
  const crowd = new CampusCrowd('Europe/Berlin','high',[],() => epoch);
  const camera = new PerspectiveCamera(65,1.4,.01,1000);
  camera.position.set(13,145,35);
  camera.lookAt(new Vector3(12,0,-70));
  camera.updateMatrixWorld();
  await crowd.load();
  assert.ok(crowd.update(0,true,camera,true));
  assert.ok(crowd.mesh.count > 70);
  const originalCount = crowd.mesh.count;
  const matrices = Array.from(crowd.mesh.instanceMatrix.array);
  const frames = Array.from(crowd.mesh.geometry.getAttribute('clipFrames').array);
  assert.equal(crowd.update(1000,true,camera,false),false);
  assert.ok(crowd.update(1100,false,camera,false));
  assert.equal(crowd.mesh.visible,false);
  epoch += 86400000;
  assert.ok(crowd.update(1200,true,camera,false));
  assert.equal(crowd.mesh.count,originalCount);
  assert.deepEqual(Array.from(crowd.mesh.instanceMatrix.array),matrices);
  assert.deepEqual(Array.from(crowd.mesh.geometry.getAttribute('clipFrames').array),frames);
  epoch = Date.parse('2026-12-08T18:00:00Z');
  assert.ok(crowd.update(1300,true,camera,false));
  assert.equal(crowd.mesh.visible,false);
  assert.equal(fetch.mock.callCount(),1);
});
