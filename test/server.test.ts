import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  comments,
  context,
  fakePosts,
  fakeReddit,
  flairs,
  resetFake,
} from './fakeDevvit';
import { api } from '../src/server/routes/api';
import { scheduler } from '../src/server/routes/scheduler';
import type {
  FireResponse,
  InitResponse,
  SubmitResponse,
} from '../src/shared/api';
import { MS_PER_DAY } from '../src/shared/day';
import { buildSpace, isUnique, trace } from '../src/shared/beam';
import {
  HOUSE_ID,
  borrowLamp,
  brightestKeeper,
  fireLamp,
  getPuzzle,
  getRun,
  guidedToday,
  housePorts,
} from '../src/server/core/store';
import {
  BORROW_CAP,
  FUEL,
  HOUSE_FUEL,
  HOUSE_LAMPS,
  HOUSE_NAME,
} from '../src/shared/puzzle';

const app = new Hono();
app.route('/api', api);
app.route('/internal/scheduler', scheduler);

// 2026-11-23 is a Monday (3 rocks); Tuesday has 4
const MONDAY = Math.floor(Date.UTC(2026, 10, 23) / MS_PER_DAY);

const setDay = (day: number) =>
  vi.setSystemTime(new Date(day * MS_PER_DAY + 3_600_000));
