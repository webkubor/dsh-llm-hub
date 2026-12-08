/**
 * host 半「目录条目 → pi-ai models 条目」的回归测试。
 *
 * 钉住 2026-12-08 的坑：勾选保存只写 `{ id, name: id }`，网关给的 contextWindow 与能确定的 input 全丢，
 * pi-ai 把没写 input 的自定义模型回退成纯文本，DSH 的 read_image 随即报 IMAGE_UNSUPPORTED_MODEL。
 * 四层各一组用例：
 *   ① readListing 读网关**自己声明**的模态，按官方 LlmDiscoveredModel.inputModalities 透出；
 *   ② 家族推断只对有把握的下结论，拿不准返回 undefined（显式 input 会压过 pi-ai 内置目录）；
 *   ③ modelConfigEntry / mergeModelEntry 的形状：新模型带能力，既有字段不覆盖只补缺；
 *   ④ POST /api/dsh-llm-hub/pi-ai/models：两种载荷、defaultInput 开关、校验与错误码。
 *
 * 零依赖：node:test + node:assert。模型 id 取自 2026-12-08 三个真实网关的目录。
 *
 * @module dsh-llm-hub/test/model-capabilities
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as mod from '../lib/index.js'

const MODELS_PATH = '/api/dsh-llm-hub/pi-ai/models'

test('① readListing：网关声明的模态按官方字段 inputModalities 透出，没声明就不出现', () => {
	const models = mod.readListing({ data: [
		{ id: 'a', architecture: { input_modalities: ['text', 'image'] } }, // OpenRouter 形态
		{ id: 'b', input_modalities: ['TEXT', 'audio'] }, // 大小写归一；pi-ai 不认的丢掉
		{ id: 'c', modalities: { input: ['image', 'text'] } },
		{ id: 'd', supports_vision: true },
		{ id: 'e', context_length: 200000, max_output_tokens: 8192, display_name: 'E' },
		{ id: 'f', input_modalities: [] }, // 空数组 = 不知道，不是「什么都不接受」
		{ id: 'g' },
		{ name: 'no-id' }
	] })
	assert.deepEqual(models, [
		{ id: 'a', inputModalities: ['text', 'image'] },
		{ id: 'b', inputModalities: ['text'] },
		{ id: 'c', inputModalities: ['text', 'image'] },
		{ id: 'd', inputModalities: ['text', 'image'] },
		{ id: 'e', name: 'E', contextWindow: 200000, maxTokens: 8192 },
		{ id: 'f' },
		{ id: 'g' }
	])
	assert.equal(mod.readInputModalities(null), undefined)
	assert.equal(mod.readInputModalities({ id: 'x', supports_vision: false }), undefined)
	// 没有可用 id 的条目被跳过，而不是写成空 id
	assert.deepEqual(mod.readListing({ data: [{ id: ' ' }, { id: 7 }] }), [])
})

test('① readListing：没有 data 数组就抛，不猜', () => {
	assert.throws(() => mod.readListing({ models: [] }), /no "data" array/)
	assert.throws(() => mod.readListing(undefined), /no "data" array/)
})

test('② inferInputModalities：整族接受图片的对话模型 → [text, image]', () => {
	for (const id of [
		'claude-opus-4.8', 'claude-fable-5', 'claude-sonnet-4.6', 'claude-3-5-sonnet-20241022',
		'gpt-5.4', 'gpt-6.2-astra', 'gpt-5.3-codex', 'gpt-4o-mini', 'gpt-4.1', 'chatgpt-4o-latest', 'o3-mini',
		'gemini-4-neon', 'gemini-3.5-flash-lite',
		'glm-5', 'glm-5.4', 'glm-5.3-flashx-legal', 'glm-4.5v', 'glm-4.6v', 'glm-4v-plus',
		'grok-4.7',
		'step-3.7-flash', 'step-5-preview', 'step-1v-8k',
		'GPT-5.4', // 大小写无关
		// 网关常加的厂商标（"/" 分隔）先剥掉再认；"." 分隔的只在整条 id 认不出时才剥
		'modelgo/claude-fable-5', 'minimax-code/glm-5.4', 'anthropic/claude-opus-4.8',
		'modelgo.claude-fable-5', 'vendor.glm-5.4'
	]) {
		assert.deepEqual(mod.inferInputModalities(id), ['text', 'image'], id)
	}
})

test('② inferInputModalities：非对话模型 → [text]，且先于家族规则判定', () => {
	for (const id of [
		'gpt-image-2.5-flare', // 不是 gpt 对话模型
		'gemini-3-pro-image', 'gemini-3.1-flash-lite-image', 'minimax-h3-image',
		'doubao-seedance-2.5-flash', 'doubao-seedream-5.5', 'heygen-video-1', 'wan2.7-i2v', 'wan3.0-video-prime', 'veo-3.1-lite',
		'text-embedding-3-large', 'text-embedding-005', 'gemini-embedding-001', 'qwen3.7-text-embedding-flash', 'qwen3.7-text-rerank',
		'speech-2.8-hd', 'qwen3.8-omni-flash-realtime', 'tts-1', 'whisper-1',
		'bge-reranker-v2-m3', 'vendor/gpt-image-2.5-flare' // reranker 变体；带厂商标的非对话模型
	]) {
		assert.deepEqual(mod.inferInputModalities(id), ['text'], id)
	}
})

test('② inferInputModalities：拿不准的一律 undefined，留给 pi-ai 内置目录 / defaultInput', () => {
	for (const id of [
		'MiniMax-M4', 'minimax-m3.1-flash', // MiniMax 各代模态不一，不敢整族断言
		'kimi-k3', 'kimi-k2.6',
		'deepseek-v4-pro', 'deepseek-flash',
		'glm-4.6', 'glm-4.5-air', 'glm-4-plus', // GLM 4.x 不带 v 的是纯文本
		'qwen3.8-max', 'qwen4-max', 'mimo-v2-6-pro', 'amazon.ergo-1.0', 'happywan', 'magi-2', 'jev-1.14.0',
		'gpt-3.5-turbo', 'gpt-4', 'gpt-4-0613', // 老模型不整族断言
		'claude-2', 'claude-2.1', 'claude-instant-1.2',
		'grok-3', 'step-1-8k',
		// 点号不是先剥再认的分隔符：gpt-image-2.5-flare 这类名字不能被剥成 5-flare（上面已断言它 → [text]）
		'modelgo/MiniMax-M4', 'vendor/kimi-k3', 'openai/gpt-4',
		// 连字符不是厂商标：my-claude-proxy 不算 claude
		'my-claude-proxy', 'my-glm-5-proxy',
		'', 'mystery-model'
	]) {
		assert.equal(mod.inferInputModalities(id), undefined, id)
	}
})

test('③ modelConfigEntry：目录元数据 → pi-ai 条目；拿不准的 input 与没给的 name 都不写', () => {
	assert.deepEqual(mod.modelConfigEntry({ id: 'claude-fable-5', contextWindow: 1000000 }), { id: 'claude-fable-5', contextWindow: 1000000, input: ['text', 'image'] })
	assert.deepEqual(mod.modelConfigEntry({ id: 'MiniMax-M4', contextWindow: 400000, maxTokens: 8192 }), { id: 'MiniMax-M4', contextWindow: 400000, maxTokens: 8192 })
	assert.deepEqual(mod.modelConfigEntry({ id: 'glm-4.5', name: 'GLM-4.5' }), { id: 'glm-4.5', name: 'GLM-4.5' })
	// 网关声明的模态压过家族推断：声明了 text 就写 text
	assert.deepEqual(mod.modelConfigEntry({ id: 'claude-x', inputModalities: ['text'] }), { id: 'claude-x', input: ['text'] })
	// 只留 pi-ai 认识的模态：audio 写进去会被 pi-ai 的 schema 整条拒绝；过滤后为空就回到家族推断
	assert.deepEqual(mod.modelConfigEntry({ id: 'mystery', inputModalities: ['audio', 'image'] }), { id: 'mystery', input: ['image'] })
	assert.deepEqual(mod.modelConfigEntry({ id: 'claude-x', inputModalities: ['audio'] }), { id: 'claude-x', input: ['text', 'image'] })
	assert.deepEqual(mod.modelConfigEntry({ id: 'MiniMax-M4', inputModalities: ['audio'] }), { id: 'MiniMax-M4' })
	assert.deepEqual(mod.modelConfigEntry({ id: 'mystery', inputModalities: ['text', 'image'] }), { id: 'mystery', input: ['text', 'image'] })
	// 非法容量被丢弃，不写 0 / 负数（pi-ai 的 schema 会拒绝）
	assert.deepEqual(mod.modelConfigEntry({ id: 'm', contextWindow: 0, maxTokens: -1 }), { id: 'm' })
	assert.throws(() => mod.modelConfigEntry({ name: 'no-id' }), /needs an id/)
})

test('③ mergeModelEntry：既有字段一律保留，只补缺；旧版的占位 name 换成网关名字', () => {
	// 人填的 name / contextWindow / input 不动
	assert.deepEqual(
		mod.mergeModelEntry({ id: 'a', name: '我的A', contextWindow: 123, input: ['text'], compat: { x: 1 } }, { id: 'a', name: 'A', contextWindow: 1000000 }),
		{ id: 'a', name: '我的A', contextWindow: 123, input: ['text'], compat: { x: 1 } }
	)
	// 旧版插件写的 { id, name: id }：补 contextWindow / input，name 换成网关的
	assert.deepEqual(
		mod.mergeModelEntry({ id: 'glm-5.4', name: 'glm-5.4' }, { id: 'glm-5.4', name: 'GLM-5.4', contextWindow: 1048576 }),
		{ id: 'glm-5.4', name: 'GLM-5.4', contextWindow: 1048576, input: ['text', 'image'] }
	)
	// 目录没给名字时占位 name 原样留着，不凭空造
	assert.deepEqual(mod.mergeModelEntry({ id: 'glm-5.4', name: 'glm-5.4' }, { id: 'glm-5.4' }), { id: 'glm-5.4', name: 'glm-5.4', input: ['text', 'image'] })
	// 新模型
	assert.deepEqual(mod.mergeModelEntry(undefined, { id: 'new', contextWindow: 2000 }), { id: 'new', contextWindow: 2000 })
	// id 排首位，便于人读 YAML
	assert.deepEqual(Object.keys(mod.mergeModelEntry({ id: 'k', z: 1, a: 2 }, { id: 'k' })), ['id', 'z', 'a'])
})

/**
 * 最小 host：捕获路由 + 可写 settings 桩（形状与 host-availability 的夹具一致）。
 * 只装写路由需要的服务；目录探测 / 余额这些路由注册了但不会被调用。
 */
