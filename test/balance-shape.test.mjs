/**
 * host 半余额适配器的回归测试 —— 用厂商**真实返回**（2026-12-08 实测）钉住 shape。
 *
 * 钉住的坑：智谱套餐改成按积分计量（CREDIT_LIMIT）、重置时间改成驼峰 nextResetTime，旧 shape 只认
 * TOKENS_LIMIT，整条 limits 被跳过 → 卡片上一个数都不显示；MiniMax 对「没有生效中的套餐」回
 * base_resp.status_code=2062，旧 shape 把它折叠成 ok + 空列表，而不是带原因的 unavailable。
 * 顺带钉住：国内 / 国际站按 baseURL 选，而不是按 provider 名猜。
 *
 * 走真实路由（GET /api/dsh-llm-hub/pi-ai/balance），fetch 用桩替换；凭据经 process.env 解析。
 *
 * @module dsh-llm-hub/test/balance-shape
 */

import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

const BALANCE_PATH = '/api/dsh-llm-hub/pi-ai/balance'
const KEYS = ['GLM_API_KEY', 'MINIMAX_API_KEY']

const PROVIDERS = {
	glm: { displayName: 'glm', apiKeyEnv: 'GLM_API_KEY', api: 'anthropic-messages', baseURL: 'https://open.bigmodel.cn/api/anthropic', models: [] },
	'minimax-m-plan-cn': { displayName: 'MiniMax', apiKeyEnv: 'MINIMAX_API_KEY', api: 'openai-completions', baseURL: 'https://api.minimax.cn/v1', models: [] }
}

/** 2026-12-08 智谱 coding plan（pro）的真实返回：两条 CREDIT_LIMIT，nextResetTime 为毫秒。 */
const ZHIPU_CREDIT = {
	code: 200, msg: '操作成功', success: true,
	data: {
		limits: [
			{ type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 12000, currentValue: 4028, remaining: 7971, percentage: 33, nextResetTime: 1796750653377 },
			{ type: 'CREDIT_LIMIT', unit: 6, number: 1, usage: 60000, currentValue: 36322, remaining: 23677, percentage: 60, nextResetTime: 1796872701983 }
		],
		level: 'pro'
	}
}

/** 2026-12-08 MiniMax M Plan（国内）这把 key 的真实返回：没有生效中的 token plan。 */
const MINIMAX_NO_PLAN = { model_remains: null, base_resp: { status_code: 2062, status_msg: 'no active token plan subscription' } }

const hhmm = (ms) => {
	const d = new Date(ms)
	return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function createHost(providers) {
	const sections = { 'llm-pi-ai': { providers } }
	const routes = new Map()
	const ctx = {
		llm: { listProviders: () => [], registerModelDiscovery: () => () => {} },
		webServer: { register: (route) => { routes.set(route.path, route.handler); return () => routes.delete(route.path) } },
		logger: { warn: () => {}, info: () => {} },
		inject: () => {},
		get: (name) => {
			if (name === 'settings') return { describe: () => Object.entries(sections).map(([ns, value]) => ({ ns, value })), get: (ns) => sections[ns] }
			if (name === 'llm') return ctx.llm
			return undefined
		},
		on: () => () => {},
		emit: () => {},
		effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} }
	}
	const config = { routing: { get: () => undefined }, warning: { get: () => undefined }, aliases: { get: () => undefined }, hooks: { get: () => undefined } }
	return { ctx, config, routes }
}

async function balance(provider, reply, providers = PROVIDERS) {
	const mod = await import('../lib/index.js')
	const host = createHost(providers)
	mod.apply(host.ctx, host.config)
	const handler = host.routes.get(BALANCE_PATH)
	assert.ok(handler, `路由未注册: ${BALANCE_PATH}`)
	const calls = []
	globalThis.fetch = async (url, init) => {
		calls.push({ url: String(url), auth: init?.headers?.authorization })
		return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } })
	}
	let body = ''
	await handler({ method: 'GET', url: `${BALANCE_PATH}?provider=${encodeURIComponent(provider)}`, headers: {} }, {
		writeHead: () => {},
		end: (payload) => { body = payload ?? '' }
	})
	return { payload: JSON.parse(body), calls }
}