const as = (n: number | null) => {
  context.userId = n === null ? undefined : `t2_u${n}`;
  context.username = n === null ? undefined : `keeper${n}`;
};
const rollover = async () => {
  const r = await app.request('/internal/scheduler/daily-rollover', {
    method: 'POST',
    body: '{}',
  });
  expect(r.status).toBe(200);
};
const todaysPost = () => [...fakePosts.values()].at(-1)!;
const usePost = (p = todaysPost()) => {
  context.postId = p.id;
  context.postData = p.postData as Record<string, unknown>;
};
const init = async (): Promise<InitResponse> => {
  usePost();
  const r = await app.request('/api/init');
  expect(r.status).toBe(200);
  return (await r.json()) as InitResponse;
};
const post = async <T>(path: string, body: unknown) => {
  const r = await app.request(`/api/${path}`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  return {
    status: r.status,
    body: (await r.json()) as T & { message?: string },
  };
};
const fire = (port: number) => post<FireResponse>('fire', { port });
const borrow = (port: number) => post<FireResponse>('borrow', { port });
const submit = (buoys: number[], shots?: unknown) =>
  post<SubmitResponse>('submit', { buoys, ...(shots ? { shots } : {}) });

describe('Fogbound server', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    resetFake();
  });
  afterEach(() => vi.useRealTimers());

  it('posts a fair daily fog and never leaks the rocks', async () => {
    setDay(MONDAY);
    await rollover();
    await rollover(); // idempotent
    expect(fakePosts.size).toBe(1);
    expect(todaysPost().stickied).toBe(true);
    expect(todaysPost().title).toMatch(/^Fogbound #1 · Monday: 3 rocks/);
    expect(
      comments.some(
        (c) => c.distinguished && c.body.includes('3 rocks hide in the fog')
      )
    ).toBe(true);

    const puzzle = (await getPuzzle(MONDAY))!;
    expect(puzzle.rocks).toHaveLength(3);
    expect(isUnique(buildSpace(3), puzzle.rocks)).toBe(true);
    expect(puzzle.par).toBeGreaterThanOrEqual(4);

    as(1);
    const d = await init();
    expect(d.puzzle.k).toBe(3);
    expect(JSON.stringify(d)).not.toContain('rocks');
    expect(d.lamps).toHaveLength(32);
    // only the lighthouse's lamps are lit before anyone plays
    const lit = d.lamps.filter((l) => l.by !== null);
    expect(lit).toHaveLength(HOUSE_LAMPS);
    expect(lit.every((l) => l.by === HOUSE_NAME)).toBe(true);
    expect(d.result).toBeNull();
  }, 30_000);

  it('runs the lamp economy: fire, borrow, credit, burn out, caps', async () => {
    setDay(MONDAY + 1);
    await rollover();
    const puzzle = (await getPuzzle(MONDAY + 1))!;
    expect(puzzle.k).toBe(4);
    usePost();

    // keeper1 fires lamp 5 — outcome is server truth
    as(1);
    const f = await fire(5);
    expect(f.status).toBe(200);
    expect(f.body.shot.outcome).toBe(trace(5, puzzle.rocks));
    expect(f.body.lamp).toMatchObject({ by: 'keeper1', fuel: FUEL, fires: 1 });
    expect((await fire(5)).status).toBe(409); // same lamp twice
    expect((await borrow(5)).status).toBe(409); // own lamp

    // dark lamp can't be borrowed
    as(2);
    expect((await borrow(6)).status).toBe(409);

    // three keepers borrow lamp 5 and burn its oil
    for (const u of [2, 3, 4]) {
      as(u);
      const b = await borrow(5);
      expect(b.status).toBe(200);
      expect(b.body.shot).toMatchObject({
        borrowed: true,
        from: 'keeper1',
        outcome: trace(5, puzzle.rocks),
      });
    }
    as(5);
    const burnt = await borrow(5);
    expect(burnt.status).toBe(409);
    expect(burnt.body.message).toMatch(/burned out|dark/);

    // keeper5 relights it and takes over the credit
    const relit = await fire(5);
    expect(relit.body.lamp).toMatchObject({
      by: 'keeper5',
      fuel: FUEL,
      fires: 2,
      borrows: 3,
    });
    as(6);
    expect((await borrow(5)).body.shot.from).toBe('keeper5');

    // borrow cap
    as(1);
    for (const p of [10, 11, 12, 13]) await fire(p);
    as(7);
    for (let i = 0; i < BORROW_CAP; i++)
      expect((await borrow(10 + i)).status).toBe(200);
    const capped = await borrow(13);
    expect(capped.status).toBe(409);
    expect(capped.body.message).toMatch(/only borrow/);

    // keeper1 finishes perfectly: 5 fires = 5 points; credit counted
    as(1);
    const r = await submit(puzzle.rocks);
    expect(r.status).toBe(200);
    expect(r.body.result.wrong).toBe(0);
    expect(r.body.result.scoreHalf).toBe(10);
    expect(r.body.result.guidedToday).toBe(3 + BORROW_CAP); // 3 on lamp 5 + keeper7's three
    expect(r.body.me?.streak).toBe(1);
    expect(flairs.get('keeper1')).toMatch(/1-day streak · guided 6/);
    expect((await fire(20)).status).toBe(409); // done for the day

    // resubmitting can't overwrite
    const again = await submit([0, 1, 2, 3]);
    expect(again.body.result.wrong).toBe(0);
    expect(again.body.stats.players).toBe(1);

    // keeper7: 3 borrows = 1.5, one wrong buoy = +5
    as(7);
    const wrong = [
      ...puzzle.rocks.slice(0, 3),
      [...Array(64).keys()].find((c) => !puzzle.rocks.includes(c))!,
    ];
    const r7 = await submit(wrong);
    expect(r7.body.result.scoreHalf).toBe(3 + 10);
    expect(r7.body.result.stars).toBe(0);
    expect(r7.body.result.beatPct).toBe(0);
    expect(r7.body.result.buoyHeat[String(puzzle.rocks[0])]).toBe(2);

    // init after playing restores the result and the run
    as(1);
    const back = await init();
    expect(back.result?.rocks).toEqual(puzzle.rocks);
    expect(back.run.shots.map((s) => s.port)).toEqual([5, 10, 11, 12, 13]);

    // next day: results comment credits the brightest keeper
    const prevPost = todaysPost();
    setDay(MONDAY + 2);
    await rollover();
    expect(prevPost.stickied).toBe(false);
    const res = comments.find(
      (c) => c.postId === prevPost.id && c.body.includes('fog lifted')
    );
    expect(res?.body).toContain('u/keeper1');
    as(1);
    const d3 = await init();
    expect(d3.number).toBe(2);
    expect(d3.recap).toMatchObject({
      players: 2,
      perfect: 1,
      brightest: { name: 'keeper1', guided: 6 },
    });
    expect(d3.me?.guided).toBe(6);
  }, 60_000);

  it('keeps the lamp economy exact when requests race', async () => {
    // Every fake Redis call is atomic and yields, like real Redis, so
    // Promise.all interleaves these requests step by step.
    setDay(MONDAY + 1);
    await rollover();
    const day = MONDAY + 1;
    const puzzle = (await getPuzzle(day))!;
    const out = (p: number) => trace(p, puzzle.rocks);
    const settle = (ps: Promise<unknown>[]) => Promise.allSettled(ps);
    const ok = (r: PromiseSettledResult<unknown>[]) =>
      r.filter((x) => x.status === 'fulfilled').length;

    await fireLamp(day, 't2_owner', 'owner', 5, out(5));

    // 8 keepers grab the same lamp at once: only FUEL of them get it
    const grab = await settle(
      [...Array(8).keys()].map((i) => borrowLamp(day, `t2_race${i}`, 5, out(5)))
    );
    expect(ok(grab)).toBe(FUEL);
    expect(await guidedToday(day, 't2_owner')).toBe(FUEL);

    // one keeper borrows 6 lamps at once: the daily cap still holds
    for (const p of [20, 21, 22, 23, 24, 25])
      await fireLamp(day, 't2_owner', 'owner', p, out(p));
    const spree = await settle(
      [20, 21, 22, 23, 24, 25].map((p) =>
        borrowLamp(day, 't2_greedy', p, out(p))
      )
    );
    expect(ok(spree)).toBe(BORROW_CAP);
    const run = await getRun(day, 't2_greedy');
    expect(run.borrows).toBe(BORROW_CAP);
    expect(run.shots).toHaveLength(BORROW_CAP); // no ghost shots from rollbacks

    // the same lamp fired twice at once by one keeper counts once
    const twice = await settle([
      fireLamp(day, 't2_double', 'double', 30, out(30)),
      fireLamp(day, 't2_double', 'double', 30, out(30)),
    ]);
    expect(ok(twice)).toBe(1);
    expect((await getRun(day, 't2_double')).shots).toHaveLength(1);
  });

  it('lights two lighthouse lamps so nobody starts alone, crediting no one', async () => {
    setDay(MONDAY + 1);
    await rollover();
    const day = MONDAY + 1;
    const puzzle = (await getPuzzle(day))!;
    const [a, b] = housePorts(puzzle) as [number, number];
    expect(a).not.toBe(b);
    expect(Math.floor(a / 8)).not.toBe(Math.floor(b / 8)); // two different shores

    as(1);
    const first = await init();
    const houseLit = first.lamps
      .filter((l) => l.by === HOUSE_NAME)
      .map((l) => l.port);
    expect(houseLit.sort()).toEqual([a, b].sort());

    // the first keeper of the day can borrow straight away, for half price
    const r = await borrow(a);
    expect(r.status).toBe(200);
    expect(r.body.shot).toMatchObject({ borrowed: true, from: HOUSE_NAME });

    // nobody is credited, so the lighthouse never becomes the brightest lamp
    expect(await guidedToday(day, HOUSE_ID)).toBe(0);
    expect(await brightestKeeper(day)).toBeNull();

    // more oil than a keeper's lamp: many players can lean on it
    for (let u = 2; u <= 6; u++) {
      as(u);
      expect((await borrow(a)).status).toBe(200);
    }

    // a keeper who fires a lighthouse lamp takes it over and earns its credit
    as(7);
    expect((await fire(b)).status).toBe(200);
    as(8);
    expect((await borrow(b)).status).toBe(200);
    expect(await guidedToday(day, 't2_u7')).toBe(1);

    // visiting again never relights or resets anything
    as(9);
    const again = await init();
    expect(again.lamps[b]!.by).toBe('keeper7');
    expect(again.lamps[a]!.fuel).toBe(HOUSE_FUEL - 6);
  });

  it('logged-out and archive play is practice: stateless and unranked', async () => {
    setDay(MONDAY + 1);
    await rollover();
    const puzzle = (await getPuzzle(MONDAY + 1))!;
    usePost();
    as(null);
    const f = await fire(3);
    expect(f.status).toBe(200);
    expect(f.body.shot.outcome).toBe(trace(3, puzzle.rocks));
    expect((await borrow(3)).status).toBe(409);
    // logged out on today's post: beams are fine, but charting would leak the rocks
    const leak = await submit(puzzle.rocks, [{ port: 3, borrowed: false }]);
    expect(leak.status).toBe(409);
    expect(leak.body.message).toMatch(/Log in/);
    expect(JSON.stringify(leak.body)).not.toContain('"rocks"');

    const old = todaysPost();
    setDay(MONDAY + 2);
    await rollover();
    usePost(old);
    // yesterday's fog is free practice, even logged out, and shows the answer
    const lo = await submit(puzzle.rocks, [{ port: 3, borrowed: false }]);
    expect(lo.body.result.ranked).toBe(false);
    expect(lo.body.result.scoreHalf).toBe(2);
    expect(lo.body.stats.players).toBe(0);
    as(9);
    const a = await app.request('/api/init');
    const ab = (await a.json()) as InitResponse;
    expect(ab.isToday).toBe(false);
    const af = await fire(7);
    expect(af.body.lamp.by).toBeNull();
    expect(
      (await submit(puzzle.rocks, [{ port: 7, borrowed: false }])).body.result
        .ranked
    ).toBe(false);
  }, 60_000);

  it('rejects malformed requests', async () => {
    setDay(MONDAY + 1);
    await rollover();
    usePost();
    as(1);
    expect((await fire(99)).status).toBe(409);
    expect((await post('fire', { port: 'x' })).status).toBe(409);
    expect((await submit([1, 1, 2, 3])).status).toBe(409);
    expect((await submit([1, 2, 3])).status).toBe(409);
    expect((await submit([1, 2, 3, 4])).status).toBe(409); // no lamps lit yet
  }, 30_000);
});