function createHost(sections) {
	const routes = new Map()
	const updates = []
	const settings = {
		describe: () => Object.entries(sections).map(([ns, value]) => ({ ns, value })),
		get: (ns) => sections[ns],
		update: async (ns, payload) => {
			updates.push({ ns, payload: structuredClone(payload) })
			sections[ns] = { ...sections[ns], ...payload }
		}
	}
	const ctx = {
		llm: { listProviders: () => [], registerModelDiscovery: () => () => {} },
		webServer: { register: (route) => { routes.set(route.path, route.handler); return () => routes.delete(route.path) } },
		logger: { warn: () => {}, info: () => {} },
		inject: () => {},
		get: (name) => {
			if (name === 'settings') return settings
			if (name === 'llm') return ctx.llm
			return undefined
		},
		on: () => () => {},
		emit: () => {},
		effect: (fn) => { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} }
	}
	const config = {
		routing: { get: () => undefined }, warning: { get: () => undefined },
		aliases: { get: () => undefined }, hooks: { get: () => undefined }
	}
	return { ctx, config, routes, updates, sections }
}

const MODELGO = {
	displayName: 'modelgo-gateway',
	apiKeyEnv: 'MODELGO_GATEWAY_API_KEY',
	api: 'anthropic-messages',
	baseURL: 'https://api.modelgo.ai',
	models: [
		{ id: 'glm-5.4', name: 'glm-5.4' },
		{ id: 'kimi-k3', name: 'Kimi K3', contextWindow: 1 }
	]
}

