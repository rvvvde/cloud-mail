import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { dbInit } from '../src/init/init';
import emailService from '../src/service/email-service';
import publicService from '../src/service/public-service';
import attService from '../src/service/att-service';
import starService from '../src/service/star-service';
import permService from '../src/service/perm-service';

vi.mock('../src/service/user-service', () => ({ default: { initAdmin: vi.fn() } }));
vi.mock('../src/utils/forward-mime', () => ({ default: {} }));

// Exercise real Drizzle queries against the application's own schema, including indexes.
let sqlite, c, queries;
beforeEach(async () => {
	sqlite = new DatabaseSync(':memory:');
	queries = [];
	const db = {
		prepare(sql) {
			let args = [];
			return {
				bind(...values) { args = values; return this; },
				raw() {
					queries.push({ sql, args });
					const stmt = sqlite.prepare(sql);
					stmt.setReturnArrays(true);
					return stmt.all(...args);
				},
				run() {
					queries.push({ sql, args });
					return { results: sqlite.prepare(sql).all(...args) };
				}
			};
		},
		batch(statements) {
			sqlite.exec('BEGIN');
			try {
				const results = statements.map(stmt => stmt.run());
				sqlite.exec('COMMIT');
				return results;
			} catch (error) {
				sqlite.exec('ROLLBACK');
				throw error;
			}
		}
	};
	c = { env: { db } };
	await dbInit.init(c);
	await dbInit.readIndexes(c);
	sqlite.exec(`
		INSERT INTO user(email,password,salt) VALUES ('one@x','',''),('two@x','','');
		INSERT INTO account(email,user_id,is_del) VALUES ('one@x',1,0),('two@x',2,0),('closed@x',1,1);
		INSERT INTO email(user_id,account_id,subject,text,to_email,type,is_del,status) VALUES
			(1,1,'one','body 1','one@x',0,0,0),(1,1,'two','body 2','one@x',0,0,0),
			(1,1,'three','body 3','one@x',0,0,0),(2,2,'four','body 4','two@x',0,0,0),
			(1,3,'closed','closed','closed@x',0,0,0),(1,1,'deleted','deleted','one@x',0,1,0),
			(1,1,'sent','sent','two@x',1,0,1),(0,0,'processing','pending','u@x',0,1,6);
		INSERT INTO star(user_id,email_id) VALUES (1,3);
		INSERT INTO attachments(user_id,account_id,email_id,key) VALUES
			(1,1,3,'unique'),(1,1,3,'shared'),(2,2,4,'shared');
	`);
	queries.length = 0;
});
afterEach(() => { sqlite.close(); vi.restoreAllMocks(); });

const ids = response => response.list.map(item => item.emailId);
const page = { accountId: '1', allReceive: '0', size: '2', full: '1', skipTotal: '1' };

