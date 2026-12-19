import { afterEach, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import service from '../src/service/analysis-service';

vi.mock('../src/const/entity-const', () => ({ emailConst: { type: { RECEIVE: 0 } } }));

function fixture(analysis_cache) {
	const sqlite = new DatabaseSync(':memory:');
	sqlite.exec(`
		CREATE TABLE user (is_del, create_time);
		CREATE TABLE account (is_del);
		CREATE TABLE email (name, type, is_del, create_time);
		INSERT INTO user VALUES (0, datetime('now','-1 day'));
		INSERT INTO account VALUES (1);
		INSERT INTO email VALUES ('A',0,0,datetime('now','-1 day')),('B',1,1,datetime('now','-2 days'));
	`);
	const db = {
		prepare: vi.fn(sql => {
			const stmt = sqlite.prepare(sql);
			return {
				all: async () => ({ results: stmt.all() }),
				bind: (...params) => ({ raw: async () => stmt.all(...params).map(Object.values) })
			};
		})
	};
	const data = new Map();
	const kv = {
		today: '5',
		expire: () => data.clear(),
		get: async key => key.startsWith('send_day_count:') ? kv.today : data.get(key),
		put: vi.fn(async (key, raw) => data.set(key, JSON.parse(raw)))
	};
	return { env: { db, kv, analysis_cache }, sqlite };
}

afterEach(() => vi.useRealTimers());

it('shares totals globally and daily charts across equivalent offsets; keeps today’s send count live', async () => {
	const c = fixture('false');
	const { db, kv } = c.env;
	const first = await service.echarts(c, { timeZone: 'Asia/Shanghai' });
	expect(db.prepare).toHaveBeenCalledTimes(5);
	expect(first.numberCount).toMatchObject({ receiveTotal: 1, delSendTotal: 1, delAccountTotal: 1, userTotal: 1 });
	expect(first.receiveRatio.nameRatio).toEqual([{ name: 'A', total: 1 }]);
	expect(first.userDayCount).toHaveLength(15);
	expect(first.userDayCount.at(-1).total).toBe(1);
	expect(first.emailDayCount.receiveDayCount.at(-1).total).toBe(1);
	expect(first.emailDayCount.sendDayCount.at(-2).total).toBe(1);
	expect(first.emailDayCount.sendDayCount.at(-1).total).toBe(0);
	expect(first.daySendTotal).toBe(5);
	kv.today = '6';
	expect(await service.echarts(c, { timeZone: 'Asia/Singapore' })).toEqual({ ...first, daySendTotal: 6 });
	expect(db.prepare).toHaveBeenCalledTimes(5);
	await service.echarts(c, { timeZone: 'Asia/Kathmandu' });
	expect(db.prepare).toHaveBeenCalledTimes(8);
	expect(kv.put.mock.calls.map(args => args[2].expirationTtl)).toEqual([21600, 21600, 21600]);
	kv.expire();
	c.sqlite.exec("INSERT INTO email VALUES ('C',0,0,datetime('now'))");
	const updated = await service.echarts(c, { timeZone: 'Asia/Shanghai' });
	expect(updated.numberCount.receiveTotal).toBe(2);
	expect(db.prepare).toHaveBeenCalledTimes(13);
	c.sqlite.close();
});

it('switches day cache at local midnight without repeating global scans', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-01-31T15:59:59Z'));
	const c = fixture(true);
	const zone = { timeZone: 'Asia/Shanghai' };
	const first = await service.echarts(c, zone);
	expect(first.userDayCount.at(-1).date).toBe('2026-01-30');
	vi.setSystemTime(new Date('2026-01-31T16:00:00Z'));
	const second = await service.echarts(c, zone);
	expect(second.userDayCount.at(-1).date).toBe('2026-01-31');
	expect(c.env.db.prepare).toHaveBeenCalledTimes(8);
	expect(c.env.kv.put.mock.calls[0][2].expirationTtl).toBe(43200);
	c.sqlite.close();
});