async function boot(sections = { 'llm-pi-ai': { providers: { 'modelgo-gateway': structuredClone(MODELGO) } } }) {
	const host = createHost(sections)
	mod.apply(host.ctx, host.config)
	return host
}

/** POST 一次写路由，按宿主的形状伪造 request（可异步迭代）与 response。 */
async function post(host, payload, method = 'POST') {
	const handler = host.routes.get(MODELS_PATH)
	assert.ok(handler, `路由未注册: ${MODELS_PATH}`)
	const chunks = [Buffer.from(JSON.stringify(payload))]
	const request = { method, url: MODELS_PATH, headers: {}, async * [Symbol.asyncIterator]() { yield* chunks } }
	let status = 0
	let body = ''
	await handler(request, { writeHead: (code) => { status = code }, end: (payload) => { body = payload ?? '' } })
	return { status, body: body === '' ? null : JSON.parse(body) }
}

const written = (host) => host.sections['llm-pi-ai'].providers['modelgo-gateway']

test('④ 旧载荷 { provider, ids }：新模型按家族推断补 input，既有模型只补缺', async () => {
	const host = await boot()
	const reply = await post(host, { provider: 'modelgo-gateway', ids: ['glm-5.4', 'kimi-k3', 'gpt-6-astra', 'text-embedding-3-large'] })
	assert.equal(reply.status, 200)
	assert.deepEqual(reply.body, { ok: true, provider: 'modelgo-gateway', count: 4, defaultInput: null })
	assert.deepEqual(written(host).models, [
		{ id: 'glm-5.4', name: 'glm-5.4', input: ['text', 'image'] },
		{ id: 'kimi-k3', name: 'Kimi K3', contextWindow: 1 },
		{ id: 'gpt-6-astra', input: ['text', 'image'] },
		{ id: 'text-embedding-3-large', input: ['text'] }
	])
	// profile 其余字段原样保留
	assert.equal(written(host).baseURL, 'https://api.modelgo.ai')
	assert.equal(written(host).apiKeyEnv, 'MODELGO_GATEWAY_API_KEY')
	assert.equal(host.updates.length, 1)
	assert.equal(host.updates[0].ns, 'llm-pi-ai')
})