it('pages within the mailbox, preserves body, star and attachments, never counts in cursor mode', async () => {
	const first = await emailService.list(c, page, 1);
	expect(ids(first)).toEqual([3, 2]);
	expect(first).toMatchObject({ total: null, hasMore: true });
	expect(first.list[0]).toMatchObject({ text: 'body 3', listText: 'body 3', isStar: 1 });
	expect(first.list[0].attList).toHaveLength(2);
	const last = await emailService.list(c, { ...page, emailId: '2' }, 1);
	expect(ids(last)).toEqual([1]);
	expect(last.hasMore).toBe(false);
	expect(ids(await emailService.list(c, { ...page, allReceive: '1' }, 1))).toEqual([3, 2]);
	expect(ids(await emailService.list(c, { ...page, accountId: '2' }, 1))).toEqual([]);
	expect(ids(await emailService.list(c, { ...page, type: '1' }, 1))).toEqual([7]);
	const starred = await starService.list(c, page, 1);
	expect(starred.list[0]).toMatchObject({ listText: 'body 3', text: 'body 3' });
	expect(queries.some(q => /count\s*\(/i.test(q.sql))).toBe(false);
});

it('keeps legacy totals independent of cursor and respects admin filters and sort order', async () => {
	const brief = await emailService.list(c, { ...page, skipTotal: undefined, full: '0', emailId: '2' }, 1);
	expect(brief.total).toBe(3);
	expect(brief.list[0]).not.toHaveProperty('text');
	expect(brief.list[0]).not.toHaveProperty('content');
	const legacy = await emailService.allList(c, { userEmail: 'one@', type: 'receive', size: 2 });
	expect(legacy.total).toBe(5);
	queries.length = 0;
	const first = await emailService.allList(c, { ...page, type: 'all', timeSort: '1' });
	expect(ids(first)).toEqual([1, 2]);
	expect(first.hasMore).toBe(true);
	const last = await emailService.allList(c, { ...page, type: 'all', timeSort: '1', emailId: '5' });
	expect(ids(last)).toEqual([6, 7]);
	expect(last.hasMore).toBe(false);
	expect(ids(await emailService.allList(c, { ...page, type: 'delete' }))).toEqual([6]);
	expect(ids(await emailService.allList(c, { ...page, text: 'three', searchType: 'subject' }))).toEqual([3]);
	expect(queries.some(q => /count\s*\(/i.test(q.sql))).toBe(false);
});

it('resolves exact public addresses case-insensitively while retaining explicit wildcards', async () => {
	const rows = await publicService.emailList(c, { toEmail: 'ONE@X', type: '0', size: 2 });
	expect(rows.map(row => row.emailId)).toEqual([6, 3]);
	const { sql, args } = queries[0];
	expect(sqlite.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args)[0].detail).toContain('idx_email_to_email_nocase');
	expect(await publicService.emailList(c, { toEmail: '%@x' })).toHaveLength(8);
});

it('keeps shared attachments until their last reference and batches 100 IDs', async () => {
	const remove = vi.spyOn(attService, 'batchDelete').mockResolvedValue();
	await attService.removeByEmailIds(c, [3, 3, ...Array.from({ length: 99 }, (_, i) => i + 10)]);
	expect(remove).toHaveBeenCalledWith(c, ['unique']);
	expect(queries).toHaveLength(2);
	expect(sqlite.prepare('SELECT key FROM attachments').all()).toEqual([{ key: 'shared' }]);
	await attService.removeByEmailIds(c, [4]);
	expect(remove).toHaveBeenLastCalledWith(c, ['shared']);
});

it('only returns button permissions assigned to the current role', async () => {
	const keys = await permService.userPermKeys(c, 1);
	expect(keys).toContain('email:delete');
	expect(keys).not.toContain('all-email:query');
	expect(await permService.userPermKeys(c, 99)).toEqual([]);
});

it('upgrades a legacy mailbox without rewriting mail or enabling permanent deletion', async () => {
	sqlite.exec(`
		ALTER TABLE setting RENAME COLUMN auto_refresh TO auto_refresh_time;
		UPDATE setting SET auto_refresh_time=15, title='existing';
		ALTER TABLE setting DROP COLUMN sync_delete;
		ALTER TABLE setting DROP COLUMN no_recipient;
		ALTER TABLE setting DROP COLUMN notice_title;
		ALTER TABLE setting DROP COLUMN auto_clean_exclude;
		ALTER TABLE email DROP COLUMN unread;
		DROP INDEX idx_email_list_account;
		CREATE TRIGGER protect_mail BEFORE UPDATE ON email BEGIN SELECT RAISE(ABORT,'rewrote mail'); END;
	`);
	const snapshot = () => sqlite.prepare('SELECT email_id, subject, text, is_del FROM email ORDER BY email_id').all();
	const original = snapshot();
	await dbInit.init(c);
	await dbInit.init(c);
	expect(snapshot()).toEqual(original);
	expect(sqlite.prepare('SELECT * FROM setting').get()).toMatchObject({
		auto_refresh: 2, auto_refresh_time: 15, title: 'existing', sync_delete: 1,
		no_recipient: 0, auto_clean_exclude: '', notice_title: 'Cloud Mail'
	});
	expect(sqlite.prepare('SELECT DISTINCT unread FROM email').all()).toEqual([{ unread: 1 }]);
	queries.length = 0;
	const latest = await emailService.latest(c, { accountId: 1, allReceive: 0, emailId: 1 }, 1);
	expect(latest.map(row => row.emailId)).toEqual([3, 2]);
	const { sql, args } = queries[0];
	const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args);
	expect(plan.some(row => row.detail.includes('idx_email_list_account'))).toBe(true);
	expect(await emailService.latest(c, { accountId: 2, allReceive: 0, emailId: 0 }, 1)).toEqual([]);
	expect(await emailService.latest(c, { accountId: 1, allReceive: 1, emailId: 3 }, 1)).toEqual([]);
});
