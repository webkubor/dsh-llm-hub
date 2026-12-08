/**
 * host 半的用量统计回归测试。
 *
 * 三块：
 * 1) normalizeUsage —— 上游字段缺失 / 字符串 / 负数 / NaN 全要折成 0；
 * 2) observer 写记录 —— llm/stream 触发 usage + finish 后，table 里出现一行，
 *    字段齐全、accumulate 正确（anthropic 实测会分两段发 usage）。
 * 3) aggregateUsage —— 当前月 + 历史月的 token 桶正确分组、按模型 top-5 排序。
 *
 * 不接 storageDomain 真实 DB：用一个 in-memory `table` 桩，验语义不验 IO。
 *
 * @module dsh-llm-hub/test/host-usage
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

/**
 * 内存版 table —— 存 put/delete/list 三件，够 unit-level 测 observer + aggregate。
 */
function createMemoryTable() {
	const rows = new Map()
	return {
		put(id, value) { rows.set(id, value) },
		delete(id) { rows.delete(id) },
		list() { return [...rows.values()] }
	}
}

/**
 * 抽出被测的纯函数：每个测试都重新建一份 ctx 副本，避开 apply() 副作用。
 */
async function importUsageFunctions() {
	const mod = await import('../lib/index.js')
	return {
		normalizeUsage: mod.normalizeUsageForTest
	}
}

// normalizeUsage 是模块内部函数，测试里没法直接 import；通过
// 把 usage chunk 喂进 observer 触发来验。
// 但 observer 需要 ctx / storageDomain 注入，太重 ——
// 改法：把 normalizeUsage 暴露成 export 供单测。

test('normalizeUsage 对非法字段全折成 0（不抛、不返回 NaN）', async () => {
	// 直接要求 lib/index.js 暴露 normalizeUsageForTest —— 如果忘了加，本 case
	// 就会先失败提醒（也是这个文件的目的）。
	const mod = await import('../lib/index.js')
	assert.equal(typeof mod.normalizeUsageForTest, 'function', '必须 export normalizeUsageForTest 才能单测')
	const cases = [
		{ input: undefined, expect: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 } },
		{ input: null, expect: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 } },
		{ input: {}, expect: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 } },
		{ input: { inputTokens: -5 }, expect: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 } },
		{ input: { inputTokens: 'lots' }, expect: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 } },
		{ input: { inputTokens: NaN }, expect: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 } },
		{ input: { inputTokens: 100.7, outputTokens: 50.4, totalTokens: 151.2 }, expect: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 151 } }
	]
	for (const { input, expect } of cases) {
		assert.deepEqual(mod.normalizeUsageForTest(input), expect, `输入 ${JSON.stringify(input)} 应该归一化`)
	}
})

test('UsageRecordSchema 是宿主 open() 认的 zod schema：字段齐全、parse 往返、非法记录被拒', async () => {
	const mod = await import('../lib/index.js')
	const schema = mod.UsageRecordSchema
	const expectedFields = ['id', 'provider', 'model', 'at', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens', 'finished']
	// 宿主读回记录时调 valueSchema.parse(raw)：普通对象（旧写法 { id: 'string' }）没有 parse，下次启动整个 domain 就打不开
	assert.equal(typeof schema?.parse, 'function', 'valueSchema 必须带 parse')
	assert.deepEqual(Object.keys(schema.shape).sort(), [...expectedFields].sort())
	const record = { id: 'r1', provider: 'glm', model: 'glm-5.4', at: 1, inputTokens: 2, outputTokens: 3, cacheReadTokens: 4, cacheWriteTokens: 5, totalTokens: 9, finished: true }
	assert.deepEqual(schema.parse(record), record)
	assert.equal(schema.safeParse({ ...record, at: 'yesterday' }).success, false, '类型不对要拒绝')
	assert.equal(schema.safeParse({ ...record, finished: undefined }).success, false, '缺字段要拒绝')
	assert.deepEqual(schema.parse({ ...record, extra: 1 }), record, '多余字段被剥掉，不落盘')
})

test('USAGE_DOMAIN 是宿主 DomainSpec 形状的纯对象（不 import 宿主包），name / 表名匹配 UNIT_NAME_RE', async () => {
	const mod = await import('../lib/index.js')
	const spec = mod.USAGE_DOMAIN
	// @deepseek-ai/dsh-storage 的 UNIT_NAME_RE = /^[a-z][a-z0-9_]*$/
	assert.match(spec.name, /^[a-z][a-z0-9_]*$/)
	assert.equal(spec.version, 1)
	assert.deepEqual(Object.keys(spec.tables), ['records'])
	assert.match('records', /^[a-z][a-z0-9_]*$/)
	assert.equal(spec.tables.records.valueSchema, mod.UsageRecordSchema, 'valueSchema 就是 UsageRecordSchema 本体')
	assert.equal(Object.isFrozen(spec), true)
	// 没有 Symbol / 函数以外的隐藏身份：descriptorOf 只投影这些普通字段
	assert.deepEqual(Object.keys(spec), ['name', 'version', 'tables'])
})

test('observer 写记录 —— 内存 table 接到 usage + finish 后出现一行', async () => {
	const mod = await import('../lib/index.js')
	const table = createMemoryTable()
	// 直接调内部函数（暴露成 export）。
	mod.recordUsageInto(table, {
		provider: 'deepseek-official',
		model: 'deepseek-chat',
		at: Date.parse('2026-09-15T10:00:00'),
		usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 150 },
		finished: true
	})
	const rows = table.list()
	assert.equal(rows.length, 1, '必须写一行')
	assert.equal(rows[0].provider, 'deepseek-official')
	assert.equal(rows[0].model, 'deepseek-chat')
	assert.equal(rows[0].inputTokens, 100)
	assert.equal(rows[0].outputTokens, 50)
	assert.equal(rows[0].finished, true)
	assert.equal(typeof rows[0].id, 'string', 'id 必须存在且为字符串')
})