describe('beam log', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    resetFake();
  });
  afterEach(() => vi.useRealTimers());

  it('grades every beam and reveals the expert line only after charting', async () => {
    setDay(MONDAY + 1);
    await rollover();
    const puzzle = (await getPuzzle(MONDAY + 1))!;
    usePost();
    as(1);
    const before = await init();
    expect(JSON.stringify(before)).not.toContain('line');
    for (const p of [0, 9, 17]) await fire(p);
    const r = await submit(puzzle.rocks);
    const notes = r.body.result.notes;
    expect(notes).toHaveLength(3);
    expect(notes[0]!.before).toBe(635376);
    expect(notes[1]!.before).toBe(notes[0]!.after);
    expect(notes.every((n) => n.skill >= 0 && n.skill <= 100)).toBe(true);
    expect(r.body.result.expertLine.length).toBe(puzzle.par);
  }, 30_000);
});

describe('sharing', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    resetFake();
  });
  afterEach(() => vi.useRealTimers());

  it('names the player when Reddit posts the result as the app', async () => {
    setDay(MONDAY + 1);
    await rollover();
    const puzzle = (await getPuzzle(MONDAY + 1))!;
    usePost();
    for (const [n, asApp] of [
      [1, false],
      [2, true],
    ] as const) {
      as(n);
      fakeReddit.userActionsAsApp = asApp;
      await fire(0);
      await submit(puzzle.rocks);
      const r = await post<{ posted: boolean; text: string }>('share', {});
      expect(r.body.posted).toBe(true);
      const c = comments.at(-1)!;
      expect(c.body.includes(puzzle.rocks.join(','))).toBe(false);
      if (asApp) expect(c.body.startsWith(`**u/keeper${n}** · `)).toBe(true);
      else expect(c.author).toBe(`keeper${n}`);
    }
  }, 30_000);
});