test('④ 新载荷 { provider, models }（不带 ids）：目录元数据随行，contextWindow 与网关名字都写进去', async () => {
	const host = await boot()
	const reply = await post(host, { provider: 'modelgo-gateway', models: [
		{ id: 'glm-5.4', name: 'GLM-5.4', contextWindow: 1048576, input: ['text', 'image'] },
		{ id: 'claude-fable-5', name: 'Claude Fable 5', contextWindow: 1000000, input: ['text', 'image'], inputModalities: undefined },
		{ id: 'bad' }, { name: 'no-id' }, null
	] })
	assert.equal(reply.status, 200)
	assert.deepEqual(written(host).models, [
		{ id: 'glm-5.4', name: 'GLM-5.4', contextWindow: 1048576, input: ['text', 'image'] },
		{ id: 'claude-fable-5', name: 'Claude Fable 5', contextWindow: 1000000, input: ['text', 'image'] },
		{ id: 'bad' } // 没有 id 的条目与 null 被滤掉；只有 id 的照写
	])
})

test('④ 新载荷：网关声明的 inputModalities 优先于家族推断', async () => {
	const host = await boot({ 'llm-pi-ai': { providers: { 'modelgo-gateway': { ...MODELGO, models: [] } } } })
	await post(host, { provider: 'modelgo-gateway', models: [
		{ id: 'claude-gateway-text-only', inputModalities: ['text'] },
		{ id: 'mystery-vision', inputModalities: ['text', 'image'], contextWindow: 300000 }
	] })
	assert.deepEqual(written(host).models, [
		{ id: 'claude-gateway-text-only', input: ['text'] },
		{ id: 'mystery-vision', contextWindow: 300000, input: ['text', 'image'] }
	])
})

test('④ defaultInput 开关：数组写入、null 清除、不传不碰', async () => {
	const host = await boot({ 'llm-pi-ai': { providers: { 'modelgo-gateway': { ...MODELGO, defaultInput: ['text'] } } } })
	// 不传 → 原样
	let reply = await post(host, { provider: 'modelgo-gateway', ids: ['glm-5.4'] })
	assert.deepEqual(reply.body, { ok: true, provider: 'modelgo-gateway', count: 1, defaultInput: ['text'] })
	assert.deepEqual(written(host).defaultInput, ['text'])
	// 数组 → 写入
	reply = await post(host, { provider: 'modelgo-gateway', ids: ['glm-5.4'], defaultInput: ['text', 'image'] })
	assert.deepEqual(reply.body.defaultInput, ['text', 'image'])
	assert.deepEqual(written(host).defaultInput, ['text', 'image'])
	// null → 清除
	reply = await post(host, { provider: 'modelgo-gateway', ids: ['glm-5.4'], defaultInput: null })
	assert.equal(reply.body.defaultInput, null)
	assert.equal('defaultInput' in written(host), false)
})

test('④ 校验：非法 defaultInput / 缺载荷 / 非 POST / 没这个 provider → 4xx，且不写 settings', async () => {
	const host = await boot()
	for (const bad of [['audio'], [], 'text', 3]) {
		const reply = await post(host, { provider: 'modelgo-gateway', ids: ['glm-5.4'], defaultInput: bad })
		assert.equal(reply.status, 400, `defaultInput=${JSON.stringify(bad)}`)
	}
	assert.equal((await post(host, { ids: ['glm-5.4'] })).status, 400, '缺 provider')
	assert.equal((await post(host, { provider: 'modelgo-gateway' })).status, 400, '既没有 ids 也没有 models —— 不能当成空列表清掉模型')
	assert.equal((await post(host, { provider: 'modelgo-gateway', ids: 'glm-5.4' })).status, 400, 'ids 不是数组')
	assert.equal((await post(host, { provider: 'nope', ids: ['x'] })).status, 404, '未知 provider')
	assert.equal((await post(host, { provider: 'modelgo-gateway', ids: ['x'] }, 'GET')).status, 405, '只收 POST')
	assert.deepEqual(host.updates, [], '任何 4xx 都不落盘')
	assert.deepEqual(written(host).models, MODELGO.models)
})