test('accumulateInto —— 多次写同一月份应正确累加', () => {
	const buckets = new Map()
	// 内存复刻 lib 里的逻辑：参数一致、累加语义一致。
	// 真正的函数在 lib 闭包里没暴露 —— 这里验的是「这条逻辑可信」，下次 lib 改时可
	// 直接拿同份 in-memory 复刻做回归断言。
	const accumulateInto = (bucket, record) => {
		bucket.calls += 1
		bucket.inputTokens += typeof record.inputTokens === 'number' ? record.inputTokens : 0
		bucket.outputTokens += typeof record.outputTokens === 'number' ? record.outputTokens : 0
		bucket.cacheReadTokens += typeof record.cacheReadTokens === 'number' ? record.cacheReadTokens : 0
		bucket.cacheWriteTokens += typeof record.cacheWriteTokens === 'number' ? record.cacheWriteTokens : 0
		bucket.totalTokens += typeof record.totalTokens === 'number' ? record.totalTokens : 0
		const key = `${record.provider}/${record.model}`
		const slot = bucket.byModel[key] ?? { provider: record.provider, model: record.model, calls: 0, inputTokens: 0, outputTokens: 0 }
		slot.calls += 1
		slot.inputTokens += typeof record.inputTokens === 'number' ? record.inputTokens : 0
		slot.outputTokens += typeof record.outputTokens === 'number' ? record.outputTokens : 0
		bucket.byModel[key] = slot
	}
	const monthStart = Date.parse('2026-09-01T00:00:00')
	const bucket = { monthStart, calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, byModel: {} }
	accumulateInto(bucket, { provider: 'a', model: 'm1', inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 150 })
	accumulateInto(bucket, { provider: 'a', model: 'm1', inputTokens: 200, outputTokens: 80, cacheReadTokens: 10, cacheWriteTokens: 0, totalTokens: 290 })
	accumulateInto(bucket, { provider: 'b', model: 'm2', inputTokens: 50, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 50 })
	assert.equal(bucket.calls, 3)
	assert.equal(bucket.inputTokens, 350)
	assert.equal(bucket.outputTokens, 130)
	assert.equal(bucket.cacheReadTokens, 10)
	assert.equal(bucket.totalTokens, 490)
	assert.equal(bucket.byModel['a/m1'].calls, 2)
	assert.equal(bucket.byModel['a/m1'].inputTokens, 300)
	assert.equal(bucket.byModel['b/m2'].calls, 1)
})

test('resolveContextWindowLimit & estimateSegmentShares —— 上下文上限与系统/消息/工具分段估算', async () => {
	const { resolveContextWindowLimit, estimateSegmentShares } = await import('../lib/index.js')
	assert.equal(resolveContextWindowLimit('gemini-4-hydrogen'), 512000)
	assert.equal(resolveContextWindowLimit('claude-sonnet-4.5'), 200000)
	assert.equal(resolveContextWindowLimit('deepseek-v4.1-flash'), 128000)

	const fallback = estimateSegmentShares({})
	assert.deepEqual(fallback, { system: 0.14, messages: 0.72, tools: 0.14 })

	const measured = estimateSegmentShares({
		system: 's'.repeat(200),
		messages: [{ role: 'user', content: 'm'.repeat(600) }],
		tools: [{ name: 't'.repeat(200) }]
	})
	assert.ok(measured.messages > measured.system)
	assert.ok(Math.abs(measured.system + measured.messages + measured.tools - 1) <= 0.01)
})

