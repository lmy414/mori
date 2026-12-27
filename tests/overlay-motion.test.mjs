import assert from 'node:assert/strict';
import test from 'node:test';
import { minimumJerk, planMotion } from '../adapters/shared/overlay-motion.js';

test('minimum jerk has clamped endpoints, a stationary start and end, and symmetric progress', () => {
  assert.equal(minimumJerk(-1), 0);
  assert.equal(minimumJerk(2), 1);
  assert.equal(minimumJerk(0.5), 0.5);
  assert.ok(minimumJerk(0.001) < 1e-7);
  assert.ok(1 - minimumJerk(0.999) < 1e-7);
  assert.ok(Math.abs(minimumJerk(0.25) + minimumJerk(0.75) - 1) < 1e-10);
});

test('overlay trajectory samples a shallow arc and stops exactly at the target', () => {
  const from = { x: 12, y: 30 }, to = { x: 312, y: 30 };
  const { points, duration } = planMotion(from, to, 24);
  assert.deepEqual(points[0], { ...from, tilt: 0, offset: 0 });
  assert.deepEqual(points.at(-1), { ...to, tilt: 0, offset: 1 });
  assert.ok(points.length >= 48 && points.length <= 60);
  const middle = points[Math.floor(points.length / 2)];
  assert.ok(middle.y > from.y && points.every(point => point.y - from.y <= 32));
  assert.ok(middle.tilt > points[1].tilt && Math.abs(points.at(-2).tilt) < 0.1);
  assert.ok(points.every((point, i) => i === 0 || point.x > points[i - 1].x));
  assert.ok(planMotion(from, to, 8).duration > duration);
  assert.equal(planMotion(from, from).duration, 0);
  assert.ok(planMotion(from, { x: 13, y: 30 }).duration >= 280);
  assert.equal(planMotion(from, { x: 4000, y: 1000 }, 1).duration, 520);
});

test('overlay movement accelerates from rest and decelerates over the longer part of the flight', () => {
  const { points, duration } = planMotion({ x: 12, y: 30 }, { x: 312, y: 30 });
  const speeds = points.slice(1).map((point, i) => {
    const previous = points[i];
    return Math.hypot(point.x - previous.x, point.y - previous.y) / ((point.offset - previous.offset) * duration);
  });
  const fastest = Math.max(...speeds), peak = speeds.indexOf(fastest);
  assert.ok(points[peak].offset >= .36 && points[peak].offset < .5);
  assert.ok(speeds[0] < fastest * .01 && speeds.at(-1) < speeds[0]);
  assert.ok(speeds.slice(1, peak + 1).every((speed, i) => speed > speeds[i]));
  assert.ok(speeds.slice(peak + 1).every((speed, i) => speed < speeds[peak + i]));
  assert.ok(speeds[Math.floor(speeds.length * .75)] > fastest * .25);
});

test('only two motion styles remain: full animation and a direct landing', () => {
  const from = { x: 20, y: 20 }, to = { x: 420, y: 360 };
  const smooth = planMotion(from, to);
  assert.ok(smooth.duration >= 280 && smooth.duration <= 520);
  assert.deepEqual(planMotion(from, to, undefined, 'off'), {
    duration: 0, points: [{ ...from, tilt: 0, offset: 0 }, { ...to, tilt: 0, offset: 1 }],
  });
  assert.equal(planMotion(from, to, undefined, 'reduced').duration, 0);
});

test('consecutive known clicks shorten the approach while preserving its destination and reduced motion', () => {
  const from = { x: 12, y: 30 }, to = { x: 312, y: 30 };
  const smooth = planMotion(from, to, 24);
  const continuous = planMotion(from, to, 24, 'smooth', true);
  assert.ok(continuous.duration >= 28 && continuous.duration <= 58);
  assert.ok(continuous.duration < smooth.duration / 2);
  assert.deepEqual(continuous.points.map(({ x, y }) => [x, y]), smooth.points.filter((_,i)=>i%4===0).map(({ x, y }) => [x, y]));
  assert.deepEqual(continuous.points.at(-1), smooth.points.at(-1));
  assert.equal(planMotion(from, to, 24, 'off', true).duration, 0);
  assert.equal(planMotion(from, from, 24, 'smooth', true).duration, 0);
});