describe('practice fogs', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    resetFake();
  });
  afterEach(() => vi.useRealTimers());

  it('serves fresh unique fogs without touching the daily game', async () => {
    setDay(MONDAY + 1);
    await rollover();
    usePost();
    as(1);
    const r = await app.request('/api/practice');
    const p = (await r.json()) as {
      k: number;
      par: number;
      rocks: number[];
      line: number[];
    };
    expect(p.k).toBe(4);
    expect(isUnique(buildSpace(4), p.rocks)).toBe(true);
    expect(p.line).toHaveLength(p.par);
    const again = (await (await app.request('/api/practice')).json()) as {
      rocks: number[];
    };
    expect(again.rocks).not.toEqual(p.rocks);
    const d = await init();
    expect(d.stats.players).toBe(0);
    expect(d.run.shots).toHaveLength(0);
  }, 30_000);

  it('grades a finished practice fog and rejects junk', async () => {
    setDay(MONDAY + 1);
    await rollover();
    usePost();
    as(1);
    const post = (body: unknown) =>
      app.request('/api/practice/log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    const p = (await (await app.request('/api/practice')).json()) as {
      rocks: number[];
      line: number[];
    };
    const r = await post({ rocks: p.rocks, ports: p.line });
    expect(r.status).toBe(200);
    const log = (await r.json()) as {
      notes: { after: number; skill: number }[];
    };
    expect(log.notes).toHaveLength(p.line.length);
    expect(log.notes.at(-1)!.after).toBe(1);
    for (const bad of [
      {},
      { rocks: [1, 1, 2, 3], ports: [0] },
      { rocks: p.rocks, ports: [] },
      { rocks: p.rocks, ports: [0, 0] },
      { rocks: p.rocks, ports: [99] },
      { rocks: [1, 2], ports: [0] },
    ])
      expect((await post(bad)).status).toBe(400);
  }, 30_000);
});
