// Fixed local-clock replay. A route point is X, Y, Z and cumulative distance
// in centimetres. A visit is an entry time and a conversation duration in seconds.
export const DAY_START = 7.5 * 3600;
export const DAY_END = 19 * 3600;

export class CampusClock {
  constructor(timeZone) {
    this.format = new Intl.DateTimeFormat('en-GB', {timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
  }

  seconds(epoch) {
    const minute = Math.floor(epoch / 60000);
    if (minute !== this.minute) {
      const wall = this.format.formatToParts(minute * 60000);
      const value = type => Number(wall.find(part => part.type === type).value);
      this.base = value('hour') * 3600 + value('minute') * 60;
      this.minute = minute;
    }
    return this.base + (epoch - minute * 60000) / 1000;
  }
}

export function readCampusDay(buffer) {
  const size = new DataView(buffer);
  if (size.getUint32(0) !== 0x53465031) throw new Error('Unrecognized campus crowd file');
  const bytes = size.getUint32(4, true);
  const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 8, bytes)));
  if (![1, 2].includes(meta.version) || meta.start !== DAY_START || meta.end !== DAY_END) throw new Error('Unexpected crowd timetable');
  const types = {position: Int16Array, normal: Int8Array, joint: Uint8Array, material: Uint8Array,
    weight: Uint16Array, uv: Uint16Array, index: Uint16Array, poses: Int16Array, points: Int16Array, visits: Uint16Array};
  const day = {...meta};
  for (const [name, Type] of Object.entries(types)) {
    if (!meta.sections[name]) continue;
    const [offset, count] = meta.sections[name];
    day[name] = new Type(buffer, 8 + bytes + offset, count);
  }
  for (const actor of day.actors) {
    actor.arrival = routeLength(day.points, actor.inbound) / actor.speed;
    actor.departure = routeLength(day.points, actor.outbound) / actor.speed;
  }
  return day;
}

function routeLength(points, [first, count]) {
  return count ? points[(first + count - 1) * 4 + 3] * .01 : 0;
}

function lastAtMost(first, count, value, data, stride, key) {
  let lo = first, hi = first + count;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (data[mid * stride + key] <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

function routePose(points, [first, count], metres, out) {
  const distance = Math.max(0, metres * 100);
  const seg = Math.max(first, Math.min(first + count - 2, lastAtMost(first, count, distance, points, 4, 3)));
  const a = seg * 4, b = a + 4;
  const u = Math.max(0, Math.min(1, (distance - points[a + 3]) / (points[b + 3] - points[a + 3])));
  const dx = points[b] - points[a], dz = points[b + 2] - points[a + 2];
  out.x = (points[a] + dx * u) * .01;
  out.y = (points[a + 1] + (points[b + 1] - points[a + 1]) * u) * .01;
  out.z = (points[a + 2] + dz * u) * .01;
  out.yaw = Math.atan2(dx, dz);
}

function clip(out, first, count, cycles) {
  const frame = (cycles - Math.floor(cycles)) * count;
  const index = Math.floor(frame);
  out.frameA = first + index;
  out.frameB = first + (index + 1) % count;
  out.mix = frame - index;
}

function turn(from, to, t) {
  const weight = t * t * (3 - 2 * t);
  return from + Math.atan2(Math.sin(to - from), Math.cos(to - from)) * weight;
}

// Mutate one scratch pose so seeking, reverse scrubbing and live playback all
// sample exactly the same state without a simulation or per-frame allocations.
export function sampleActor(day, actor, second, out) {
  const local = second - DAY_START;
  const [first, count] = actor.visits;
  const visit = lastAtMost(first, count, local, day.visits, 2, 0);
  if (visit < first) return false;
  const elapsed = local - day.visits[visit * 2];
  const dwell = day.visits[visit * 2 + 1], leave = actor.arrival + dwell;
  if (elapsed >= leave + actor.departure) return false;
  const [walk, talk] = day.clips;
  const scale = actor.scale, stride = (day.stride ?? .868) * scale;
  const talkRate = day.clipSeconds ? 1 / day.clipSeconds[1] : .46 + actor.phase * .08;
  const talkCycles = actor.phase + Math.max(0, elapsed - actor.arrival) * talkRate;
  const outgoing = elapsed >= leave;
  out.talking = elapsed >= actor.arrival && !outgoing;
  if (out.talking) {
    const last = (actor.inbound[0] + actor.inbound[1] - 1) * 4;
    out.x = day.points[last] * .01;
    out.y = day.points[last + 1] * .01;
    out.z = day.points[last + 2] * .01;
    out.yaw = actor.face;
    clip(out, walk, talk, talkCycles);
    return true;
  }
  const time = outgoing ? elapsed - leave : elapsed;
  const metres = time * actor.speed;
  routePose(day.points, outgoing ? actor.outbound : actor.inbound, metres, out);
  clip(out, 0, walk, actor.phase + metres / stride);
  if (dwell) {
    // Turn toward the circle on arrival, then turn into the departing path.
    const blend = .45;
    if (!outgoing && actor.arrival - elapsed < blend) {
      const f = 1 - (actor.arrival - elapsed) / blend;
      out.yaw = turn(out.yaw, actor.face, f);
      out.frameB = walk + Math.floor((actor.phase % 1) * talk);
      out.mix = f;
    } else if (outgoing && time < blend) {
      out.yaw = turn(actor.face, out.yaw, time / blend);
      const endCycle = actor.phase + dwell * talkRate;
      out.frameA = walk + Math.floor((endCycle % 1) * talk);
      out.mix = time / blend;
    }
  }
  return true;
}
