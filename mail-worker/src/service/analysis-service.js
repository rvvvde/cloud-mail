import analysisDao from '../dao/analysis-dao';
import orm from '../entity/orm';
import email from '../entity/email';
import { desc, count, eq, and, ne, isNotNull } from 'drizzle-orm';
import { emailConst } from '../const/entity-const';
import kvConst from '../const/kv-const';
import dayjs from 'dayjs';
import { toUtc } from '../utils/date-uitil';

// 旧版按时区永久保存整个面板。独立前缀也避免回滚时旧定时任务把新 key 当作时区。
const prefix = 'v2:' + kvConst.ANALYSIS_ECHARTS;

async function cached(c, key, load) {
	const value = await c.env.kv.get(key, { type: 'json' });
	if (value) return value;

	const data = await load();
	// 旧部署默认传入 false，仍需限制反复打开统计页产生的全表扫描。
	const hours = String(c.env.analysis_cache) === 'true' ? 12 : 6;
	try {
		await c.env.kv.put(key, JSON.stringify(data), { expirationTtl: hours * 3600 });
	} catch (error) {
		// 多个请求同时未命中时，KV 可能限制对同一键的写入。
		console.warn('Failed to cache analytics', error.message);
	}
	return data;
}

const analysisService = {
	async echarts(c, { timeZone = 'UTC' } = {}) {
		const localNow = toUtc().tz(timeZone || 'UTC');
		const today = localNow.format('YYYY-MM-DD');
		const diffHours = localNow.utcOffset() / 60;

		// 全站统计与时区无关。日统计 SQL 只依赖日期和时差，跨本地午夜自动换键。
		const [summary, days, daySendTotal] = await Promise.all([
			cached(c, prefix + 'summary', () => this.querySummary(c)),
			cached(c, prefix + 'days:' + today + ':' + diffHours, () => this.queryDays(c, today, diffHours)),
			c.env.kv.get(kvConst.SEND_DAY_COUNT + dayjs().format('YYYY-MM-DD'))
		]);

		return { ...summary, ...days, daySendTotal: Number(daySendTotal || 0) };
	},

	async querySummary(c) {
		const [numberCount, nameRatio] = await Promise.all([
			analysisDao.numberCount(c),
			orm(c)
				.select({ name: email.name, total: count() })
				.from(email)
				.where(and(eq(email.type, emailConst.type.RECEIVE), isNotNull(email.name), ne(email.name, 'noreply'), ne(email.name, '')))
				.groupBy(email.name)
				.orderBy(desc(count()))
				.limit(6)
		]);
		return { numberCount, receiveRatio: { nameRatio } };
	},

	async queryDays(c, today, diffHours) {
		const [users, received, sent] = await Promise.all([
			analysisDao.userDayCount(c, diffHours),
			analysisDao.receiveDayCount(c, diffHours),
			analysisDao.sendDayCount(c, diffHours)
		]);
		const start = toUtc(today).subtract(15, 'day');
		const dates = Array.from({ length: 15 }, (_, i) => start.add(i, 'day').format('YYYY-MM-DD'));
		const fill = rows => dates.map(date => ({ date, total: rows.find(row => row.date === date)?.total ?? 0 }));
		return {
			userDayCount: fill(users),
			emailDayCount: { receiveDayCount: fill(received), sendDayCount: fill(sent) }
		};
	}
};

export default analysisService;