test('④ 显式空 ids = 清空（用户取消了全部勾选），这是明确意图而不是缺载荷', async () => {
	const host = await boot()
	const reply = await post(host, { provider: 'modelgo-gateway', ids: [] })
	assert.equal(reply.status, 200)
	assert.deepEqual(written(host).models, [])
})

test('④ 重复 id 去重：pi-ai 对「列出重复模型」整条判非法，一行重复会让整个 provider 起不来', async () => {
	const host = await boot({ 'llm-pi-ai': { providers: { 'modelgo-gateway': { ...MODELGO, models: [] } } } })
	await post(host, { provider: 'modelgo-gateway', ids: ['gpt-6-astra', 'glm-5.4', 'gpt-6-astra'] })
	assert.deepEqual(written(host).models.map((m) => m.id), ['gpt-6-astra', 'glm-5.4'], '保留首次出现的顺序')
	await post(host, { provider: 'modelgo-gateway', models: [{ id: 'a' }, { id: 'b' }, { id: 'a' }] })
	assert.deepEqual(written(host).models.map((m) => m.id), ['a', 'b'])
})

test('④ 坏 JSON → 400', async () => {
	const host = await boot()
	const handler = host.routes.get(MODELS_PATH)
	const request = { method: 'POST', url: MODELS_PATH, headers: {}, async * [Symbol.asyncIterator]() { yield Buffer.from('{not json') } }
	let status = 0
	await handler(request, { writeHead: (code) => { status = code }, end: () => {} })
	assert.equal(status, 400)
})

/** GET 一条 pi-ai 旁路路由（与宿主同形：query 在 request.url 里）。 */
async function get(host, path) {
	const handler = host.routes.get(path.slice(0, path.indexOf('?')))
	assert.ok(handler, `路由未注册: ${path}`)
	let status = 0
	let body = ''
	await handler({ method: 'GET', url: path, headers: {} }, {
		writeHead: (code) => { status = code },
		end: (payload) => { body = payload ?? '' }
	})
	return { status, body: body === '' ? null : JSON.parse(body) }
}

const STATUS_PATH = '/api/dsh-llm-hub/pi-ai/status'
const CATALOG_PATH = '/api/dsh-llm-hub/pi-ai/catalog'

test('④ GET status：回显路由的 defaultInput（勾选弹窗据此定初值）；没设是 null，不是 [text]', async () => {
	const host = await boot({ 'llm-pi-ai': { providers: { 'modelgo-gateway': { ...MODELGO, defaultInput: ['text', 'image'] } } } })
	const reply = await get(host, `${STATUS_PATH}?provider=modelgo-gateway`)
	assert.equal(reply.status, 200)
	assert.equal(reply.body.ok, true)
	assert.deepEqual(reply.body.defaultInput, ['text', 'image'])
	assert.deepEqual(reply.body.modelIds, ['glm-5.4', 'kimi-k3'])
	assert.equal((await get(await boot(), `${STATUS_PATH}?provider=modelgo-gateway`)).body.defaultInput, null)
	assert.equal((await get(host, `${STATUS_PATH}?provider=nope`)).body.ok, false)
})

test('④ GET catalog：每条带保存时会写的 input（拿不准为 null）；inputModalities 只放网关声明且 pi-ai 认识的', async () => {
	const host = await boot()
	globalThis.fetch = async () => new Response(JSON.stringify({ data: [
		{ id: 'modelgo/claude-fable-5', context_length: 1000000 },
		{ id: 'MiniMax-M4', input_modalities: ['audio'] }, // 不是 pi-ai 模态：两处都不出现
		{ id: 'gpt-image-2.5-flare' },
		{ id: 'mystery-vision', architecture: { input_modalities: ['text', 'image'] } }
	] }), { status: 200, headers: { 'content-type': 'application/json' } })
	try {
		const reply = await get(host, `${CATALOG_PATH}?provider=modelgo-gateway`)
		assert.equal(reply.status, 200)
		assert.equal(reply.body.ok, true)
		assert.deepEqual(reply.body.models, [
			{ id: 'modelgo/claude-fable-5', contextWindow: 1000000, input: ['text', 'image'] },
			{ id: 'MiniMax-M4', input: null },
			{ id: 'gpt-image-2.5-flare', input: ['text'] },
			{ id: 'mystery-vision', inputModalities: ['text', 'image'], input: ['text', 'image'] }
		])
	} finally {
		delete globalThis.fetch
	}
})