afterEach(() => {
	delete globalThis.fetch
	for (const key of KEYS) delete process.env[key]
})

test('智谱 CREDIT_LIMIT：两条都映射成 5h / week，带上 nextResetTime 与积分用量明细', async () => {
	process.env.GLM_API_KEY = 'test-glm-key'
	const { payload, calls } = await balance('glm', ZHIPU_CREDIT)
	assert.deepEqual(calls, [{ url: 'https://open.bigmodel.cn/api/monitor/usage/quota/limit', auth: 'test-glm-key' }], '按 baseURL 选国内站，裸 key 鉴权')
	assert.equal(payload.ok, true)
	assert.equal(payload.kind, 'quota')
	assert.equal(payload.adapter, 'zhipu')
	assert.equal(payload.meaning, 'used')
	assert.equal(payload.level, 'pro')
	assert.deepEqual(payload.items, [
		{ label: '5h', percent: 33, resetsAt: hhmm(1796750653377), detail: '4028/12000' },
		{ label: 'week', percent: 60, resetsAt: hhmm(1796872701983), detail: '36322/60000' }
	])
})

test('智谱旧形状（TOKENS_LIMIT + next_reset_time 秒）仍然认，不被新适配挤掉', async () => {
	process.env.GLM_API_KEY = 'test-glm-key'
	const { payload } = await balance('glm', { code: 200, data: { limits: [
		{ type: 'TOKENS_LIMIT', unit: 3, percentage: 10, next_reset_time: 1796750653 },
		{ type: 'TIME_LIMIT', percentage: 5 },
		{ type: 'MYSTERY_LIMIT', unit: 3, percentage: 99 }
	] } })
	assert.deepEqual(payload.items, [
		{ label: '5h', percent: 10, resetsAt: hhmm(1796750653000) },
		{ label: 'tools', percent: 5 }
	], '不认识的类型跳过；没有用量 / 重置字段就没有 detail / resetsAt（JSON 里 undefined 键会落掉）')
})

test('智谱：没配 baseURL 时才按 provider 名猜站；叫 "glm" 的会落到国际站，这是既有行为', async () => {
	process.env.GLM_API_KEY = 'test-glm-key'
	const { calls } = await balance('glm', ZHIPU_CREDIT, { glm: { ...PROVIDERS.glm, baseURL: undefined } })
	assert.equal(calls[0].url, 'https://api.z.ai/api/monitor/usage/quota/limit')
	const cn = await balance('zhipu-cn', ZHIPU_CREDIT, { 'zhipu-cn': { ...PROVIDERS.glm, baseURL: undefined } })
	assert.equal(cn.calls[0].url, 'https://open.bigmodel.cn/api/monitor/usage/quota/limit')
})

test('MiniMax base_resp.status_code≠0：归为带原因的 unavailable，且不标 definitive（可能仍按量付费）', async () => {
	process.env.MINIMAX_API_KEY = 'test-mm-key'
	const { payload, calls } = await balance('minimax-m-plan-cn', MINIMAX_NO_PLAN)
	assert.deepEqual(calls, [{ url: 'https://api.minimax.cn/v1/token_plan/remains', auth: 'Bearer test-mm-key' }])
	assert.deepEqual(payload, {
		ok: true, provider: 'minimax-m-plan-cn', kind: 'plan', available: false,
		reason: 'no active token plan subscription', definitive: false
	})
})

test('MiniMax 正常有套餐：model_remains 行照常映射，weeklyPercent 透出', async () => {
	process.env.MINIMAX_API_KEY = 'test-mm-key'
	const { payload } = await balance('minimax-m-plan-cn', { base_resp: { status_code: 0 }, model_remains: [
		{ model_name: 'MiniMax-M2', current_interval_remaining_percent: 80, current_weekly_remaining_percent: 55, current_interval_end_time: 1796750653 }
	] })
	assert.equal(payload.available, undefined)
	assert.deepEqual(payload.items, [{ label: 'MiniMax-M2', percent: 80, weeklyPercent: 55, resetsAt: hhmm(1796750653000) }])
})