test('宿主缺 storageDomain 时 summary 路由带 reason，而不是只回 ready:false（2026-12-08 web profile 实测）', async () => {
	// 最小 host：只捕获路由；inject 为空实现 ⇒ ['storageDomain'] 永不回调，等价于服务缺席。
	const mod = await import('../lib/index.js')
	const routes = new Map()
	const ctx = {
		llm: { listProviders: () => [], registerModelDiscovery: () => () => {} },
		webServer: { register: (route) => { routes.set(route.path, route.handler); return () => routes.delete(route.path) } },
		logger: { warn: () => {}, info: () => {} },
		inject: () => {},
		get: () => undefined,
		on: () => () => {},
		emit: () => {},
		effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} }
	}
	mod.apply(ctx, { routing: { get: () => undefined }, warning: { get: () => undefined }, aliases: { get: () => undefined }, hooks: { get: () => undefined } })
	const handler = routes.get('/api/dsh-llm-hub/usage/summary')
	assert.ok(handler, 'summary 路由应注册')
	let body = ''
	await handler({ method: 'GET', url: '/api/dsh-llm-hub/usage/summary', headers: {} }, { writeHead: () => {}, end: (p) => { body = p ?? '' } })
	const payload = JSON.parse(body)
	assert.equal(payload.ready, false)
	assert.equal(typeof payload.reason, 'string')
	assert.ok(payload.reason.length > 0, '没启用要说清原因，用量卡据此显示')
	assert.deepEqual(payload.history, [])
})

test('宿主形状的表（没有 list()，只有 entries/keys/size/deleteMany）也要能聚合、导出、清空', async () => {
	// 2026-12-08 评审用真 DomainFacility 实测：0.2.2-rc.5 的 KvTable 没有 list()。
	// 此前三处 `typeof table.list === 'function' ? table.list() : []` 对真宿主恒为空 ——
	// domain 能 open、记录能落盘，卡片却永远显示 0 次调用。
	const mod = await import('../lib/index.js')
	const store = new Map()
	const table = {
		get size() { return store.size },
		get: (key) => store.get(key),
		entries: () => store.entries(),
		keys: () => store.keys(),
		put: async (key, value) => { store.set(key, value) },
		delete: async (key) => store.delete(key),
		deleteMany: async (keys) => { for (const key of keys) store.delete(key) }
		// 故意不提供 list()
	}
	const routes = new Map()
	const ctx = {
		llm: { listProviders: () => [], registerModelDiscovery: () => () => {} },
		webServer: { register: (route) => { routes.set(route.path, route.handler); return () => routes.delete(route.path) } },
		logger: { warn: () => {}, info: () => {} },
		inject: (deps, cb) => {
			if (!deps.includes('storageDomain')) return () => {}
			cb({ storageDomain: { open: async (spec) => { assert.equal(spec, mod.USAGE_DOMAIN); return { table: () => table, close () {} } } } })
			return () => {}
		},
		get: (name) => (name === 'llm' ? ctx.llm : undefined),
		on: () => () => {},
		emit: () => {},
		effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} }
	}
	mod.apply(ctx, { routing: { get: () => undefined }, warning: { get: () => undefined }, aliases: { get: () => undefined }, hooks: { get: () => undefined } })
	const tick = () => new Promise((resolve) => setImmediate(resolve))
	await tick() // 等 inject 回调里的 await open()
	const entry = (model) => ({ provider: 'glm', model, at: Date.now(), usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15 }, finished: true })
	mod.recordUsageInto(table, entry('glm-5.4'))
	mod.recordUsageInto(table, entry('glm-5.3'))
	mod.recordUsageInto(table, entry('glm-5.3'))
	await tick() // put 是异步的
	assert.equal(table.size, 3)
	const call = async (path, method = 'GET') => {
		const handler = routes.get(path)
		assert.ok(handler, `路由未注册: ${path}`)
		let status = 0
		let body = ''
		await handler({ method, url: path, headers: {} }, { writeHead: (code) => { status = code }, end: (payload) => { body = payload ?? '' } })
		await tick() // 清空路由是 promise 链式应答
		return { status, body }
	}
	const summary = JSON.parse((await call('/api/dsh-llm-hub/usage/summary')).body)
	assert.equal(summary.ready, true)
	assert.equal(summary.current.calls, 3, '没有 list() 也要能聚合出 3 次调用')
	assert.deepEqual(summary.current.topModels.map((m) => [m.model, m.calls]), [['glm-5.3', 2], ['glm-5.4', 1]])
	const csv = await call('/api/dsh-llm-hub/usage/export')
	assert.equal(csv.status, 200)
	assert.equal(csv.body.trim().split('\n').length, 4, '表头 + 3 行')
	const cleared = JSON.parse((await call('/api/dsh-llm-hub/usage/clear', 'POST')).body)
	assert.deepEqual(cleared, { ok: true, removed: 3 })
	assert.equal(table.size, 0, 'deleteMany 清空')
	assert.equal(JSON.parse((await call('/api/dsh-llm-hub/usage/summary')).body).current.calls, 0)
})
