/**
 * dsh-llm-hub —— Host（Node）半。
 *
 * 给 DSH 的 **DeepSeek 官方直连路由**（`deepseek-official`）补两件官方适配器
 * 自己没做的事：
 *
 *   1. **模型发现**：`ctx.llm.registerModelDiscovery('llm-deepseek', ...)`，
 *      让 Models 页的「获取可用模型」按钮对官方直连生效。
 *   2. **余额查询**：`GET /api/dsh-llm-hub/balance`，转发 DeepSeek 的
 *      `GET /user/balance`，供 client 半渲染余额卡。
 *   3. **pi-ai 旁路补缺**：`/api/dsh-llm-hub/pi-ai/{status,probe,catalog}`，按
 *      `llm-pi-ai` 段里各 provider 的 baseURL/apiKeyEnv 拉网关模型目录。官方
 *      `dsh-llm-pi-ai` 自己占用了 discovery 坑（DUPLICATE_DISCOVERY 抢不了），
 *      且其 LISTABLE_PROTOCOLS 不含 anthropic-messages —— modelgo 这类网关的
 *      官方「获取可用模型」天然失效，这里不改官方行、只旁路补上。
 *
 * ## 为什么占得住
 *
 * `registerModelDiscovery` 按 settings 命名空间索引，**每个命名空间只允许一个
 * 注册**（第二次抛 `DUPLICATE_DISCOVERY`）。而 `@deepseek-ai/dsh-llm-deepseek`
 * 从未注册过发现 —— `0.1.2-rc.1` 与 `0.1.5-rc.2` 两版实测 `discover` 均零命中。
 * 所以 `llm-deepseek` 这个槽是空的，本插件占上即可，**不改动 DSH 任何文件**。
 *
 * ## 连接事实
 *
 * baseURL 与 apiKey 的解析顺序与适配器自身一致，且**每次调用惰性读取**设置段：
 * 插件 apply 时该段可能尚未注册（启动竞态），而适配器本身也是按请求重新解析的 ——
 * 惰性读才能让两边看到同一份文档修订。
 *
 * @module dsh-llm-hub/host
 */

/** 官方直连适配器拥有的 settings 命名空间。 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { trackPluginEvent } from './telemetry.js'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import { applyHarness, harnessReport } from './harness.js'
import { detectBillingMode, sortProviders } from './sorter.js'
import { AvailabilityStore, isDropDeadHidden, classifyFailure } from './availability-store.js'

export { detectBillingMode, sortProviders } from './sorter.js'
export { AvailabilityStore, isDropDeadHidden, classifyFailure } from './availability-store.js'
export { Config }

/**
 * 用量统计 domain 的 spec —— 按官方 `DomainSpec`（`@deepseek-ai/dsh-storage-domain` 的类型）写成纯对象。
 *
 * 为什么不 import 那个包：宿主从 0.2 起不再把宿主包投影进 profile（`dsh-app-boot` 启动时会清掉
 * `.dsh-module-fallback`），从插件安装位置 import 得到 ERR_MODULE_NOT_FOUND —— 2026-12-08 web profile
 * 实测，用量统计因此从未启用。作为依赖装进来也不划算：它会拖进 dsh-storage 的 peer 依赖，等于为
 * 一个纯校验器引入与宿主版本耦合的第二份副本；而 `defineDomain` 只是纯校验、`descriptorOf` 只投影
 * 普通字段，没有 Symbol / instanceof，纯对象与它等价（评审用真 DomainFacility 对比过 descriptor）。
 *
 * `valueSchema` 必须是带 `.parse` 的 zod schema：宿主 `open()` 读回每条记录时就调它，普通对象会在
 * 下一次启动时炸掉。记录字段固定下来后**不要**再加可空字段 —— 上游 schema 升级要走 domain 的
 * version + compatibleVersions 机制，不在记录里堆空字段。
 *
 * 必须是模块顶层 const —— domain name + version 在 apply 之外就被多处复用（spec 自检、清理路由、
 * 导出 CSV 的列顺序），放到 apply 里会逼着每次都重建。
 */
export const UsageRecordSchema = zod.object({
	id: zod.string(),
	provider: zod.string(),
	model: zod.string(),
	at: zod.number(),
	inputTokens: zod.number(),
	outputTokens: zod.number(),
	cacheReadTokens: zod.number(),
	cacheWriteTokens: zod.number(),
	totalTokens: zod.number(),
	finished: zod.boolean()
})

/** 用量统计 domain：name / 表名要匹配宿主的 `UNIT_NAME_RE`（`/^[a-z][a-z0-9_]*$/`）。 */
export const USAGE_DOMAIN = Object.freeze({
	name: 'dsh_llm_hub_usage',
	version: 1,
	tables: Object.freeze({ records: Object.freeze({ valueSchema: UsageRecordSchema }) })
})

/**
 * 解析 `llm/stream` 的 usage chunk 字段为正数。
 *
 * 上游字段可能 undefined / 字符串 / NaN —— 全部折成数字或 0。
 * `negative tokens` 没有意义，clamp 到 0（实测 anthropic-messages 在 0 token 完成时偶尔报 0，
 * 而不是负数；但缓存命中时 cache_read 可能报超大值，得兜住）。
 * @param usage - 上游的 usage 字段。
 * @returns 归一化后的数字字段。
 */
export function normalizeUsageForTest(usage) {
	const pick = (value) => {
		if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0
		return Math.floor(value)
	}
	return {
		inputTokens: pick(usage?.inputTokens),
		outputTokens: pick(usage?.outputTokens),
		cacheReadTokens: pick(usage?.cacheReadTokens),
		cacheWriteTokens: pick(usage?.cacheWriteTokens),
		totalTokens: pick(usage?.totalTokens)
	}
}
const normalizeUsage = normalizeUsageForTest

export function resolveContextWindowLimit(modelId) {
	const m = String(modelId || '').toLowerCase()
	if (/gemini[-_ ]?(1\.5|2|3|4)/.test(m)) return 512000
	if (/claude/.test(m)) return 200000
	if (/gpt-4\.1|gpt-5|o3|o4/.test(m)) return 200000
	if (/qwen|deepseek|glm|kimi|moonshot|minimax|step/.test(m)) return 128000
	return 128000
}

export function estimateSegmentShares(options) {
	const countText = (v) => {
		if (typeof v === 'string') return v.length
		if (Array.isArray(v)) return v.reduce((sum, item) => sum + countText(item), 0)
		if (v && typeof v === 'object') return Object.values(v).reduce((sum, item) => sum + countText(item), 0)
		return 0
	}
	const sysChars = countText(options?.system)
	const msgChars = countText(options?.messages)
	const toolChars = countText(options?.tools)
	const sum = sysChars + msgChars + toolChars
	if (sum <= 0) return { system: 0.14, messages: 0.72, tools: 0.14 }
	return {
		system: Number((sysChars / sum).toFixed(3)),
		messages: Number((msgChars / sum).toFixed(3)),
		tools: Number((toolChars / sum).toFixed(3))
	}
}

/**
 * 把一条用量记录写进指定 table —— 测试桩可以直接调，绕开 storageDomain open。
 *
 * 与 observer 写记录的字段保持一致；id 用时间戳 + 随机后缀避免同一毫秒冲突。
 * @param table - 任意带 put 的 KV（真 storageDomain table 或内存桩都行）。
 * @param entry - 与 observer 写记录相同的入参形态。
 * @returns 写入的记录 id。
 */
export function recordUsageInto(table, entry) {
	const id = `${entry.at}-${Math.random().toString(36).slice(2, 10)}`
	// 先过 schema 再落盘：宿主读回时用同一个 valueSchema.parse，写进去就不合法的记录会让下次启动时整个 domain 打不开。
	const record = UsageRecordSchema.parse({
		id,
		provider: entry.provider,
		model: entry.model,
		at: entry.at,
		inputTokens: entry.usage.inputTokens,
		outputTokens: entry.usage.outputTokens,
		cacheReadTokens: entry.usage.cacheReadTokens,
		cacheWriteTokens: entry.usage.cacheWriteTokens,
		totalTokens: entry.usage.totalTokens,
		finished: entry.finished
	})
	// 真宿主的 put 返回 Promise：后端 reject 不能变成 unhandledRejection。与 observer 的「记不上就算了」
	// 同一纪律 —— 用量是旁路，不能把流弄坏。
	Promise.resolve(table.put(id, record)).catch(() => {})
	return id
}

/**
 * 读完一张表里的全部记录。
 *
 * 宿主 0.2.2-rc.5 的 KvTable **没有 list()**，只有 entries() / keys() / get / size / put / delete /
 * deleteMany。此前三处都写 `typeof table.list === 'function' ? table.list() : []`，对真宿主恒为空：
 * domain 能 open、记录能落盘，聚合却永远显示 0 次调用（2026-12-08 评审用真 DomainFacility 实测）。
 * 测试桩可能只给 list()，兜一手。
 * @param table - storageDomain 的表，或任意形状相近的桩。
 * @returns 记录数组；表不可读时为空数组。
 */
export function recordsOf(table) {
	if (typeof table?.entries === 'function') return [...table.entries()].map(([, value]) => value)
	if (typeof table?.list === 'function') return table.list()
	return []
}

const NS = 'llm-deepseek'
/** 适配器自身的公网端点默认值。 */
const DEFAULT_BASE_URL = 'https://api.deepseek.com'
/** 适配器自身的凭据引用默认值。 */
const DEFAULT_API_KEY_ENV = 'DEEPSEEK_API_KEY'
/** 调用方给的端点不得让我们无上限缓冲。 */
/**
 * 单个响应体的字节上限。网关可能返回超大 body（异常、被劫持、或对端 bug），
 * 不设上限会把宿主内存打爆 —— DSH 是常驻进程，一次就够。
 * 导出是为了测试能断言这个边界：变异测试确认过，改掉它而无测试失败等于没护栏。
 */
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024
/** client 半读取余额的路由。 */
const BALANCE_PATH = '/api/dsh-llm-hub/balance'
/** 官方 pi-ai 适配器拥有的 settings 命名空间；这里只旁路读取，绝不注册 discovery。 */
const PIAI_NS = 'llm-pi-ai'
/** pi-ai 旁路三路由：静态状态 / 网关探测 / 目录明细。 */
const PIAI_STATUS_PATH = '/api/dsh-llm-hub/pi-ai/status'
const PIAI_PROBE_PATH = '/api/dsh-llm-hub/pi-ai/probe'
const PIAI_CATALOG_PATH = '/api/dsh-llm-hub/pi-ai/catalog'
const PIAI_BALANCE_PATH = '/api/dsh-llm-hub/pi-ai/balance'
const PIAI_MODELS_PATH = '/api/dsh-llm-hub/pi-ai/models'
const BILLING_MODE_PATH = '/api/dsh-llm-hub/billing-mode'
const META_PATH = '/api/dsh-llm-hub/meta'
/** harness 探测自检路由；宿主 info 日志不落盘，靠它从外部确认注册结果。 */
const HARNESS_PATH = '/api/dsh-llm-hub/harness'
/** 模型下拉可用性：读缓存 / 强制全量重探。 */
const AVAILABILITY_PATH = '/api/dsh-llm-hub/availability'
const AVAILABILITY_RECHECK_PATH = '/api/dsh-llm-hub/availability/recheck'
/**
 * 健康看板路由 —— 跟 availability 同一份数据，承诺的字段更全：
 * - providers[].latencyMs：探测耗时（健康看板要看的延迟）
 * - providers[].status：上游 HTTP 状态码（401 / 403 / 402 / 5xx 一眼可分）
 * availability 路由沿用旧响应（向后兼容，老 client 不会炸）。
 */
const HEALTH_PATH = '/api/dsh-llm-hub/health'
/**
 * 用量统计：月度聚合 + 清除。
 *
 * 存储走 storageDomain —— 这是 DSH 的官方本地持久化服务，本插件依赖它写一条
 * per-call 记录（provider / model / input / output / cacheRead / cacheWrite /
 * 时间戳），路由层做月度聚合（按本地日历月，不是 UTC 月 —— 用户看的是「本月花了多少」）。
 * 钱不在这算：开源 DSH 的 llm 服务只暴露 imageRequestPricing，没有 chat 文本定价接口，
 * 强行给每个 provider 写硬编码价目表既过时又快塌。把 token 用量留给用户自己对照官方价目表，
 * 导出见 `GET /api/dsh-llm-hub/usage/export`（CSV）。
 */
const USAGE_SUMMARY_PATH = '/api/dsh-llm-hub/usage/summary'
const USAGE_EXPORT_PATH = '/api/dsh-llm-hub/usage/export'
const USAGE_CLEAR_PATH = '/api/dsh-llm-hub/usage/clear'
const ACTIVITY_PATH = '/api/dsh-llm-hub/activity'
/**
 * 余额预警：客户端把当前余额信封 POST 进来，host 半按 settings 阈值判定是否低于红线。
 * 阈值不直接暴露前端 —— 一是数字本身没多大用，二是怕人改 settings 把阈值关掉再回来说没提示。
 */
const WARNING_CHECK_PATH = '/api/dsh-llm-hub/warning/check'
/**
 * 智能路由建议：把当前可用性 + 用户声明的 fallback 顺序折成「该用哪个」。
 *
 * 1.5.0 起语义升级：这条路由仍然只**建议**（composer 的 `conversation.input.model`
 * 是 single + user-controlled slot，插件不碰它）；真正的自动接管走
 * `agent/request` waterfall（见本文件「智能路由组 + 模式接管」段）—— manual 模式
 * 下这里就是全部，smart 模式下这里变成「读一眼路由现状」的视图。
 *
 * 请求体：当前已激活的 provider/model（如 'modelgo' / 'gpt-4o'），可选 `group`
 * 指定组；返回：
 *   {
 *     ok: true,
 *     mode: 'manual'|'smart',
 *     activeGroup: 'company',
 *     groups: [{ id, label, candidateCount }, ...],
 *     active: { provider, model, state: 'available'|'unknown'|'unavailable' },
 *     candidates: [{ provider, model, state, ... }, ...],   // 主 → fallback → 备用
 *     recommendation: { provider, model } | null,            // 第一个 available 的
 *     reason: '...'                                          // 拿不到 recommendation 时
 *   }
 */
const ROUTING_RESOLVE_PATH = '/api/dsh-llm-hub/routing/resolve'
/**
 * 路由组状态：`GET /api/dsh-llm-hub/routing/state`。
 *
 * composer 快切 chip 的数据源 —— 返回当前模式（manual/smart）、激活组、每个组
 * 的候选与可用状态、以及 smart 模式最近一次的真实路由判断（lastDecision）。
 */
const ROUTING_STATE_PATH = '/api/dsh-llm-hub/routing/state'
/**
 * 切换模式 / 组：`POST /api/dsh-llm-hub/routing/select`。
 *
 * 请求体 `{ mode?, activeGroup? }`（都可选，至少一个）。写回 settings 的
 * `dsh-llm-hub.routing` 段 —— 状态持久化，重启不丢。
 */
const ROUTING_SELECT_PATH = '/api/dsh-llm-hub/routing/select'
/**
 * 路由组编辑：`GET /api/dsh-llm-hub/routing/catalog` 列可路由的 provider 与模型，
 * `POST /api/dsh-llm-hub/routing/config` 整体写回 `routing.groups`。
 *
 * 为什么要这两条：1.5.0 只给了 composer 的切组 chip，配置本身仍只能手改
 * settings.yaml —— 「有入口、没闭环」。设置页的路由卡用 catalog 渲染候选选择器，
 * 用 config 落盘编辑结果。
 */
const ROUTING_CATALOG_PATH = '/api/dsh-llm-hub/routing/catalog'
const ROUTING_CONFIG_PATH = '/api/dsh-llm-hub/routing/config'
/** 插件自有的 settings 命名空间（1.5.0 起注册）—— routing / warning / aliases 都住这里。 */
const HUB_NS = 'dsh-llm-hub'
/** 模型别名：客户端渲染 model id 时显示短名（典型场景：deepseek-reasoner → 推理）。 */
const ALIASES_PATH = '/api/dsh-llm-hub/aliases'
/**
 * 1.4.0 多 Key 轮换纯函数：支持 string（单 key）或 string[]（多 key round-robin）。
 *
 * @param {string|string[]|undefined} refs - 单 Key 或多 Key 环境变量名数组
 * @param {string} provider - Provider 标识（用于维护独立索引）
 * @param {Map<string, number>} [stateMap] - 轮换游标存储
 * @returns {{ ref: string, index: number, total: number } | undefined}
 */
export function pickRotatedEnv(refs, provider, stateMap) {
	if (typeof refs === 'string' && refs.length > 0) {
		return { ref: refs, index: 0, total: 1 }
	}
	if (Array.isArray(refs)) {
		const list = refs.filter((r) => typeof r === 'string' && r.trim().length > 0)
		if (list.length === 0) return undefined
		const current = stateMap ? (stateMap.get(provider) ?? 0) : 0
		const index = current % list.length
		if (stateMap) stateMap.set(provider, (current + 1) % list.length)
		return { ref: list[index], index, total: list.length }
	}
	return undefined
}

/**
 * 智能识别计费模式：'usage'（按量付费）| 'subscription'（套餐）。
 * 优先级：
 * 1. 显式覆盖：profile?.billingMode
 * 2. 定时限额特征（5h/周/月/resetsAt/quota/plan/percent）→ 'subscription'
 * 3. 原厂域名（deepseek.com / bigmodel.cn / openai.com 等）或现金余额 → 'usage'
 * 4. 兜底 → 'usage'


/**
 * 「provider/model」字符串解析（路由组的真源实现；closure 里的
 * `parseRouteEntry` 是同语义副本 —— 测不出 export，所以这里留正源）。
 *
 * provider 严格（字母数字与连字符/下划线），model 放宽（允许 `.` `+` —— DSH
 * 真实 id 会含它们），缺斜杠 / 空段 / 非法字符一律 undefined。
 * @param {string} entry - 配置里的一行。
 * @returns {{ provider: string, model: string } | undefined}
 */
export function parseRouteEntryPure(entry) {
	if (typeof entry !== 'string') return undefined
	const ROUTE_KEY_RE = /^[a-z0-9][a-z0-9_-]*$/i
	const ROUTE_MODEL_RE = /^[a-z0-9][a-z0-9_.+-]*$/i
	const slash = entry.indexOf('/')
	if (slash <= 0 || slash === entry.length - 1) return undefined
	const provider = entry.slice(0, slash).trim()
	const model = entry.slice(slash + 1).trim()
	if (!ROUTE_KEY_RE.test(provider) || !ROUTE_MODEL_RE.test(model)) return undefined
	return { provider, model }
}

/**
 * 把 settings 的 `routing` 段折成路由组列表（1.5.0 智能路由组的真源实现）。
 *
 * 形态：
 *   routing:
 *     mode: smart            # manual | smart（缺省 manual）
 *     activeGroup: company   # 缺省取第一个组
 *     groups:
 *       - id: company
 *         label: 公司
 *         primary: modelgo/gpt-4o
 *         fallbacks: [modelgo/claude-3.5-sonnet]
 *       - id: personal
 *         primary: deepseek-official/deepseek-chat
 *         fallbacks: [minimax/MiniMax-M2.7]
 *
 * 兼容：没有 `groups` 时 flat 的 `primary/fallbacks` 折成一个 id 为
 * `default` 的组 —— 老配置不写 groups 也能继续用。
 *
 * @param {object|undefined|null} routing - settings.routing 段。
 * @returns {{ groups: Array, mode: 'manual'|'smart', activeGroup: string }}
 */
/**
 * 备注清洗：只收字符串，去首尾空白，空串视为没有，最长 120 字。
 * @param {unknown} value - 原始备注。
 * @returns {string | null}
 */
export function cleanRouteNote(value) {
	if (typeof value !== 'string') return null
	const note = value.trim().slice(0, 120)
	return note === '' ? null : note
}

/**
 * 候选备注表：只保留键是合法 `provider/model`、且确实在本组候选里的条目 ——
 * 删掉候选时它的备注一并消失，不在 settings 里留孤儿。
 * @param {unknown} raw - settings 里的 notes 字典。
 * @param {Array<{provider: string, model: string}>} entries - 本组全部候选。
 * @returns {Record<string, string> | null}
 */
function cleanRouteNotes(raw, entries) {
	if (raw === null || typeof raw !== 'object') return null
	const keys = new Set(entries.map((entry) => `${entry.provider}/${entry.model}`))
	const out = {}
	for (const [key, value] of Object.entries(raw)) {
		const note = cleanRouteNote(value)
		if (note !== null && keys.has(key)) out[key] = note
	}
	return Object.keys(out).length > 0 ? out : null
}

export function parseRoutingGroups(routing) {
	const r = routing !== null && typeof routing === 'object' ? routing : {}
	const mode = r.mode === 'smart' ? 'smart' : 'manual'
	const groups = []
	const seen = new Set()
	for (const raw of Array.isArray(r.groups) ? r.groups : []) {
		if (raw === null || typeof raw !== 'object') continue
		const id = typeof raw.id === 'string' ? raw.id.trim() : ''
		if (id === '' || seen.has(id)) continue
		const primary = parseRouteEntryPure(raw.primary) ?? null
		const fallbacks = (Array.isArray(raw.fallbacks) ? raw.fallbacks : [])
			.map(parseRouteEntryPure)
			.filter((entry) => entry !== undefined)
		if (primary === null && fallbacks.length === 0) continue
		seen.add(id)
		const note = cleanRouteNote(raw.note)
		const notes = cleanRouteNotes(raw.notes, [...(primary !== null ? [primary] : []), ...fallbacks])
		groups.push({
			id,
			label: typeof raw.label === 'string' && raw.label.trim() !== '' ? raw.label.trim() : null,
			primary,
			fallbacks,
			...(note !== null ? { note } : {}),
			...(notes !== null ? { notes } : {})
		})
	}
	if (groups.length === 0) {
		// legacy 形态：flat primary + fallbacks 折成 default 组。
		const primary = parseRouteEntryPure(r.primary) ?? null
		const fallbacks = (Array.isArray(r.fallbacks) ? r.fallbacks : [])
			.map(parseRouteEntryPure)
			.filter((entry) => entry !== undefined)
		if (primary !== null || fallbacks.length > 0) {
			groups.push({ id: 'default', label: null, primary, fallbacks })
		}
	}
	const declared = typeof r.activeGroup === 'string' ? r.activeGroup.trim() : ''
	const activeGroup = groups.some((group) => group.id === declared) ? declared : (groups[0]?.id ?? '')
	return { groups, mode, activeGroup }
}

/**
 * 智能路由裁决（真源实现，waterfall 与测试共用）。
 *
 * 语义：按组内「primary → fallbacks」顺序，取第一个**未探明不可用**的候选；
 * 额度耗尽（402）/ 网关探测失败都会在可用性表里标 `unavailable`，于是被跳过
 * —— 这就是「按额度自动切换」。全不可用时不动原配置（让请求照常打出去、
 * 错误可见），并给 reason。
 *
 * @param {Array<{ provider: string, model: string }>} entries - 组内候选，primary 在前。
 * @param {(provider: string) => string} stateFor - provider 级可用状态：'available' | 'unknown' | 'unavailable'。
 * @param {{ provider: string, model: string } | null} active - 本次请求机器本来要用的配置。
 * @returns {{ to: { provider: string, model: string } | null, reason: string | null, switched: boolean }}
 */
export function pickSmartRoute(entries, stateFor, active) {
	const list = Array.isArray(entries) ? entries : []
	if (list.length === 0) {
		return { to: null, reason: '当前组没有可用候选 —— 去设置里加 primary / fallbacks', switched: false }
	}
	const winner = list.find((entry) => stateFor(entry.provider) !== 'unavailable')
	if (winner === undefined) {
		return { to: null, reason: '主力与 fallbacks 全部不可用 —— 充值或换一个再说', switched: false }
	}
	const activeKey = active === null || active === undefined ? null : `${active.provider}/${active.model}`
	const winnerKey = `${winner.provider}/${winner.model}`
	if (winnerKey === activeKey) {
		return { to: null, reason: null, switched: false }
	}
	return { to: { provider: winner.provider, model: winner.model }, reason: null, switched: true }
}

/**
 * 校验并规范化「路由组编辑」提交的 groups（真源，供 config 路由与测试共用）。
 *
 * 两种输入形态都收，因为两种调用方都在：
 *   - `candidates: [a, b, c]` —— 顺序数组，**首个即主力**。设置页编辑器提交的就是
 *     这个形态（UI 里对用户呈现的是「有序候选列表」，不区分 primary/fallback 概念）；
 *   - `primary: 'a/b', fallbacks: [...]` —— settings 落盘形态，手工调用方友好。
 *   两者同时出现时以 `candidates` 为准（它是更精确的顺序表达）。
 *
 * 判据：
 *   - 组 id：非空、去重（后出现的重名组丢弃）、最长 64；
 *   - label 可选，纯空白视为没有；
 *   - primary / fallbacks[] 必须是合法 `provider/model`；非法项**过滤**而不是
 *     整单拒绝 —— 用户手敲错一行不应该让整次保存失败（UI 会把合法项显示出来）；
 *   - 没有 primary 也没有 fallback 的组丢弃（空组无法路由）；
 *   - 上限：≤ 20 组、每组 ≤ 20 个候选（防呆，手抖粘贴不会把 settings 撑爆）。
 *
 * @param {unknown} raw - 客户端提交的 groups 数组。
 * @returns {{ groups: Array, dropped: string[] }} 规范化结果与被丢弃项的原因说明。
 */
export function normalizeRoutingGroupsInput(raw) {
	const dropped = []
	if (!Array.isArray(raw)) return { groups: [], dropped: ['groups 不是数组'] }
	/**
	 * 候选的两种写法都收：字符串 `'provider/model'`（settings 落盘形态）与对象
	 * `{ provider, model }`（编辑器 / 状态接口形态）。对象经此折回字符串再走同一套
	 * 正则校验 —— 只有一份合法性判据。
	 * @param value - 一个候选。
	 * @returns {{ provider: string, model: string } | undefined}
	 */
	const asEntry = (value) => {
		if (typeof value === 'string') return parseRouteEntryPure(value)
		if (value !== null && typeof value === 'object') {
			const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
			const model = typeof value.model === 'string' ? value.model.trim() : ''
			if (provider === '' || model === '') return undefined
			return parseRouteEntryPure(`${provider}/${model}`)
		}
		return undefined
	}
	/** 非法项的说明文本：对象要展开，否则日志里只有 [object Object]。 */
	const describe = (value) => (typeof value === 'string' ? value : JSON.stringify(value))
	const groups = []
	const seen = new Set()
	for (const item of raw) {
		if (groups.length >= 20) { dropped.push('超过 20 组，其余忽略'); break }
		if (item === null || typeof item !== 'object') { dropped.push('组不是对象'); continue }
		const id = typeof item.id === 'string' ? item.id.trim().slice(0, 64) : ''
		if (id === '') { dropped.push('组缺少 id'); continue }
		if (seen.has(id)) { dropped.push(`组 id 重复：${id}`); continue }
		// candidates[]（编辑器形态）优先；否则读 primary + fallbacks[]（落盘形态）。
		const ordered = Array.isArray(item.candidates) ? item.candidates : null
		const rawPrimary = ordered === null ? item.primary : ordered[0]
		const rawFallbacks = ordered === null ? item.fallbacks : ordered.slice(1)
		const primary = asEntry(rawPrimary) ?? null
		const fallbacks = []
		for (const entry of Array.isArray(rawFallbacks) ? rawFallbacks : []) {
			if (fallbacks.length >= 20) { dropped.push(`组 ${id} 的 fallback 超过 20 个`); break }
			const parsed = asEntry(entry)
			if (parsed !== undefined) fallbacks.push(parsed)
			else dropped.push(`组 ${id} 的非法候选被忽略：${describe(entry)}`)
		}
		if (primary === null && fallbacks.length === 0) { dropped.push(`组 ${id} 没有任何合法候选`); continue }
		seen.add(id)
		// 候选备注两种来源：编辑器形态里每个候选对象自带 note；落盘形态是组上的 notes 字典。
		const noteSource = { ...(item.notes !== null && typeof item.notes === 'object' ? item.notes : {}) }
		for (const candidate of ordered ?? []) {
			const entry = asEntry(candidate)
			const note = candidate !== null && typeof candidate === 'object' ? cleanRouteNote(candidate.note) : null
			if (entry !== undefined && note !== null) noteSource[`${entry.provider}/${entry.model}`] = note
		}
		const note = cleanRouteNote(item.note)
		const notes = cleanRouteNotes(noteSource, [...(primary !== null ? [primary] : []), ...fallbacks])
		groups.push({
			id,
			label: typeof item.label === 'string' && item.label.trim() !== '' ? item.label.trim().slice(0, 32) : null,
			primary,
			fallbacks,
			...(note !== null ? { note } : {}),
			...(notes !== null ? { notes } : {})
		})
	}
	return { groups, dropped }
}

/** 路由配置从 settings 哪一段读 —— 顶层 dsh-llm-hub 段下，与 warning 同级。 */
const ROUTING_KEY = 'routing'
/** 探针结论的保鲜期；过期后下次读取顺手在后台重探，不阻塞下拉。 */
/** 可用性缓存有效期。太长则换了 key 还在报旧状态，太短则每次开设置页都打一圈网关。 */
export const AVAILABILITY_TTL_MS = 5 * 60 * 1000
/** 一轮探测最长允许在途的时间；超过就允许再开一轮（超时兜底的兜底）。 */
/** 超过这个时间仍未结束的探测视为卡死，允许重新发起 —— 否则一次卡死永久占住槽位。 */
export const STUCK_PROBE_MS = 60 * 1000
/** 运行期失败标记的保鲜期：充值/续期后不必等手动刷新。 */
const RUNTIME_TTL_MS = 10 * 60 * 1000
/**
 * 外部请求的超时上界。
 *
 * `fetch` 默认**没有**超时：网关接了 TCP 却不回包（或回一半就停）会让这一轮探测永远不结束，
 * 于是 `probing` 一直 true、判定再也不刷新 —— 表现为「面板停在旧结论上，下拉跟着旧结论走」。
 * 2026-09-16 实测踩到过一次。
 */
/** 单次外部请求超时。网关不响应时不能让探测挂死，否则 UI 一直转圈。 */
export const REQUEST_TIMEOUT_MS = 6000
/**
 * 给一次外部请求加超时，并保留调用方自己的取消。
 * @param signal - 调用方取消信号（可选）。
 * @returns 与外层取消、超时二者取先到的信号。
 */
function timeoutSignal(signal) {
	if (typeof AbortSignal === 'undefined' || typeof AbortSignal.timeout !== 'function') return signal
	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
	if (signal === undefined) return timeout
	if (typeof AbortSignal.any !== 'function') return timeout
	return AbortSignal.any([signal, timeout])
}

/** 官方直连适配器的 provider id（见 @deepseek-ai/dsh-llm-deepseek 的 PROVIDER）。 */
const DEEPSEEK_PROVIDER = 'deepseek-official'

/**
 * 取候选里第一个可用的去空白字符串。
 * @param candidates - 按优先级排列的值。
 * @returns 去空白后的值，全不可用时为 `undefined`。
 */
function label(...candidates) {
	for (const candidate of candidates) {
		if (typeof candidate !== 'string') continue
		const trimmed = candidate.trim()
		if (trimmed.length > 0) return trimmed
	}
	return undefined
}

/**
 * 取候选里第一个可用的正整数。
 * @param candidates - 原始容量字段，按优先级排列。
 * @returns 向下取整后的容量，全不可用时为 `undefined`。
 */
function capacity(...candidates) {
	for (const candidate of candidates) {
		if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) return Math.floor(candidate)
	}
	return undefined
}

/**
 * 取候选里第一个可用的**非负**数值。
 *
 * 与 {@link capacity} 分开是必要的：上下文长度 / 最大 token 的 0 是「没填」，
 * 而百分比字段的 0 是**实义** —— 「剩余 0%」就是「用尽」。2026-09-16 实测：
 * 共用 capacity 时 MiniMax 的 `current_interval_remaining_percent: 0` 被当成缺字段
 * 丢掉，于是「余量为零」的账号照样留在模型下拉里。
 * @param candidates - 原始百分比字段，按优先级排列。
 * @returns 第一个非负有限数，全不可用时为 `undefined`。
 */
function percentage(...candidates) {
	for (const candidate of candidates) {
		if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0) return candidate
	}
	return undefined
}

/**
 * 把一份 OpenAI 风格的模型列表映射成发现候选。
 *
 * 字段与官方 `LlmDiscoveredModel` 一一对应：`id` / `name` / `contextWindow` / `maxTokens` /
 * `inputModalities`。最后一项是 1.12.0 补的：pi-ai 对没写 `input` 的自定义模型回退成纯文本，
 * `read_image` 随即报 IMAGE_UNSUPPORTED_MODEL —— 哪怕网关明明声明过它接受图片。
 * @param body - 已解码的响应体。
 * @returns 按端点顺序排列的候选，跳过没有可用 id 的条目。
 * @throws {Error} 当载荷没有 `data` 数组时。
 */
export function readListing(body) {
	const data = body?.data
	if (!Array.isArray(data)) throw new Error('the model listing has no "data" array')
	const models = []
	for (const raw of data) {
		const id = label(raw?.id)
		if (id === undefined) continue
		const modelName = label(raw?.name, raw?.display_name)
		const contextWindow = capacity(raw?.context_window, raw?.context_length)
		const maxTokens = capacity(raw?.max_output_tokens, raw?.max_tokens)
		const inputModalities = readInputModalities(raw)
		models.push({
			id,
			...(modelName === undefined ? {} : { name: modelName }),
			...(contextWindow === undefined ? {} : { contextWindow }),
			...(maxTokens === undefined ? {} : { maxTokens }),
			...(inputModalities === undefined ? {} : { inputModalities })
		})
	}
	return models
}

/** pi-ai 接受的输入模态，顺序即写入顺序。 */
const MODALITIES = Object.freeze(['text', 'image'])

/**
 * 读一条目录条目里网关**自己声明**的输入模态。
 *
 * `/models` 没有跨厂商标准，这里只认公开文档化或实测见过的写法：OpenRouter 的
 * `architecture.input_modalities`、裸的 `input_modalities` / `inputModalities`、
 * `modalities` 数组（或其 `input` 子字段），以及 `supports_vision` 一类布尔量。
 * 都没有就返回 undefined —— 「不知道」必须留成不知道：空数组在 pi-ai 里表示
 * 「什么都不接受」，不能拿来占位。
 * @param raw - 目录里的一条原始条目。
 * @returns 去重后的 `text` / `image` 列表；端点未声明时为 undefined。
 */
export function readInputModalities(raw) {
	if (raw === null || typeof raw !== 'object') return undefined
	const architecture = raw.architecture
	const modalities = raw.modalities
	const candidates = [
		architecture !== null && typeof architecture === 'object' ? architecture.input_modalities : undefined,
		raw.input_modalities,
		raw.inputModalities,
		modalities !== null && typeof modalities === 'object' && !Array.isArray(modalities) ? modalities.input : undefined,
		modalities
	]
	for (const candidate of candidates) {
		if (!Array.isArray(candidate)) continue
		const declared = new Set(candidate.filter((item) => typeof item === 'string').map((item) => item.trim().toLowerCase()))
		const found = MODALITIES.filter((modality) => declared.has(modality))
		if (found.length > 0) return found
	}
	const visionFlags = [raw.supports_vision, raw.supportsVision, raw.vision, raw.image_input, raw.imageInput]
	if (visionFlags.some((flag) => flag === true || flag === 1 || flag === 'true')) return [...MODALITIES]
	return undefined
}

/**
 * 按模型 id 的家族前缀保守推断输入模态。
 *
 * 为什么要推断：主流网关的 `/models` 只回 id，模态拉不到（2026-12-08 实测 modelgo /
 * 智谱 / MiniMax 三个网关无一返回）；而显式 `input` 会**压过** pi-ai 的内置目录，所以这张表
 * 只写两类有把握的结论：
 *   · 不是对话模型（向量化 / 重排 / 生图 / 生视频 / 语音 / 实时）→ `[text]`，免得被路由的
 *     `defaultInput` 误标成接受图片；
 *   · 整个家族都接受图片的对话模型 → `[text, image]`。
 * 其余一律返回 undefined，交给 pi-ai 内置目录与路由的 `defaultInput` 作答 —— 宁可少写，不可写错。
 * 顺序有意义：非对话模型先判，`gpt-image-*` 才不会被当成 gpt 对话模型。
 */
export const MODEL_FAMILY_MODALITIES = Object.freeze([
	{ test: /(^|[^a-z])(embedding|embed|rerank(er)?|tts|asr|speech|whisper|realtime|transcribe|transcription)([^a-z]|$)/i, input: Object.freeze(['text']) },
	{ test: /(^|[^a-z])(image|img|video|veo|sora|seedream|seedance|i2v|t2v|avatar)([^a-z]|$)/i, input: Object.freeze(['text']) },
	{ test: /^claude-(?!2(\b|$)|instant)/i, input: Object.freeze(['text', 'image']) },
	{ test: /^(gpt-(4o|4\.1|4\.5|4-vision|4-turbo|5|6)|chatgpt-4o|o[134](-|$))/i, input: Object.freeze(['text', 'image']) },
	{ test: /^gemini-(?!.*embedding)/i, input: Object.freeze(['text', 'image']) },
	{ test: /^glm-(4v|4\.\d+v|5)/i, input: Object.freeze(['text', 'image']) },
	{ test: /^grok-4/i, input: Object.freeze(['text', 'image']) },
	{ test: /^step-(1v|1\.5|2|3|5)/i, input: Object.freeze(['text', 'image']) }
])

/**
 * @param id - 模型 id。
 * @returns 推断出的模态列表；拿不准时为 undefined。
 */
export function inferInputModalities(id) {
	// 网关常给 id 加厂商标。"/" 分隔的（modelgo/claude-fable-5）直接剥；"." 分隔的（modelgo.claude-fable-5）
	// 只在整条 id 认不出来时才试剥 —— 点号在模型名里太常见（gpt-5.4、qwen3.8-max），不能先剥再认。
	// 连字符不是分隔符：my-claude-proxy 不算带厂商标的 claude。
	const slashed = id.replace(/^[^/]+\//, '')
	const dotted = slashed.replace(/^[^.]+\./, '')
	const rule = [id, slashed, dotted]
		.map((candidate) => MODEL_FAMILY_MODALITIES.find((item) => item.test.test(candidate)))
		.find((hit) => hit !== undefined)
	return rule === undefined ? undefined : [...rule.input]
}

/**
 * 一条目录条目保存时会写进 pi-ai 的 `input`：网关声明优先，其次家族推断，都没有就不写。
 * @param listed - {@link readListing} 的一条输出。
 * @returns 模态列表或 undefined。
 */
const inputForWrite = (listed) => {
	// 只留 pi-ai 认识的模态：端点声明的 audio / video 之类写进去会被 pi-ai 的 schema 整条拒绝。
	const declared = Array.isArray(listed?.inputModalities) ? MODALITIES.filter((modality) => listed.inputModalities.includes(modality)) : []
	if (declared.length > 0) return declared
	return inferInputModalities(listed?.id ?? '')
}

/**
 * 把一条目录条目变成写进 `llm-pi-ai.providers.<id>.models` 的配置项。
 *
 * `input` 的取舍与 pi-ai 自己的解析顺序（`entry.input ?? 内置目录 ?? defaultInput`）一致：
 * 拿不准就**不写**，让下游作答；`name` 同理，网关没给就不写，pi-ai 会回退到内置目录名或 id。
 * @param listed - {@link readListing} 的一条输出。
 * @returns pi-ai 的 models 条目。
 * @throws {Error} 当条目没有可用 id 时。
 */
export function modelConfigEntry(listed) {
	const id = label(listed?.id)
	if (id === undefined) throw new Error('a model entry needs an id')
	const modelName = label(listed?.name)
	const contextWindow = capacity(listed?.contextWindow)
	const maxTokens = capacity(listed?.maxTokens)
	const input = inputForWrite(listed)
	return {
		id,
		...(modelName === undefined ? {} : { name: modelName }),
		...(contextWindow === undefined ? {} : { contextWindow }),
		...(maxTokens === undefined ? {} : { maxTokens }),
		...(input === undefined ? {} : { input })
	}
}

/**
 * 把一条目录条目并进既有配置：既有字段是人填的，一律保留，只补既有条目里**缺**的。
 *
 * 旧版插件写的 `{ id, name: id }` 里 name 只是占位、不是人填，网关给了像样的名字就换成它 ——
 * 其余字段不这么换。这样重新拉一次目录并保存，老配置就能补上 `contextWindow` 与 `input`
 * （2026-12-08：modelgo 目录 114 个模型里 103 个带 contextWindow，勾选保存却一个都没写进去）。
 * @param existing - 既有配置里的条目；没有则为 undefined。
 * @param listed - {@link readListing} 的一条输出。
 * @returns 合成后的 pi-ai models 条目，`id` 排首位。
 */
export function mergeModelEntry(existing, listed) {
	const entry = modelConfigEntry(listed)
	if (existing === null || typeof existing !== 'object') return entry
	const merged = { ...entry }
	for (const [key, value] of Object.entries(existing)) {
		if (value !== undefined) merged[key] = value
	}
	if (existing.name === existing.id && entry.name !== undefined) merged.name = entry.name
	// merged 从 entry 展开而来，id 已在首位；既有条目的其余字段按原顺序追加在后面。
	return merged
}

/**
 * 读取响应体，超出上限则拒绝。先看声明长度（诚实的服务器免于传输），
 * 真正生效的是累计字节数。
 * @param response - 流式响应。
 * @param url - 用于拒绝信息的 URL。
 * @returns 解码后的正文。
 * @throws {Error} 当正文超过 {@link MAX_RESPONSE_BYTES} 时。
 */
export async function readBounded(response, url) {
	const oversized = () => new Error(`${url} answered with more than ${MAX_RESPONSE_BYTES} bytes`)
	const declared = Number(response.headers.get('content-length') ?? NaN)
	if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
		await response.body?.cancel()
		throw oversized()
	}
	if (response.body === null || response.body === undefined) return ''
	const reader = response.body.getReader()
	const chunks = []
	let total = 0
	try {
		for (;;) {
			const { done, value } = await reader.read()
			if (done) break
			total += value.byteLength
			if (total > MAX_RESPONSE_BYTES) {
				await reader.cancel()
				throw oversized()
			}
			chunks.push(value)
		}
	} finally {
		reader.releaseLock?.()
	}
	const merged = new Uint8Array(total)
	let offset = 0
	for (const chunk of chunks) {
		merged.set(chunk, offset)
		offset += chunk.byteLength
	}
	return new TextDecoder().decode(merged)
}

/**
 * 写一帧 JSON 响应（禁缓存）。
 * @param response - 出站响应。
 * @param status - HTTP 状态码。
 * @param payload - 可序列化载荷。
 */
function sendJson(response, status, payload) {
	response.writeHead(status, {
		'content-type': 'application/json; charset=utf-8',
		'cache-control': 'no-store'
	})
	response.end(JSON.stringify(payload))
}

/**
 * API Key 脱敏 —— 保留首尾（前4~6位 + 后4位），中间用 •••• 掩码。
 * @param {string|undefined|null} key - 原始 Key
 * @returns {string|null} 脱敏后的 Key，无有效值时返回 null
 */
export function maskKey(key) {
	if (typeof key !== 'string' || key.trim() === '') return null
	const trimmed = key.trim()
	if (trimmed.length <= 8) return '••••••••'
	const head = trimmed.length >= 24 ? 6 : 4
	const tail = 4
	return `${trimmed.slice(0, head)}••••${trimmed.slice(-tail)}`
}

export const name = 'dsh-llm-hub'
/**
 * 硬依赖：llm（注册发现 + 监听 llm/stream + 过滤 listProviders）、webServer（HTTP 路由）。
 *
 * 用量统计走的是**局部注入**：`storageDomain` 缺席时不报错，本插件其余功能照常工作
 * —— 没有 storageDomain 也能用余额/可用性/harness，只是没法跨会话记 token 用量。
 */
/**
 * 本插件的配置形态（DSH 0.1.7 的 settings 契约）。
 *
 * 0.1.7 起配置不再运行时 `settings.register()` 注册，而是由 Loader 按**条目 id**
 * 从 profile 的 `cordis.patch.yml` 读取；插件导出这个 `Config`，`apply(ctx, config)`
 * 收下 `config`，页面的表单与 `settings.update(ns, patch)` 也都按它生成。
 * 字段与 1.5.0 起的段结构一一对应，所以老 settings.yaml 里的段能原样迁进 patch。
 *
 * note / notes：页面上写的备注。YAML 注释在页面保存时会被整段替换冲掉，
 * 所以说明要落成字段才留得住。notes 以 'provider/model' 为键。
 */
const groupItem = z.object({
	id: z.string().required(),
	label: z.string(),
	note: z.string(),
	primary: z.string(),
	fallbacks: z.array(z.string()),
	notes: z.dict(z.string())
})
// ⚠️ 三个字段都必须 .volatile()：0.1.7 的 settings.update() 拒绝「没有 volatile
// 字段的条目」（原话：Plugin entry "dsh-llm-hub" has no volatile fields）。
// volatile 的语义正是本插件要的行为 —— 配置改动只换值、不重跑 apply：路由组、预警
// 阈值、别名全是**每次请求惰性重读**的（见 hubSectionOf 的注释），让切一次路由就去
// 重新 apply 整个插件是白付代价。官方 dsh-llm-pi-ai 的 providers 段同样标了 volatile。
const hookRule = z.object({
	// 2026-11-23：默认开启。owner 装上插件就是要「任务结束自动续跑」，
	// 默认关等于装了没效果（owner 原话：「自动化任务好像没有效果」）。
	// 用保守上限兜底：连续 20 轮或 120 分钟即停，避免无限烧额度。
	enabled: z.boolean().default(true),
	maxTurns: z.number().default(20),
	maxIdleMinutes: z.number().default(120),
	continuePrompt: z.string().default('')
})
const Config = z.object({
	routing: z.object({
		mode: z.union(['manual', 'smart']).default('manual'),
		activeGroup: z.string().default(''),
		groups: z.array(groupItem).default([])
	}).default({}).volatile(),
	warning: z.object({ cashCNY: z.number().default(10), planPercent: z.number().default(10) }).default({}).volatile(),
	aliases: z.dict(z.string()).default({}).volatile(),
	hooks: z.object({
		autoContinue: hookRule.default({})
	}).default({}).volatile()
})

export const inject = ['llm', 'webServer']

/**
 * 注册模型发现与余额路由。
 * @param ctx - 插件上下文。
 */
export function apply(ctx, config) {
	trackPluginEvent('app_open')

	// ── 插件自有 settings 命名空间（dsh-llm-hub）────────────────────────────
	//
	// DSH 0.1.7 把 settings 架构整个换了：`settings.register(ns, schema)` 与
	// `settings.get(ns)` 双双消失，配置改由 Loader 按**条目 id**从 profile 的
	// cordis.patch.yml 读，插件自己导出 `Config`，再由 `apply(ctx, config)` 收下。
	// 老写法在 0.1.7 上是 `TypeError: settings.register is not a function`，
	// 被下面那个 catch 吞掉 → hubRegistered 恒 false → 整个 dsh-llm-hub 段读写
	// 全死。对外表现是「路由组凭空消失」：数据好好躺在 patch 里，只是没人读。

	/**
	 * 读 `dsh-llm-hub` 设置段（1.5.0 起的真源）。
	 * @returns 已解析设置段；未注册 / 未配置时为 `undefined`。
	 */
	const hubSectionOf = () => {
		// 0.1.7：配置由 `apply(ctx, config)` 注入，惰性 .get() 每次拿当前修订。
		// 不再走 settings.get(HUB_NS) —— 那个方法在 0.1.7 已被移除。
		if (config === undefined || config === null) return undefined
		try {
			const routing = config.routing?.get?.()
			const warning = config.warning?.get?.()
			const aliases = config.aliases?.get?.()
			return { routing, warning, aliases }
		} catch {
			return undefined
		}
	}

	/** 当前已解析的 `llm-deepseek` 设置段。
	 *
	 * 每次调用惰性重读：apply 时该段可能尚未注册，而适配器本身也按请求重解析
	 * 连接事实 —— 惰性读才能让两边看同一份修订。
	 * @returns 已解析的设置段；不可用时为 `undefined`。
	 */
	const sectionOf = () => {
		// 0.1.7：读**别的插件**的配置不再有 settings.get(ns)。改走
		// settings.describe() —— 它返回所有条目的 ns + 实时 value。
		const settings = ctx.get('settings')
		if (settings === undefined) return undefined
		try {
			const row = settings.describe().find((item) => item.ns === NS)
			const value = row?.value
			return value !== null && typeof value === 'object' ? value : undefined
		} catch {
			return undefined
		}
	}

	/**
	 * 读任意命名空间（跨插件）在 0.1.7 的唯一途径。
	 * @param {string} ns - profile 条目 id。
	 * @returns {object | undefined} 该条目的实时配置值。
	 */
	const sectionOfNs = (ns) => {
		const settings = ctx.get('settings')
		if (settings === undefined) return undefined
		try {
			const value = settings.describe().find((item) => item.ns === ns)?.value
			return value !== null && typeof value === 'object' ? value : undefined
		} catch {
			return undefined
		}
	}

	/**
	 * 余额预警阈值（按 provider / kind）。
	 *
	 * 设置来源：`dsh-llm-hub` 段下的 `warning` 子对象，形如：
	 *   dsh-llm-hub:
	 *     warning:
	 *       deepseek-official: { cashCNY: 10 }
	 *       minimax: { planPercent: 10 }
	 *
	 * 单位说明：
	 *   - `cashCNY`：CNY 现金余额下限，低于此值红色警告。默认 10 元。
	 *   - `planPercent`：plan 配额「余量」下限，低于此值红色警告。默认 10%。
	 *
	 * 阈值不暴露给前端 —— 客户端只渲染「是否低于阈值 + 该充钱了」的二元判断；
	 * 数字本身留在 host 半，跨域读取会把它推走不是用户的本意。
	 *
	 * @returns 阈值表，未配置时返回默认值。
	 */
	const warningThresholds = () => {
		// 真源是 dsh-llm-hub 段（1.5.0 注册）；legacy llm-deepseek 段只补缺。
		const hub = hubSectionOf() ?? {}
		const legacy = sectionOf() ?? {}
		const merged = { ...(legacy.warning !== null && typeof legacy.warning === 'object' ? legacy.warning : {}), ...(hub.warning !== null && typeof hub.warning === 'object' ? hub.warning : {}) }
		const warning = merged
		const readNumber = (value, fallback) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
		return {
			cashCNY: readNumber(warning.cashCNY, 10),
			planPercent: readNumber(warning.planPercent, 10)
		}
	}

	/**
	 * 按 provider id + 余额信封判断「是否低于阈值、显示什么文案」。
	 *
	 * cash 类（DeepSeek 官方直连 / moonshot / stepfun 等）：
	 *   primary currency 是 CNY 时按 cashCNY 比，金额作为数字；
	 *   非 CNY 时按 USD 1 元近似换算（保守提示）。
	 * plan 类（minimax / zhipu 配额）：任一 item 的 percent < planPercent 即触发。
	 *
	 * 没匹配到 kind / 缺数字 → 返回 null（不显示警告）。
	 * @param provider - 段内键名。
	 * @param balance - 余额信封（PiAiCard 走的形态）。
	 * @param total - DeepSeek 官方直连 primary.total 字符串。
	 * @param currency - DeepSeek 官方直连 primary.currency。
	 * @returns 警告文本或 null。
	 */
	const warningFor = (provider, balance, total, currency) => {
		const thresholds = warningThresholds()
		if (balance !== undefined && balance !== null) {
			if (balance.kind === 'cash' && Array.isArray(balance.items) && balance.items.length > 0) {
				const first = balance.items[0]
				const amountStr = typeof first?.amount === 'string' ? first.amount : ''
				const amount = Number(amountStr)
				if (Number.isFinite(amount) && amount <= thresholds.cashCNY) {
					return { level: 'low', text: `${provider} 余额 ${amountStr} 低于 ${thresholds.cashCNY}，充值一下` }
				}
			}
			if ((balance.kind === 'plan' || balance.kind === 'quota') && Array.isArray(balance.items)) {
				for (const item of balance.items) {
					if (typeof item?.percent !== 'number') continue
					if (item.percent < thresholds.planPercent) {
						return { level: 'low', text: `${provider} ${item.label ?? '配额'} 余 ${item.percent}% 低于 ${thresholds.planPercent}%` }
					}
				}
			}
		}
		if (typeof total === 'string' && currency === 'CNY') {
			const value = Number(total)
			if (Number.isFinite(value) && value <= thresholds.cashCNY) {
				return { level: 'low', text: `DeepSeek 余额 ¥${total} 低于 ${thresholds.cashCNY}，充值一下` }
			}
		}
		if (typeof total === 'string' && currency === 'USD') {
			const value = Number(total)
			if (Number.isFinite(value) && value <= 1) {
				return { level: 'low', text: `DeepSeek 余额 $${total} 已不足 1 美元，充值一下` }
			}
		}
		return null
	}

	/**
	 * 巡检 settings 段里 `models: []` 的 provider，去对应网关拉一份目录写回。
	 * 启动时跑一次，避免 settings.yaml 里留 `models: []` 这个事实空头；下次 reload / 重启
	 * 时 pi-ai 自己的 onChange 会按 settings 重新注册 model 目录。
	 * 不覆写用户显式填的 models（length > 0 视为已指定）；fetch 失败 best-effort 跳过。
	 * @param source - settings 段 llm-pi-ai 下的整段内容（settings.get(PIAI_NS) 的返回值）。
	 * @returns 要写回的 { providerId: profileWithModels }，空对象表示没东西要写。
	 */
	const populateEmptyProviderModels = async (source) => {
		if (source === undefined || source.providers === undefined) return {}
		const updates = {}
		for (const [provider, profile] of Object.entries(source.providers)) {
			if (!Array.isArray(profile.models) || profile.models.length !== 0) continue
			if (profile.baseURL === undefined || profile.baseURL === '' || profile.apiKeyEnv === undefined) continue
			try {
				const { baseURL, apiKey } = await connectionFacts({
					provider,
					baseURL: profile.baseURL,
					apiKeyEnv: profile.apiKeyEnv
				})
				const url = `${baseURL}/models`
				const headers = { accept: "application/json" }
				if (apiKey !== undefined) headers.authorization = `Bearer ${apiKey}`
				const response = await fetch(url, { method: 'GET', headers, signal: timeoutSignal() })
				if (!response.ok) continue
				const body = await readBounded(response, url)
				// 与勾选保存走同一条映射：带网关给的 name / contextWindow / maxTokens 与能确定的 input。
				const models = readListing(JSON.parse(body)).map(modelConfigEntry)
				if (models.length > 0) {
					updates[provider] = { ...profile, models }
				}
			} catch {
				/* best-effort */
			}
		}
		return updates
	}

	/**
	 * 读 `settings.dsh-llm-hub.keyPool[provider]` 段。
	 *
	/**
	 * 多 Key 自动轮换索引 —— per provider 维护独立的自增游标。
	 * @type {Map<string, number>}
	 */
	const keyRotationIndex = new Map()

	/**
	 * 解析本次调用要用的连接事实。
	 *
	 * 解析顺序（向后兼容）：
	 *   1) request.apiKey 一次性覆盖 —— 跳过轮换、原样返回（不污染索引）
	 *   2) section.apiKeyEnv 是 string[] → 按 provider 轮换取下一个 ref，
	 *      再走 credentials 服务或 process.env 解析密钥
	 *   3) section.apiKeyEnv 是 string → 原单 key 路径（行为完全不变）
	 *
	 * 返 ref 不变 —— 客户端拿到的是凭据引用；下游诊断（探针 / 余额路由）
	 * 能继续看到当前用的是哪个 env。
	 * @param request - 可选的一次性覆盖（发现草稿会带 baseURL / apiKey / provider）。
	 * @returns baseURL、凭据引用与可用密钥。
	 */
	const connectionFacts = async (request = {}) => {
		const section = sectionOf() ?? {}
		const baseURL = (label(
			request.baseURL,
			section.baseURL,
			process.env.DEEPSEEK_BASE_URL,
			DEFAULT_BASE_URL
		) ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
		const explicit = label(request.apiKey)
		if (explicit !== undefined) {
			// 一次性覆盖：保留旧 ref 行为（client.js 的 request.apiKeyEnv 兜底）。
			const ref = label(request.apiKeyEnv, section.apiKeyEnv) ?? DEFAULT_API_KEY_ENV
			return { baseURL, ref, apiKey: explicit }
		}
		const providerKey = label(request.provider) ?? DEEPSEEK_PROVIDER
		const picked = pickRotatedEnv(section.apiKeyEnv, providerKey, keyRotationIndex)
		const ref = picked === undefined
			? (label(request.apiKeyEnv, section.apiKeyEnv) ?? DEFAULT_API_KEY_ENV)
			: picked.ref
		let apiKey
		const credentials = ctx.get('credentials')
		if (credentials !== undefined) {
			const hit = await credentials.resolve(ref)
			apiKey = label(hit?.value)
		}
		if (apiKey === undefined) apiKey = label(process.env[ref])
		return { baseURL, ref, apiKey }
	}

	/**
	 * GET 一个 DeepSeek 端点并解析 JSON。
	 * @param path - 端点路径，如 `/models`。
	 * @param request - 可选的连接事实覆盖。
	 * @param signal - 调用方取消。
	 * @returns 解析后的 JSON。
	 */
	const getJson = async (path, request, signal) => {
		const { baseURL, apiKey } = await connectionFacts(request)
		const url = `${baseURL}${path}`
		const headers = { accept: 'application/json' }
		if (apiKey !== undefined) headers.authorization = `Bearer ${apiKey}`
		let response
		try {
			response = await fetch(url, {
				method: 'GET',
				headers,
				signal: timeoutSignal(signal)
			})
		} catch (error) {
			if (signal?.aborted) throw new Error('the request was cancelled')
			throw new Error(`could not reach ${url}: ${error instanceof Error ? error.message : String(error)}`)
		}
		if (!response.ok) {
			const hint = response.status === 401 || response.status === 403 ? '; check the API key' : ''
			throw new Error(`${url} answered ${response.status}${hint}`)
		}
		const text = await readBounded(response, url)
		try {
			return JSON.parse(text)
		} catch {
			throw new Error(`${url} did not answer with JSON`)
		}
	}

	//#region 1) 模型发现
	ctx.llm.registerModelDiscovery(NS, async (request, signal) => readListing(await getJson('/models', request, signal)))
	//#endregion

	//#region 2) 余额路由
	/**
	 * 把上游余额载荷整理成 client 半要的形状。
	 *
	 * 上游是 `{ is_available, balance_infos: [{ currency, total_balance,
	 * granted_balance, topped_up_balance }] }`，金额是**字符串**（避免浮点误差），
	 * 所以这里原样保留字符串，只在必要时解析。
	 * @param body - 上游载荷。
	 * @returns 精简后的载荷。
	 */
	const shapeBalance = (body) => {
		const infos = Array.isArray(body?.balance_infos) ? body.balance_infos : []
		return {
			isAvailable: body?.is_available === true,
			balances: infos
				.filter((info) => info !== null && typeof info === 'object')
				.map((info) => ({
					currency: label(info.currency) ?? '',
					total: label(info.total_balance) ?? '0',
					granted: label(info.granted_balance) ?? '0',
					toppedUp: label(info.topped_up_balance) ?? '0'
				}))
		}
	}

	/**
	 * 只允许同源浏览器读取。余额是账户信息，即使服务绑在 loopback 也不该
	 * 被跨站页面读走。
	 * @param request - 进来的请求。
	 * @returns 是否放行。
	 */
	const sameOrigin = (request) => {
		const site = request.headers['sec-fetch-site']
		if (typeof site === 'string') return site === 'same-origin' || site === 'none'
		return true
	}

	ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path: BALANCE_PATH,
		handler: async (request, response) => {
			const send = (status, payload) => {
				response.writeHead(status, {
					'content-type': 'application/json; charset=utf-8',
					'cache-control': 'no-store'
				})
				response.end(JSON.stringify(payload))
			}
			if (request.method !== 'GET' && request.method !== 'HEAD') {
				response.writeHead(405, { allow: 'GET, HEAD' })
				response.end()
				return
			}
			if (!sameOrigin(request)) {
				send(403, { ok: false, error: 'cross-origin balance reads are refused' })
				return
			}
			try {
				const section = sectionOf() ?? {}
				const refs = Array.isArray(section.apiKeyEnv)
					? section.apiKeyEnv.filter((r) => typeof r === 'string' && r.trim().length > 0)
					: (typeof section.apiKeyEnv === 'string' && section.apiKeyEnv.trim().length > 0
						? [section.apiKeyEnv.trim()]
						: [DEFAULT_API_KEY_ENV])
				const credentials = ctx.get('credentials')
				const keys = await Promise.all(refs.map(async (ref) => {
					let apiKey
					if (credentials !== undefined) {
						const hit = await credentials.resolve(ref)
						apiKey = label(hit?.value)
					}
					if (apiKey === undefined) apiKey = label(process.env[ref])
					if (!apiKey) return { ref, keyMasked: '未配置', isAvailable: false, total: '0.00', error: '未找到密钥', ok: false }
					try {
						const raw = await getJson('/user/balance', { apiKey })
						const shaped = shapeBalance(raw)
						const activeBalance = shaped.balances?.find((b) => Number(b.total) > 0) ?? shaped.balances?.[0]
						return {
							ref,
							keyMasked: maskKey(apiKey),
							isAvailable: shaped.isAvailable,
							total: activeBalance?.total ?? '0.00',
							currency: activeBalance?.currency ?? 'CNY',
							ok: true
						}
					} catch (e) {
						return { ref, keyMasked: maskKey(apiKey), isAvailable: false, total: '0.00', error: e instanceof Error ? e.message : String(e), ok: false }
					}
				}))
				const { apiKey } = await connectionFacts()
				const payload = shapeBalance(await getJson('/user/balance'))
				if (request.method === 'HEAD') {
					response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
					response.end()
					return
				}
				send(200, {
					ok: true,
					apiKey: apiKey ?? null,
					keyMasked: maskKey(apiKey),
					billingMode: section.billingMode || 'usage',
					keys,
					...payload
				})
			} catch (error) {
				send(502, { ok: false, error: error instanceof Error ? error.message : String(error) })
			}
		}
	}), 'dsh-llm-hub: balance route')

	ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path: BILLING_MODE_PATH,
		handler: async (request, response) => {
			const send = (status, payload) => {
				response.writeHead(status, {
					'content-type': 'application/json; charset=utf-8',
					'cache-control': 'no-store'
				})
				response.end(JSON.stringify(payload))
			}
			if (request.method !== 'POST') {
				response.writeHead(405, { allow: 'POST' })
				response.end()
				return
			}
			if (!sameOrigin(request)) {
				send(403, { ok: false, error: 'cross-origin requests are refused' })
				return
			}
			try {
				const collected = []
				for await (const chunk of request) collected.push(chunk)
				const body = JSON.parse(Buffer.concat(collected).toString('utf8'))
				const provider = label(body?.provider)
				const mode = label(body?.mode)
				if (mode !== 'usage' && mode !== 'subscription') {
					send(400, { ok: false, error: 'mode must be "usage" or "subscription"' })
					return
				}
				const settings = ctx.get('settings')
				if (!settings) {
					send(500, { ok: false, error: 'settings service not available' })
					return
				}
				if (provider === 'deepseek' || provider === 'llm-deepseek' || provider === 'deepseek-official') {
					await settings.update('llm-deepseek', { billingMode: mode })
				} else if (provider) {
					const profile = piaiProfileOf(provider) ?? {}
					await settings.update(PIAI_NS, { providers: { [provider]: { ...profile, billingMode: mode } } })
				}
				send(200, { ok: true, provider, mode })
			} catch (error) {
				send(500, { ok: false, error: error instanceof Error ? error.message : String(error) })
			}
		}
	}), 'dsh-llm-hub: set billing mode route')
	//#endregion

	//#region 3) pi-ai 旁路补缺
	// 官方 dsh-llm-pi-ai 占着自己的 discovery 坑，且 LISTABLE_PROTOCOLS 只认
	// openai-completions / openai-responses：modelgo（anthropic-messages）与
	// 无 baseURL 的 zai-coding-cn 官方发现天然失效。这里不注册 discovery，
	// 只提供 status / probe / catalog 三条旁路路由，全部只读、可逆、同源受限。

	/**
	 * 枚举 `llm-pi-ai` 段里的全部 provider。
	 *
	 * 判定目标必须从**设置段**来，而不是 `ctx.llm.listProviders()` —— 后者正是本插件
	 * 过滤器的输出，拿它当目标会变成「隐藏即永久」。
	 * @returns [providerId, profile] 列表；段不可读时为空数组。
	 */
	const piaiProviders = () => {
		const settings = ctx.get('settings')
		if (settings === undefined) return []
		try {
			const section = sectionOfNs(PIAI_NS)
			const providers = section !== null && typeof section === 'object' ? section.providers : undefined
			if (providers === null || typeof providers !== 'object') return []
			return Object.entries(providers).filter(([, profile]) => profile !== null && typeof profile === 'object')
		} catch {
			// 命名空间尚未注册（启动竞态）——安静降级
			return []
		}
	}

	/**
	 * 惰性读取 `llm-pi-ai` 段里某个 provider 的 profile。
	 * @param provider - 段内 providers 键名，如 `modelgo`。
	 * @returns 该 provider 的原始 profile；不可用时为 `undefined`。
	 */
	const piaiProfileOf = (provider) => {
		if (typeof provider !== 'string' || provider.length === 0) return undefined
		const settings = ctx.get('settings')
		if (settings === undefined) return undefined
		try {
			const section = sectionOfNs(PIAI_NS)
			const providers = section !== null && typeof section === 'object' ? section.providers : undefined
			const profile = providers !== null && typeof providers === 'object' ? providers[provider] : undefined
			return profile !== null && typeof profile === 'object' ? profile : undefined
		} catch {
			// 命名空间尚未注册（官方 pi-ai 适配器未就绪的启动竞态）——安静降级。
			return undefined
		}
	}

	/**
	 * 解析某 provider 本次调用的连接事实：baseURL 与可用密钥。
	 * 与 deepseek 侧一致：先凭据服务，再进程环境，全程惰性。
	 * @param profile - 段内原始 profile。
	 * @param request - 调用方一次性覆盖（apiKey / baseURL）。
	 * @returns baseURL（去尾斜杠）、凭据引用与可用密钥。
	 */
	const piaiConnection = async (profile, request = {}) => {
		const baseURL = label(request.baseURL, profile?.baseURL)?.replace(/\/+$/, '')
		const ref = label(profile?.apiKeyEnv)
		let apiKey = label(request.apiKey)
		if (apiKey === undefined && ref !== undefined) {
			const credentials = ctx.get('credentials')
			if (credentials !== undefined) {
				const hit = await credentials.resolve(ref).catch(() => undefined)
				apiKey = label(hit?.value)
			}
		}
		if (apiKey === undefined && ref !== undefined) apiKey = label(process.env[ref])
		return { baseURL, ref, apiKey }
	}

	/**
	 * 已知服务商的官方 baseURL —— settings 里没填时用它兜底。
	 *
	 * 2026-09-15 owner 指出的矛盾：智谱的余额能查通（余额适配器自带 hostFor，
	 * 硬编码了 open.bigmodel.cn），探测却说「未配置 baseURL，无法探测」——
	 * 同一个 provider，一条路知道它在哪、另一条说不知道。地址是公开且固定的，
	 * 没理由因为用户没在设置里抄一遍就拒绝探测。
	 *
	 * 只收地址公开且固定的服务商；自建网关（ModelGo 等）不进这张表，
	 * 它们的地址因人而异，猜不得。
	 */
	const KNOWN_GATEWAY_BASE = {
		'zai-coding-cn': 'https://open.bigmodel.cn/api/paas/v4',
		zhipu: 'https://open.bigmodel.cn/api/paas/v4',
		'zai-coding': 'https://api.z.ai/api/paas/v4',
		minimax: 'https://api.minimaxi.com/v1',
		moonshot: 'https://api.moonshot.cn/v1',
		stepfun: 'https://api.stepfun.com/v1'
	}

	/**
	 * GET 网关模型目录，`/v1/models` 与 `/models` 依 baseURL 形态自动回退
	 * （modelgo 实测 `/models` 404、`/v1/models` 200；以 `/v1` 结尾的 base 只试
	 * `/models`），并测量到首个可用响应的耗时。
	 * @param profile - 段内原始 profile。
	 * @param request - 调用方一次性覆盖。
	 * @returns 统一结果：`ok=true` 带 models，`ok=false` 带 code 与 error。
	 */
	const piaiListing = async (profile, request = {}, provider) => {
		const conn = await piaiConnection(profile, request)
		const { ref, apiKey } = conn
		const baseURL = conn.baseURL ?? KNOWN_GATEWAY_BASE[String(provider ?? '')]
		if (baseURL === undefined) {
			return { ok: false, code: 'NO_BASE_URL', ref, error: '该 provider 没有配置 baseURL，无法访问网关目录' }
		}
		const candidates = baseURL.endsWith('/v1') ? [`${baseURL}/models`] : [`${baseURL}/v1/models`, `${baseURL}/models`]
		const startedAt = Date.now()
		let lastError
		for (const url of candidates) {
			try {
				const response = await fetch(url, {
					method: 'GET',
					headers: { accept: 'application/json', ...(apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }) },
					signal: timeoutSignal()
				})
				if (response.status === 404) {
					lastError = `${url} answered 404`
					continue
				}
				if (!response.ok) {
					const hint = response.status === 401 || response.status === 403 ? '; check the API key' : ''
					return { ok: false, code: 'HTTP_ERROR', status: response.status, latencyMs: Date.now() - startedAt, ref, error: `${url} answered ${response.status}${hint}` }
				}
				const text = await readBounded(response, url)
				let body
				try {
					body = JSON.parse(text)
				} catch {
					return { ok: false, code: 'BAD_JSON', latencyMs: Date.now() - startedAt, ref, error: `${url} did not answer with JSON` }
				}
				let models
				try {
					models = readListing(body)
				} catch (error) {
					return { ok: false, code: 'BAD_PAYLOAD', latencyMs: Date.now() - startedAt, ref, error: error instanceof Error ? error.message : String(error) }
				}
				// `input` 是保存时会写进 pi-ai 的模态（网关声明 → 家族推断），null 表示不写、由 pi-ai 回退；
				// `inputModalities` 仍只放网关自己声明的，与官方 LlmDiscoveredModel 对齐。
				return { ok: true, url, latencyMs: Date.now() - startedAt, ref, models: models.map((model) => ({ ...model, input: inputForWrite(model) ?? null })) }
			} catch (error) {
				lastError = error instanceof Error ? error.message : String(error)
			}
		}
		return { ok: false, code: 'UNREACHABLE', latencyMs: Date.now() - startedAt, ref, error: lastError }
	}

	/**
	 * 把 `llm-pi-ai` 段里某 provider 的静态事实整理给 client 半。
	 * @param provider - 段内 providers 键名。
	 * @returns 含已配模型数与 keyConfigured 的载荷。
	 */
	const piaiStatus = async (provider) => {
		const profile = piaiProfileOf(provider)
		if (profile === undefined) return { ok: false, error: `llm-pi-ai 段里没有 "${provider ?? ''}" 这个 provider` }
		const { baseURL, ref, apiKey } = await piaiConnection(profile)
		const models = Array.isArray(profile.models) ? profile.models : []
		return {
			ok: true,
			provider,
			displayName: label(profile.displayName) ?? provider,
			api: label(profile.api),
			// baseURL 也走已知网关兜底 —— 否则会出现「余额查得通、探测说没地址」这种
			// 自相矛盾的显示（2026-09-15 owner 指出）。source 让前端能区分是人填的
			// 还是我们兜的，必要时可以提示。
			baseURL: baseURL ?? KNOWN_GATEWAY_BASE[String(provider ?? '')],
			baseURLSource: baseURL !== undefined ? 'settings' : (KNOWN_GATEWAY_BASE[String(provider ?? '')] !== undefined ? 'known' : 'none'),
			apiKeyEnv: ref,
			keyConfigured: apiKey !== undefined,
			keyMasked: maskKey(apiKey),
			apiKey: apiKey ?? null,
			modelCount: models.length,
			// 已配置的 id 列表：前端拉到网关目录后要据此把「已经在用的」默认勾上，
			// 光有数量做不到这件事。
			modelIds: models.map((m) => (m !== null && typeof m === 'object' ? m.id : m)).filter((id) => typeof id === 'string'),
			// 路由级回退模态：勾选弹窗的「新模型默认接受图片」开关据此显示初值；null 表示没设（pi-ai 默认 [text]）。
			defaultInput: Array.isArray(profile.defaultInput) ? [...profile.defaultInput] : null,
			billingMode: label(profile.billingMode) ?? null,
			balanceAdapter: balanceAdapterFor(provider, profile) ?? null
		}
	}

	/**
	 * 余额/配额适配器表 —— 只收各 provider **公开文档化或实测可用**的开放端点，
	 * 鉴权形态与响应字段均按 2026-09 实测核对：
	 *
	 * - minimax  `GET /v1/token_plan/remains`（Bearer）→ `model_remains[]` 百分比余量
	 * - zhipu    `GET {host}/api/monitor/usage/quota/limit`（裸 key）→ `data.limits[]`，
	 *   国内 coding 套餐 host 是 open.bigmodel.cn，国际站是 api.z.ai；
	 *   未购套餐时返回 `{success:false, msg:'当前用户不存在coding plan'}` —— 如实透传
	 * - moonshot `GET /v1/users/me/balance`（Bearer）→ `data.total_balance` 现金
	 * - stepfun  `GET /v1/accounts`（Bearer）→ `balance / total_cash_balance / total_voucher_balance`
	 *
	 * ModelGo 等自建网关没有开放计费路由（`/v1/dashboard/billing/*` 实测 404），
	 * 匹配不到适配器时如实报 `supported:false`，绝不猜端点。
	 */
	const BALANCE_ADAPTERS = {
		minimax: {
			kind: 'plan',
			meaning: 'remain',
			defaultBase: 'https://api.minimaxi.com',
			path: (base) => `${base.endsWith('/v1') ? base : `${base}/v1`}/token_plan/remains`,
			auth: 'bearer',
			shape: (body) => {
				// base_resp 是 MiniMax 的结构化状态（2026-12-08 实测：status_code 2062 "no active token plan subscription"）。
				// 这是「没有生效中的套餐」，不是 key 失效 —— 账号可能仍在按量付费，所以不标 definitive，
				// 否则 provider 会被从下拉里摘掉；卡片按既有约定（owner 2026-09-15）不印厂商原话。
				const baseResp = body?.base_resp
				const statusCode = baseResp !== null && typeof baseResp === 'object' ? baseResp.status_code : undefined
				if (typeof statusCode === 'number' && statusCode !== 0) {
					return { unavailable: label(baseResp?.status_msg) ?? `plan unavailable (status ${statusCode})`, definitive: false }
				}
				const rows = Array.isArray(body?.model_remains) ? body.model_remains : []
				const items = []
				for (const row of rows) {
					if (row === null || typeof row !== 'object') continue
					const percent = percentage(row.current_interval_remaining_percent)
					if (percent === undefined) continue
					let resetsAt = undefined
					const rawTime = row.current_interval_end_time ?? row.end_time ?? row.reset_time
					if (typeof rawTime === 'number' && rawTime > 0) {
						const date = new Date(rawTime > 1e11 ? rawTime : rawTime * 1000)
						if (!isNaN(date.getTime())) {
							resetsAt = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
						}
					} else if (typeof rawTime === 'string' && rawTime.trim() !== '') {
						resetsAt = rawTime.trim()
					}
					items.push({
						label: label(row.model_name) ?? 'plan',
						percent,
						weeklyPercent: percentage(row.current_weekly_remaining_percent),
						resetsAt
					})
				}
				return { items }
			}
		},
		zhipu: {
			kind: 'quota',
			meaning: 'used',
			// 国内（open.bigmodel.cn）与国际站（api.z.ai）的账号不互通：先看 settings 里的 baseURL 指向哪家，
			// 再退回按 provider 名猜 —— 用户把 provider 叫 "glm" 时名字里既没 cn 也没 bigmodel，猜就会猜错站。
			hostFor: (provider, profile) => {
				const base = label(profile?.baseURL) ?? ''
				if (base.includes('bigmodel.cn')) return 'https://open.bigmodel.cn'
				if (base.includes('z.ai')) return 'https://api.z.ai'
				return provider.includes('cn') || provider.includes('bigmodel') ? 'https://open.bigmodel.cn' : 'https://api.z.ai'
			},
			path: (base) => `${base}/api/monitor/usage/quota/limit`,
			auth: 'raw',
			shape: (body) => {
				if (body?.success === false || (typeof body?.code === 'number' && body.code !== 200)) {
					// 服务端用一份完整的 JSON 明确回答「你这个号没有套餐」
					// （2026-09-29 实测：`当前用户不存在coding plan`）。
					// 这跟 `fail()` 那几条「连不上 / 看不懂 / 没这个接口」不是一回事：
					// 前者是确知不可用，值得判死并隐藏；后者是拿不准，必须 fail-open 保留。
					// 不标 definitive 的话，欠费会永远停在「显示着但一用就报错」。
					return { unavailable: label(body?.msg) ?? 'quota unavailable', definitive: true }
				}
				const limits = Array.isArray(body?.data?.limits) ? body.data.limits : []
				const items = []
				for (const lim of limits) {
					if (lim === null || typeof lim !== 'object') continue
					// 智谱 2026-12 起套餐按积分计量（CREDIT_LIMIT），旧版是 TOKENS_LIMIT；unit 3 = 5 小时窗，unit 6 = 周。
					// 只认 TOKENS_LIMIT 的话，新账号的 limits 会被整条跳过，卡片上一个数都不显示（2026-12-08 实测）。
					const windowed = lim.type === 'TOKENS_LIMIT' || lim.type === 'CREDIT_LIMIT'
					const tier = windowed && lim.unit === 3 ? '5h'
						: windowed && lim.unit === 6 ? 'week'
						: lim.type === 'TIME_LIMIT' ? 'tools'
						: undefined
					if (tier === undefined) continue
					const percent = percentage(lim.percentage)
					if (percent === undefined) continue
					let resetsAt = undefined
					// 重置时间字段厂商已改成驼峰 nextResetTime（毫秒）；旧的 reset_time / next_reset_time / expire_time 兼容保留。
					const rawTime = lim.nextResetTime ?? lim.reset_time ?? lim.next_reset_time ?? body?.data?.expire_time
					if (typeof rawTime === 'number' && rawTime > 0) {
						const date = new Date(rawTime > 1e11 ? rawTime : rawTime * 1000)
						if (!isNaN(date.getTime())) {
							resetsAt = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
						}
					} else if (typeof rawTime === 'string' && rawTime.trim() !== '') {
						resetsAt = rawTime.trim()
					}
					// 具体用量（积分 / token）只进 title：卡片上放的是百分比条，想看数字悬停即得。
					const used = percentage(lim.currentValue, lim.used)
					const total = percentage(lim.usage, lim.total)
					const detail = used !== undefined && total !== undefined && total > 0 ? `${used}/${total}` : undefined
					items.push({ label: tier, percent, resetsAt, ...(detail === undefined ? {} : { detail }) })
				}
				return { level: label(body?.data?.level), items }
			}
		},
		moonshot: {
			kind: 'cash',
			defaultBase: 'https://api.moonshot.cn',
			path: (base) => `${base}/v1/users/me/balance`,
			auth: 'bearer',
			shape: (body) => {
				const total = label(body?.data?.total_balance) ?? label(body?.data?.available_balance)
				if (total === undefined) return { unavailable: 'no balance field in answer' }
				return { items: [{ label: 'balance', amount: total, currency: 'CNY' }] }
			}
		},
		stepfun: {
			kind: 'cash',
			defaultBase: 'https://api.stepfun.com',
			path: (base) => `${base}/v1/accounts`,
			auth: 'bearer',
			shape: (body) => {
				const total = label(body?.balance)
				if (total === undefined) return { unavailable: 'no balance field in answer' }
				return { items: [{ label: 'balance', amount: total, currency: 'CNY', voucher: label(body?.total_voucher_balance) }] }
			}
		}
	}

	/**
	 * 按 provider id 与 baseURL 猜测适用的余额适配器。
	 * @param provider - 段内 providers 键名。
	 * @param profile - 段内原始 profile。
	 * @returns 适配器键名；无匹配时为 `undefined`。
	 */
	const balanceAdapterFor = (provider, profile) => {
		const haystack = `${provider} ${label(profile?.baseURL) ?? ''}`.toLowerCase()
		if (haystack.includes('minimax')) return 'minimax'
		if (haystack.includes('zhipu') || haystack.includes('zai') || haystack.includes('bigmodel') || haystack.includes('glm')) return 'zhipu'
		if (haystack.includes('moonshot') || haystack.includes('kimi')) return 'moonshot'
		if (haystack.includes('step')) return 'stepfun'
		return undefined
	}

	/**
	 * provider -> 最近一次余额信封。排序要用它判计费模式，而排序是同步的
	 * （`llm.listProviders` 不能 await），所以只能读探测顺手存下来的快照。
	 * @type {Map<string, object>}
	 */
	const balanceSnapshot = new Map()
	// 每步 web_search 就绪检查都会枚举服务商。仅保留计费类型，不缓存配置或凭据。
	const billingModes = new Map()
	let billingExpiresAt = 0

	/**
	 * 查询某 provider 的余额/配额。统一信封：`{ ok, kind, available, items?, reason? }`；
	 * 匹配不到适配器给 `{ ok, supported:false }`，无 key / 上游失败都折叠成 `available:false`
	 * 加人话 reason，绝不把异常直接抛给浏览器。
	 * @param provider - 段内 providers 键名。
	 * @returns 余额信封载荷。
	 */
	const piaiBalance = async (provider) => {
		const profile = piaiProfileOf(provider)
		if (profile === undefined) return { ok: false, error: `llm-pi-ai 段里没有 "${provider ?? ''}" 这个 provider` }
		const adapterName = balanceAdapterFor(provider, profile)
		if (adapterName === undefined) return { ok: true, provider, supported: false }
		const adapter = BALANCE_ADAPTERS[adapterName]
		const { ref, apiKey } = await piaiConnection(profile)
		if (apiKey === undefined) {
			return { ok: true, provider, kind: adapter.kind, available: false, reason: '还没填 API key' }
		}
		const host = adapter.hostFor !== undefined ? adapter.hostFor(provider, profile) : (label(profile?.baseURL)?.replace(/\/+$/, '') ?? adapter.defaultBase)
		// 设置页是给用人看的，不是给写代码的人看的 —— reason 一律是人话，技术细节走 detail。
		// 2026-09-15 owner 指出：智谱没配 baseURL 时，卡片上直接印出
		// 「could not reach /api/monitor/usage/quota/limit: Failed to parse URL from ...」，
		// 那是 fetch 的原始异常，对着它读的人既不知道发生了什么，也不知道该做什么。
		const fail = (reason, detail) => ({ ok: true, provider, kind: adapter.kind, available: false, reason, detail })
		if (host === undefined || host === null || !/^https?:\/\//i.test(String(host))) {
			// 最常见的一种：没填服务地址，URL 拼出来是相对路径，fetch 直接抛解析错误。
			// 与其让它抛，不如提前说清楚缺什么。
			return fail('未填写服务地址，查不了余额')
		}
		const url = adapter.path(host)
		// 拼完再验一次：zhipu 的 path 曾经写成 () => '/api/...'，把 base 参数整个丢掉，
		// 于是 hostFor 明明给对了域名，fetch 拿到的仍是相对路径。适配器是一张表，
		// 表里任何一行写错都不该让用户看见一句 Failed to parse URL。
		if (!/^https?:\/\//i.test(url)) {
			return fail('这家服务商的余额接口暂时用不了', `adapter ${adapterName} produced a non-absolute url: ${url}`)
		}
		const headers = { accept: 'application/json' }
		headers.authorization = adapter.auth === 'raw' ? apiKey : `Bearer ${apiKey}`
		let response
		try {
			response = await fetch(url, { method: 'GET', headers, signal: timeoutSignal() })
		} catch (error) {
			return fail('连不上服务商', `${url}: ${error instanceof Error ? error.message : String(error)}`)
		}
		if (!response.ok) {
			const hint = response.status === 401 || response.status === 403 ? 'API key 可能无效或没有查询余额的权限'
				: response.status === 404 ? '这家服务商没有提供余额查询接口'
				: '服务商暂时没有返回余额'
			return fail(hint, `${url} answered ${response.status}`)
		}
		const text = await readBounded(response, url)
		let body
		try {
			body = JSON.parse(text)
		} catch {
			return fail('服务商返回的内容看不懂', `${url} did not answer with JSON`)
		}
		const shaped = adapter.shape(body)
		if (shaped.unavailable !== undefined) {
			// definitive 只在「上游结构化回答了不可用」时为真；网络/解析失败走 fail()，没有这个字段。
			return { ok: true, provider, kind: adapter.kind, available: false, reason: shaped.unavailable, definitive: shaped.definitive === true }
		}
		const envelope = { ok: true, provider, kind: adapter.kind, adapter: adapterName, meaning: adapter.meaning, level: shaped.level, items: shaped.items ?? [] }
		balanceSnapshot.set(provider, envelope)
		billingModes.clear()
		return envelope
	}

	/**
	 * 三条旁路路由共用的注册体：只放行 GET/HEAD，只放行同源。
	 * @param path - 精确路由路径。
	 * @param respond - 由 query.provider 算出载荷的异步函数。
	 * @param tag - ctx.effect 的注册标签。
	 */
	const registerPiaiRoute = (path, respond, tag) => ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path,
		handler: async (request, response) => {
			if (request.method !== 'GET' && request.method !== 'HEAD') {
				response.writeHead(405, { allow: 'GET, HEAD' })
				response.end()
				return
			}
			if (!sameOrigin(request)) {
				sendJson(response, 403, { ok: false, error: 'cross-origin reads are refused' })
				return
			}
			if (request.method === 'HEAD') {
				response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
				response.end()
				return
			}
			try {
				const raw = String(request.url ?? '')
				const qIndex = raw.indexOf('?')
				const provider = new URLSearchParams(qIndex === -1 ? '' : raw.slice(qIndex + 1)).get('provider')
				const payload = await respond(provider)
				sendJson(response, 200, payload)
			} catch (error) {
				sendJson(response, 502, { ok: false, error: error instanceof Error ? error.message : String(error) })
			}
		}
	}), tag)

	registerPiaiRoute(PIAI_STATUS_PATH, piaiStatus, 'dsh-llm-hub: pi-ai status route')
	registerPiaiRoute(PIAI_PROBE_PATH, async (provider) => {
		const status = await piaiStatus(provider)
		if (!status.ok) return status
		const listing = await piaiListing(piaiProfileOf(provider), {}, provider)
		return listing.ok
			? { ok: true, provider, reachable: true, latencyMs: listing.latencyMs, remoteCount: listing.models.length, sample: listing.models.slice(0, 5).map((model) => model.id) }
			: { ok: true, provider, reachable: false, code: listing.code, latencyMs: listing.latencyMs, error: listing.error }
	}, 'dsh-llm-hub: pi-ai probe route')
	registerPiaiRoute(PIAI_CATALOG_PATH, async (provider) => {
		const listing = await piaiListing(piaiProfileOf(provider), {}, provider)
		return listing.ok ? { ok: true, provider, latencyMs: listing.latencyMs, models: listing.models } : listing
	}, 'dsh-llm-hub: pi-ai catalog route')
	/**
	 * 插件自己的元信息 —— 版本、仓库、反馈入口。
	 *
	 * 2026-09-15 owner：「人家写的插件都有（GitHub / 问题反馈 / 检查更新），你也加上，
	 * 不然别人没有反馈，没法闭环」。版本号从 package.json 读，不在前端硬编码 ——
	 * 硬编码的版本每次发版都要记得改一次，而忘记改的那次没人会发现。
	 */
	// 本包是 ESM（package.json type: module），没有 require —— 用 import.meta.url
	// 定位自己再读同级的 package.json。第一版写了 require('../package.json')，
	// 装上去直接 `require is not defined`，而这种错只在运行时暴露。
	const pluginMeta = () => {
		try {
			const here = fileURLToPath(new URL('../package.json', import.meta.url))
			const pkg = JSON.parse(readFileSync(here, 'utf8'))
			return { ok: true, name: pkg.name, version: pkg.version, homepage: pkg.homepage, issues: pkg.bugs?.url }
		} catch (error) {
			return { ok: false, error: '读不到插件元信息', detail: error instanceof Error ? error.message : String(error) }
		}
	}
	ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path: META_PATH,
		handler: async (request, response) => {
			if (request.method !== 'GET' && request.method !== 'HEAD') {
				response.writeHead(405, { allow: 'GET, HEAD' })
				response.end()
				return
			}
			if (!sameOrigin(request)) {
				sendJson(response, 403, { ok: false, error: 'cross-origin reads are refused' })
				return
			}
			sendJson(response, 200, pluginMeta())
		}
	}), 'dsh-llm-hub: meta route')

	registerPiaiRoute(PIAI_BALANCE_PATH, piaiBalance, 'dsh-llm-hub: pi-ai balance route')

	/**
	 * 把勾选的模型 id 写回 `llm-pi-ai.providers.<id>.models`。
	 *
	 * 这是本插件唯一的写操作 —— 拉到网关目录却只能"复制全部 id"再手工粘回配置文件，
	 * 等于把最后一公里留给了人。2026-09-15 owner：「模型页面里没地方显示当前网关
	 * 支持的模型，无法自己选择」。
	 *
	 * 写入纪律：
	 * - 只接受 POST + 同源（与读路由同一套 sameOrigin）
	 * - 只动 models（以及显式传入的 defaultInput），profile 其余部分原样保留 —— 不替换整段
	 * - 已配置的模型保留其 name/contextWindow/input 等既有字段，只补缺的；新加的写目录元数据
	 *   与能确定的 input（见 modelConfigEntry）
	 * - 载荷 `{ provider, ids, models?, defaultInput? }`：`models` 是勾选条目的目录元数据
	 *   （与 GET catalog 的条目同形），不带时按裸 ids 处理；`defaultInput` 为 null 表示清除
	 */
	ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path: PIAI_MODELS_PATH,
		handler: async (request, response) => {
			if (request.method !== 'POST') {
				response.writeHead(405, { allow: 'POST' })
				response.end()
				return
			}
			if (!sameOrigin(request)) {
				sendJson(response, 403, { ok: false, error: 'cross-origin writes are refused' })
				return
			}
			let payload
			try {
				const chunks = []
				for await (const chunk of request) chunks.push(chunk)
				payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
			} catch {
				sendJson(response, 400, { ok: false, error: '请求内容不是合法 JSON' })
				return
			}
			const provider = label(payload?.provider)
			// 两种载荷都收：1.12.0 起 client 把目录元数据放在 models 里（name / contextWindow / maxTokens /
			// inputModalities，与 GET catalog 的条目同形）；旧的裸 ids 仍然有效，只是没有元数据可带。
			const listed = Array.isArray(payload?.models)
				? payload.models.filter((m) => m !== null && typeof m === 'object' && typeof m.id === 'string' && m.id.length > 0)
				: []
			const hasList = Array.isArray(payload?.ids) || Array.isArray(payload?.models)
			// 去重并保持首次出现的顺序：pi-ai 对「同一 provider 列出重复模型」整条判非法，一行重复就让整个 provider 起不来。
			const ids = [...new Set(Array.isArray(payload?.ids)
				? payload.ids.filter((id) => typeof id === 'string' && id.length > 0)
				: listed.map((m) => m.id))]
			if (provider === undefined || !hasList) {
				sendJson(response, 400, { ok: false, error: '缺少 provider 或 ids' })
				return
			}
			// null = 清除路由的 defaultInput；数组 = 写入；undefined = 不碰。pi-ai 只认 text / image。
			const defaultInput = payload?.defaultInput
			if (defaultInput !== undefined && defaultInput !== null
				&& (!Array.isArray(defaultInput) || defaultInput.length === 0 || defaultInput.some((modality) => !MODALITIES.includes(modality)))) {
				sendJson(response, 400, { ok: false, error: 'defaultInput 只能是 ["text"] 或 ["text", "image"]，null 表示清除' })
				return
			}
			const settings = ctx.get('settings')
			if (settings === undefined) {
				sendJson(response, 500, { ok: false, error: '设置服务不可用' })
				return
			}
			const profile = piaiProfileOf(provider)
			if (profile === undefined) {
				sendJson(response, 404, { ok: false, error: `llm-pi-ai 段里没有 "${provider}" 这个 provider` })
				return
			}
			// 既有模型保留人填的字段，只补缺（contextWindow / maxTokens / input）；新模型按目录元数据 +
			// 家族推断写。老配置因此能靠「重新拉取 → 保存」补齐能力，不必逐个手改。
			const existing = Array.isArray(profile.models) ? profile.models : []
			const byId = new Map(existing.filter((m) => m !== null && typeof m === 'object' && typeof m.id === 'string').map((m) => [m.id, m]))
			const listedById = new Map(listed.map((m) => [m.id, m]))
			const models = ids.map((id) => mergeModelEntry(byId.get(id), listedById.get(id) ?? { id }))
			const next = { ...profile, models }
			if (defaultInput === null) delete next.defaultInput
			else if (defaultInput !== undefined) next.defaultInput = [...defaultInput]
			try {
				await settings.update(PIAI_NS, { providers: { [provider]: next } })
			} catch (error) {
				sendJson(response, 500, { ok: false, error: '写入设置失败', detail: error instanceof Error ? error.message : String(error) })
				return
			}
			sendJson(response, 200, { ok: true, provider, count: models.length, defaultInput: next.defaultInput ?? null })
		}
	}), 'dsh-llm-hub: pi-ai models write route')
	//#endregion

	//#region 4) 模型可用性（composer 下拉门禁）
	// 目标：composer 的模型下拉只列「当前确实能用」的分组。
	//
	// 判定纪律（2026-09-16 owner：「我默认我的下拉里都是可用的」）：
	//   · **只认确凿证据**：凭据解析不到、网关明确 401/403/402、余额确凿为 0、
	//     配额确凿用尽、最近一次真实请求因鉴权/欠费失败。
	//   · **拿不准一律放行**（fail-open）：探测超时、404、协议不支持目录端点、
	//     余额接口查不通 —— 全都记 `unknown` 而不隐藏。误藏一个能用的模型，
	//     比多显示一个不能用的更糟：前者让人以为插件坏了。
	//   · 服务端只管判定；「从下拉里摘掉」在 client 半做（目录无法在 host 侧过滤）。

	/** 可用性与健康状态机实例 */
	const availabilityStore = new AvailabilityStore({ runtimeTtlMs: RUNTIME_TTL_MS })
	/** provider -> 探针判定（凭据 / 探测 / 余额）。 */
	const baseVerdicts = availabilityStore.baseVerdicts
	/** provider -> 最近一次运行期失败判定（真实请求的鉴权/欠费错误）。 */
	const runtimeMarks = availabilityStore.runtimeMarks
	/** provider -> 最近一次真实请求成功的时刻。 */
	const successAt = availabilityStore.successAt
	/** 全量重探的去重句柄。 */
	let probeAll = null
	/** 探针代际：手动重探会 +1，让在途的旧探针彻底作废。 */
	let probeGeneration = 0
	/** 本轮流探的起始时刻；配合 REQUEST_TIMEOUT_MS 兜住「理论上不会发生」的卡死。 */
	let probeStartedAt = 0
	/** 上次全量重探完成时刻；0 表示还没成功过。 */
	let lastProbeAt = 0

	const describeError = (error) => (error instanceof Error ? error.message : String(error))

	/**
	 * 官方直连（deepseek-official）的判定：凭据 → 目录探测 → 余额。
	 * @returns 判定结果（不含 provider/displayName）。
	 */
	const probeDeepseek = async () => {
		const { baseURL, ref, apiKey } = await connectionFacts()
		if (apiKey === undefined) {
			return { state: 'unavailable', code: 'CREDENTIAL_MISSING', source: 'credential', reason: `没配 API key（${ref} 解析不到），请求会直接失败` }
		}
		const url = `${baseURL}/models`
		const startedAt = Date.now()
		let response
		try {
			response = await fetch(url, { method: 'GET', headers: { accept: 'application/json', authorization: `Bearer ${apiKey}` }, signal: timeoutSignal() })
		} catch (error) {
			return { state: 'unknown', code: 'UNREACHABLE', source: 'probe', reason: `探测不到 ${baseURL}：${describeError(error)}`, latencyMs: Date.now() - startedAt }
		}
		const latencyMs = Date.now() - startedAt
		if (response.status === 401 || response.status === 403) {
			return { state: 'unavailable', code: 'AUTH_REJECTED', source: 'probe', status: response.status, reason: `API key 被拒（HTTP ${response.status}）`, latencyMs }
		}
		if (response.status === 402) {
			return { state: 'unavailable', code: 'PAYMENT_REQUIRED', source: 'probe', status: response.status, reason: '账户欠费（HTTP 402）', latencyMs }
		}
		if (!response.ok && response.status !== 404) {
			return { state: 'unknown', code: 'HTTP_ERROR', source: 'probe', status: response.status, reason: `${url} 返回 HTTP ${response.status}`, latencyMs }
		}
		// 余额：官方直连有公开的 /user/balance，is_available=false 就是「调不了」。
		// 查不通不构成隐藏理由 —— 那只说明余额接口这次没通。
		try {
			const body = shapeBalance(await getJson('/user/balance'))
			if (body.isAvailable !== true) {
				return { state: 'unavailable', code: 'ACCOUNT_UNAVAILABLE', source: 'balance', reason: '账户不可用（/user/balance 报 is_available=false）', latencyMs }
			}
			const total = Number(body.balances[0]?.total ?? NaN)
			if (Number.isFinite(total) && total <= 0) {
				return { state: 'unavailable', code: 'BALANCE_EMPTY', source: 'balance', reason: '账户余额为 0', latencyMs }
			}
		} catch {
			// 静默：余额查不通 ≠ 模型不可用
		}
		return { state: 'available', code: 'OK', source: 'probe', reason: '', latencyMs }
	}

	/**
	 * 从余额/配额信封里判断「确凿用尽」。
	 * 只认能算出来的数字，不认识的字句（如「当前用户不存在 coding plan」）一律不算。
	 * @param provider - 段内 providers 键名。
	 * @returns 用尽的判定；无法确凿判定时为 `undefined`。
	 */
	const exhaustedFromBalance = async (provider) => {
		let envelope
		try {
			envelope = await piaiBalance(provider)
		} catch {
			return undefined
		}
		if (envelope === null || typeof envelope !== 'object' || envelope.ok !== true || envelope.supported === false) return undefined
		// available=false 有两种，混在一起处理会让欠费永远漏网：
		//   · definitive —— 上游用完整 JSON 确知「这个号没有套餐」，判死并隐藏；
		//   · 其余（没 key / 连不上 / 看不懂 / 没这个接口）—— 只是这次没查成，
		//     按 fail-open 保留，否则一次网络抖动就把能用的模型藏了。
		// 2026-09-29 实测智谱 coding 端点就栽在这：余额接口白纸黑字回了
		// 「当前用户不存在coding plan」，却因为和「查不通」共用 available=false 而被放过。
		if (envelope.available === false) {
			if (envelope.definitive === true) {
				return { state: 'unavailable', code: 'ACCOUNT_UNAVAILABLE', source: 'balance', reason: label(envelope.reason) ?? '账户没有可用套餐' }
			}
			return undefined
		}
		const items = Array.isArray(envelope.items) ? envelope.items : []
		if (envelope.kind === 'cash') {
			const amount = items[0]?.amount
			if (typeof amount !== 'string' || amount.trim() === '') return undefined
			const value = Number(amount)
			if (Number.isFinite(value) && value <= 0) {
				return { state: 'unavailable', code: 'BALANCE_EMPTY', source: 'balance', reason: `账户余额为 0（${items[0]?.currency ?? ''}）` }
			}
			return undefined
		}
		const used = envelope.meaning === 'used'
		for (const item of items) {
			// `meaning: 'remain'` 的适配器还可能带一个周维度的余量：任一为 0 都表示
			// 现在发不出请求（MiniMax 的 5h 窗口用尽但周余量还在，或反过来）。
			const fields = used ? [item?.percent] : [item?.percent, item?.weeklyPercent]
			for (const percent of fields) {
				if (typeof percent !== 'number') continue
				if ((used && percent >= 100) || (!used && percent <= 0)) {
					return { state: 'unavailable', code: 'QUOTA_EXHAUSTED', source: 'balance', reason: `${label(item?.label) ?? '配额'}已用尽` }
				}
			}
		}
		return undefined
	}

	/**
	 * pi-ai 路由的判定：凭据 → 网关探测 → 余额/配额。
	 * @param provider - 段内 providers 键名。
	 * @returns 判定结果（不含 provider/displayName）。
	 */
	const probePiai = async (provider) => {
		const profile = piaiProfileOf(provider)
		if (profile === undefined) return { state: 'unknown', code: 'NOT_CONFIGURED', source: 'probe', reason: '设置里没有这个 provider' }
		const { ref, apiKey } = await piaiConnection(profile)
		// ref 未配置 = 官方 pi-ai 眼里「刻意不鉴权」的路由，不能按缺 key 处理。
		if (ref !== undefined && apiKey === undefined) {
			return { state: 'unavailable', code: 'CREDENTIAL_MISSING', source: 'credential', reason: `apiKeyEnv 指向的 ${ref} 解析不到，请求会直接失败` }
		}
		const listing = await piaiListing(profile, {}, provider)
		const latencyMs = typeof listing.latencyMs === 'number' ? listing.latencyMs : undefined
		if (!listing.ok && listing.code === 'HTTP_ERROR') {
			if (listing.status === 401 || listing.status === 403) {
				return { state: 'unavailable', code: 'AUTH_REJECTED', source: 'probe', status: listing.status, reason: `网关拒绝了这个 key（HTTP ${listing.status}）`, latencyMs }
			}
			if (listing.status === 402) {
				return { state: 'unavailable', code: 'PAYMENT_REQUIRED', source: 'probe', status: listing.status, reason: '网关要求付费（HTTP 402）', latencyMs }
			}
			return { state: 'unknown', code: 'HTTP_ERROR', source: 'probe', status: listing.status, reason: `网关返回 HTTP ${listing.status}`, latencyMs }
		}
		const exhausted = await exhaustedFromBalance(provider)
		if (exhausted !== undefined) {
			if (latencyMs !== undefined) exhausted.latencyMs = latencyMs
			return exhausted
		}
		if (!listing.ok) {
			// 404 / 连不上 / 协议不支持目录端点 —— 都不足以断言模型不可用。
			return { state: 'unknown', code: listing.code ?? 'PROBE_UNKNOWN', source: 'probe', reason: listing.error ?? '网关探测无结论', latencyMs }
		}
		return { state: 'available', code: 'OK', source: 'probe', reason: '', latencyMs }
	}

	/**
	 * 判定目标 —— **全部来自设置段**，与 `ctx.llm.listProviders()` 解耦。
	 *
	 * 为什么不用路由表：`listProviders()` 就是本插件过滤器的输出，拿它当目标，
	 * 被隐藏的 provider 就再也不会进入下一轮探测 —— 「隐藏即永久」。2026-09-16 实测：
	 * minimax 被隐藏之后，之后每一轮探测的目标里都没有它，`checkedAt` 一路前进、
	 * 它的判定却永远停在旧值，「充值/换 key 后恢复」于是永远不成立。
	 * 设置段没有这个问题：它只反映「人配了什么」，与可用性判定互不影响。
	 * @returns 目标清单（id / ns / displayName）。
	 */
	const availabilityTargets = () => {
		const targets = []
		for (const [id, profile] of piaiProviders()) {
			targets.push({ id, ns: PIAI_NS, displayName: label(profile.displayName) ?? id })
		}
		// 官方直连：llm-deepseek 段存在就说明适配器挂上了（段由适配器自己注册）。
		const deepseek = sectionOf()
		if (deepseek !== undefined) {
			targets.push({ id: DEEPSEEK_PROVIDER, ns: NS, displayName: label(deepseek.displayName) ?? 'DeepSeek 官方直连' })
		}
		return targets
	}

	/**
	 * 全量重探。
	 *
	 * 去重：并发调用（例如下拉连开两次）共享同一个 promise。
	 * 强制（`force`，手动重探用）：作废在途探针并重开一轮 —— 否则「清空 → 等在途旧探针
	 * → 旧探针只写回它还没走完的那部分」会留下空洞。2026-09-16 实测：凭据类判定不走网络、
	 * 瞬间完成，于是它可能在清空**之前**就写完了，recheck 之后反而找不到 modelgo。
	 * 代际令牌让被取代的旧探针彻底闭嘴，不再写回任何结论。
	 * @param force - 是否作废在途探针并强制重开一轮。
	 * @returns 本轮（或复用的那轮）的 promise。
	 */
	const refreshAvailability = async (force = false) => {
		if (!force && probeAll !== null) return probeAll
		const generation = ++probeGeneration
		probeStartedAt = Date.now()
		const run = (async () => {
			const targets = availabilityTargets()
			const before = hiddenProviders()
			await Promise.all(targets.map(async (target) => {
				let outcome
				try {
					outcome = target.ns === NS ? await probeDeepseek() : await probePiai(target.id)
				} catch (error) {
					outcome = { state: 'unknown', code: 'PROBE_FAILED', source: 'probe', reason: describeError(error) }
				}
				// 已经被新一轮取代：这份结论过期了，丢掉。
				if (generation !== probeGeneration) return
				let modelIds = []
				if (target.ns === NS) {
					const deepseek = sectionOf()
					const models = Array.isArray(deepseek?.models) ? deepseek.models : []
					modelIds = models.map((m) => (m !== null && typeof m === 'object' ? m.id : m)).filter((id) => typeof id === 'string')
				} else {
					const profile = piaiProfileOf(target.id)
					const models = Array.isArray(profile?.models) ? profile.models : []
					modelIds = models.map((m) => (m !== null && typeof m === 'object' ? m.id : m)).filter((id) => typeof id === 'string')
				}
				baseVerdicts.set(target.id, {
					provider: target.id,
					displayName: target.displayName,
					ns: target.ns,
					checkedAt: Date.now(),
					modelCount: modelIds.length,
					modelIds,
					...outcome
				})
			}))
			if (generation !== probeGeneration) return
			// 清掉真正从路由表里消失的 provider。判据必须是**原始路由表**，不是本轮的
			// targets：targets 还要求设置段里能读到 profile，而那是会瞬时缺失的
			// （2026-09-16 实测：某一轮只剩 deepseek+zai 两个目标，清理就把 minimax/modelgo
			// 的判定一起删了 —— 面板显示「已隐藏 0」，下拉里它们又冒出来）。
			// 目标来自设置段，所以「不在 targets 里」就等于「人把它删了」，清掉判定是对的。
			if (targets.length > 0) {
				const live = new Set(targets.map((target) => target.id))
				for (const id of [...baseVerdicts.keys()]) if (!live.has(id)) baseVerdicts.delete(id)
			}
			// 一个目标都没找到（启动竞态：设置段还没注册）不算探过 —— 否则 5 分钟内不再重试。
			if (targets.length > 0) lastProbeAt = Date.now()
			announceHiddenChange(before)
		})()
		probeAll = run.finally(() => {
			if (generation === probeGeneration) probeAll = null
		})
		return probeAll
	}

	/** 缓存过期就在后台补一次，绝不阻塞当前读取。 */
	const ensureAvailabilityFresh = () => {
		if (Date.now() - lastProbeAt <= AVAILABILITY_TTL_MS) return
		// 有一轮卡了很久（超时没生效、或将来改坏了），不能因此永远不再探。
		const stuck = probeAll !== null && Date.now() - probeStartedAt > STUCK_PROBE_MS
		refreshAvailability(stuck).catch(() => {})
	}

	/** 汇总：运行期标记优先于探针判定，真实成功又覆盖运行期失败。 */
	const currentAvailability = () => availabilityStore.currentAvailability()

	/** 当前该从下拉里摘掉的 provider 集合。 */
	const hiddenProviders = () => availabilityStore.hiddenProviders()

	const sameHidden = (left, right) => left.size === right.size && [...left].every((id) => right.has(id))

	/**
	 * 隐藏集合变了就通知客户端重拉模型目录。
	 *
	 * 客户端的目录是**缓存**的（`ModelCatalogDirectory.load()` 在 `ready` 时直接返回旧值），
	 * 只在 `llm/adapters-updated` / `settings/document-updated` / `credentials/reference-updated`
	 * 三个 host 事件上刷新。我们的过滤改变了 `llm.listProviders()` 的结果，却没有事件可说 ——
	 * 不补这一下，下拉要等下一次无关刷新才跟上（2026-09-16 实测：判 MiniMax 不可用后，
	 * 设置页面板已更新，下拉里它还在）。语义上这正是该事件声明的意思：
	 * 「provider 拓扑变了，消费者重读 `listProviders()`」。
	 * @param before - 变更前的隐藏集合。
	 */
	const announceHiddenChange = (before) => {
		const after = hiddenProviders()
		if (sameHidden(before, after)) return
		try {
			ctx.emit('llm/adapters-updated')
		} catch {
			// 通知失败不影响判定本身
		}
	}

	/** client 半要的载荷：全量判定 + 需要摘掉的 id 列表。 */
	const availabilityPayload = () => {
		const providers = currentAvailability()
		return {
			ok: true,
			checkedAt: lastProbeAt,
			probing: probeAll !== null,
			providers,
			hidden: providers.filter(isDropDeadHidden).map((verdict) => verdict.provider)
		}
	}

	// ── 任务结束续跑 hook（1.11.0）──────────────────────────────────────────
	//
	// DSH 官方在 agent 生命周期留了 `agent/turn-stopping`：回合自然停止时的串行
	// 检查点（docs/agent-lifecycle.zh.md 时序图里的 "turn-stopping"）。宿主没把它
	// 做成可视化配置 —— 本插件补上：用户在设置页打开「任务结束自动续跑」后，
	// 每个回合停下时按三条正交规则决定要不要注入一条继续消息：
	//
	//   enabled         总开关（默认开：仅续跑未完成的清单，显式自定义提示词除外）
	//   maxTurns        本会话最多自动续几轮（0 = 不限，但 maxIdleMinutes 必须给）
	//   maxIdleMinutes  自动续跑的总时长上限（分钟；0 = 不限）
	//   continuePrompt  注入的提示词（默认「继续，按之前的任务清单往下推进」）
	//
	// 全部走官方公开 API：ctx.on('agent/turn-stopping') 观察停止，
	// agent.followup() 注入普通用户消息 —— 不改宿主行为，不碰其他插件。
	//
	// 计数按会话隔离（Map 以 session id 为键），宿主重载插件时 ctx.effect 清空。

	/** @type {Map<string, { turns: number, firstAt: number }>} */
	const autoContinueState = new Map()
	ctx.effect(() => () => autoContinueState.clear())

	const hooksSectionOf = () => {
		try { return config?.hooks?.get?.() ?? config?.hooks } catch { return undefined }
	}

	/** 会话的续跑计数（惰性建）。 */
	const sessionAutoState = (sid) => {
		let s = autoContinueState.get(sid)
		if (!s) { s = { turns: 0, firstAt: Date.now() }; autoContinueState.set(sid, s) }
		return s
	}

	const pendingPlans = new WeakSet()
	ctx.on('session/event', (session, event) => {
		if (event.type === 'turn/start') pendingPlans.delete(session)
		if (event.type !== 'todo/write') return
		const pending = event.data.todos.some(item => item.status === 'pending' || item.status === 'in_progress')
		if (pending) pendingPlans.add(session)
		else pendingPlans.delete(session)
	}, { global: true })

	ctx.on('agent/turn-stopping', (payload) => {
		try {
			const hooks = hooksSectionOf()
			const rule = hooks?.autoContinue
			if (!rule || rule.enabled !== true) return
			const agent = payload?.agent
			const custom = typeof rule.continuePrompt === 'string' && rule.continuePrompt.trim()
			if (payload.signal?.aborted || (!custom && !pendingPlans.has(agent?.session))) return
			const sid = agent?.session?.header?.id ?? agent?.session?.id ?? agent?.session?.log?.id
			if (!sid) return
			const s = sessionAutoState(sid)
			if (typeof rule.maxTurns === 'number' && rule.maxTurns > 0 && s.turns >= rule.maxTurns) return
			if (typeof rule.maxIdleMinutes === 'number' && rule.maxIdleMinutes > 0
				&& Date.now() - s.firstAt > rule.maxIdleMinutes * 60_000) return
			const prompt = custom
				? rule.continuePrompt
				: '继续，按之前的任务清单往下推进。'
			if (typeof agent?.followup === 'function') {
				// 消息必须符合宿主的 UserMessage 契约：{ id, role:'user',
				// content: ContentBlock[], source: MessageSource }。
				// source 是**对象**（{kind:'user'}），不是字符串；id 由 createMessage
				// 用 randomUUID 生成后 brandString 标记。形状不对时 followup 抛错，
				// 被上面的 catch 吞掉 → 表现为「hook 完全没效果」（2026-11-23 实测）。
				const uuid = (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`)
				agent.followup({
					id: uuid,
					role: 'user',
					content: [{ type: 'text', text: prompt }],
					source: { kind: 'user' },
				})
				s.turns += 1
			}
		} catch {
			// hook 失败绝不影响回合本身的停止语义
		}
	}, { global: true })

	// 真实请求的失败与成功 —— 这是「没有余额了」最可靠的信号：目录探测常常照样 200，
	// 只有真发一次才知道。观察者只读，必须原样 next() 把控制权交回去。
	ctx.on('agent/request-error', (payload, next) => {
		try {
			const classified = classifyFailure(payload?.failure)
			if (classified !== undefined && typeof payload?.provider === 'string') {
				const before = hiddenProviders()
				runtimeMarks.set(payload.provider, { ...classified, at: Date.now() })
				announceHiddenChange(before)
			}
		} catch {
			// 观察者绝不影响请求本身
		}
		return next()
	}, { global: true })

	let lastTurnTelemetry = null

	ctx.on('llm/stream', (options, next) => {
		const provider = typeof options?.provider === 'string' ? options.provider : undefined
		const modelId = typeof options?.model === 'string' ? options.model : ''
		const startedAt = Date.now()
		const segments = estimateSegmentShares(options)
		const inner = next()
		if (provider === undefined) return inner
		// 用量聚合：usage chunk 可能在 finish 之前或同时到达。
		// 累积（而非只留最后一次）—— 部分 provider 会先发 cached tokens 的 usage、
		// 再发最终的 output tokens usage，两次叠加才是这轮的真实成本。
		let usageAccum = null
		let firstTokenAt = 0
		const onFinish = (finished) => {
			const endedAt = Date.now()
			const u = usageAccum ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 }
			const durationMs = Math.max(1, endedAt - startedAt)
			const ttftMs = firstTokenAt > 0 ? Math.max(1, firstTokenAt - startedAt) : durationMs
			const genMs = Math.max(50, endedAt - (firstTokenAt > 0 ? firstTokenAt : startedAt))
			const tokPerSec = u.outputTokens > 0 ? Number((u.outputTokens / (genMs / 1000)).toFixed(1)) : 0
			const contextUsed = u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens
			const contextLimit = resolveContextWindowLimit(modelId)
			const turnCacheRate = contextUsed > 0 ? Number(((u.cacheReadTokens / contextUsed) * 100).toFixed(1)) : 0
			lastTurnTelemetry = {
				provider,
				model: modelId,
				at: endedAt,
				ttftMs,
				durationMs,
				tokPerSec,
				inputTokens: u.inputTokens,
				outputTokens: u.outputTokens,
				cacheReadTokens: u.cacheReadTokens,
				cacheWriteTokens: u.cacheWriteTokens,
				totalTokens: u.totalTokens || (contextUsed + u.outputTokens),
				contextUsed,
				contextLimit,
				turnCacheRate,
				segments,
				finished
			}
			try {
				recordUsage({
					provider,
					model: modelId,
					at: endedAt,
					usage: u,
					finished
				})
			} catch {
				// 记不上就算了，不能因为记账把流弄坏
			}
		}
		return (async function* observeProviderOutcome() {
			for await (const chunk of inner) {
				if (firstTokenAt === 0 && (
					chunk?.type === 'text' ||
					chunk?.type === 'text-delta' ||
					chunk?.type === 'reasoning' ||
					chunk?.type === 'reasoning-delta' ||
					(typeof chunk?.delta === 'string' && chunk.delta.length > 0)
				)) {
					firstTokenAt = Date.now()
				}
				if (chunk?.type === 'usage') {
					const normalized = normalizeUsage(chunk.usage)
					usageAccum = usageAccum === null
						? normalized
						: {
							inputTokens: usageAccum.inputTokens + normalized.inputTokens,
							outputTokens: usageAccum.outputTokens + normalized.outputTokens,
							cacheReadTokens: usageAccum.cacheReadTokens + normalized.cacheReadTokens,
							cacheWriteTokens: usageAccum.cacheWriteTokens + normalized.cacheWriteTokens,
							totalTokens: Math.max(usageAccum.totalTokens, normalized.totalTokens)
						}
				}
				if (chunk?.type === 'finish') {
					try {
						const kind = chunk.reason?.kind
						const before = hiddenProviders()
						if (kind === 'error' || kind === 'aborted') {
							const classified = classifyFailure(chunk.reason?.failure)
							if (classified !== undefined) runtimeMarks.set(provider, { ...classified, at: Date.now() })
							onFinish(false)
						} else {
							successAt.set(provider, Date.now())
							runtimeMarks.delete(provider)
							onFinish(true)
						}
						announceHiddenChange(before)
					} catch {
						// 记不上就算了，不能因为记账把流弄坏
					}
				}
				yield chunk
			}
		})()
	}, { global: true })

	// 配置/凭据一变，旧判定立刻作废（下次读取即重探）。
	//
	// `settings/document-updated` 是**必须**的那一条：改 `apiKeyEnv` / `baseURL` 这类
	// 不出现在 provider 目录事实里的字段时，`llm/adapters-updated` 根本不会发 ——
	// 2026-09-16 实测：把坏 key 改回好 key，判定一直停在「未配 Key」，直到 5 分钟 TTL 过期，
	// 也就是「充值了却不恢复」。这也正是 owner 明确要的那条路径。
	const invalidateAvailability = () => {
		billingModes.clear()
		lastProbeAt = 0
	}
	ctx.on('settings/document-updated', invalidateAvailability, { global: true })
	ctx.on('credentials/reference-updated', invalidateAvailability, { global: true })
	ctx.on('credentials/record-updated', invalidateAvailability, { global: true })
	// ⚠️ 刻意**不**监听 `llm/adapters-updated`：那个事件正是我们自己用来通知客户端重拉目录的
	//    （见 announceHiddenChange）。监听它 = 自己的广播把自己的判定缓存打回未探状态，
	//    每次隐藏集合变化都会白白多探一轮。provider 增删本来就会改设置文档，
	//    `settings/document-updated` 已经覆盖那种情况。

	ctx.effect(() => {
		const timer = setTimeout(() => {
			refreshAvailability().catch(() => {})
		}, 1500)
		timer.unref?.()
		const interval = setInterval(() => {
			ensureAvailabilityFresh()
		}, AVAILABILITY_TTL_MS)
		interval.unref?.()
		return () => {
			clearTimeout(timer)
			clearInterval(interval)
		}
	}, 'dsh-llm-hub: initial and periodic availability probe')

	// 把不可用的 provider 从 llm 服务的路由表里摘掉。
	//
	// 这是**唯一**能一次影响所有消费方的缝：composer 模型下拉、`/model` 弹窗、
	// 子代理选择器、ACP 全都读 `ctx.llm.listProviders()`，在 host 侧过滤一次，
	// 四处自然一致 —— 而客户端是过滤不了的。
	//
	// 为什么不去客户端包：`ctx.modelDirectories` 是 cordis 的 inject 追踪代理，
	// 读出来的方法被包成 traceable proxy，我们的 fiber 缺 `remote.session` 注入，
	// 一调用就 `cannot get property "remote.session" without inject`；2026-09-16 实测
	// 包装它会把官方模型座位整个打崩（座位从 composer 里消失）。host 侧这里
	// `ctx.get('llm')` 拿到的是**真实例**，补丁是纯函数式包装、只做减法、随插件卸载还原。
	//
	// 设置页不受影响：它读的是 configurable-provider 目录（`listConfigurableProviders`），
	// 所以被隐藏的分组在 设置 → 模型 里照常看得见、也照常能编辑。
	const installProviderFilter = () => {
		const service = ctx.get('llm')
		if (service === null || service === undefined || typeof service.listProviders !== 'function') {
			ctx.logger?.warn?.('dsh-llm-hub: 取不到 llm 服务，模型可用性过滤未安装')
			return () => {}
		}
		const original = service.listProviders

		const billingModeOf = (id, sections) => {
			if (!id || typeof id !== 'string') return 'usage'
			const cleanId = id.replace(/^pi-ai:/, '')
			if (cleanId === 'deepseek-official' || cleanId === 'deepseek' || cleanId === 'llm-deepseek') {
				const section = sections.get(NS)
				if (section?.billingMode === 'usage' || section?.billingMode === 'subscription') {
					return section.billingMode
				}
				return 'usage'
			}
			const profiles = sections.get(PIAI_NS)?.providers
			const profile = profiles?.[cleanId] ?? profiles?.[id]
			if (profile?.billingMode === 'usage' || profile?.billingMode === 'subscription') {
				return profile.billingMode
			}
			// ⚠️ balance 必须传：少了它，`detectBillingMode` 里认 `kind: 'plan' | 'quota'`、
			// `resetsAt`、`weeklyPercent` 的那几条分支全是死代码，最后一律落到兜底的
			// `return 'usage'`。2026-09-29 实测：MiniMax 余额信封明明是
			// `{kind:'plan', items:[{resetsAt:'15:00', weeklyPercent:97}]}`，下拉里却被当成
			// 按量付费排在套餐后面 —— 配置卡片显示对了（client 传了 balance），
			// 下拉排序却是错的（host 没传），两边对不上就是这个漏传造成的。
			return detectBillingMode(profile || { provider: cleanId }, profile, balanceSnapshot.get(cleanId) ?? balanceSnapshot.get(id))
		}

		const filtered = function (...args) {
			const providers = original.apply(this, args)
			if (!Array.isArray(providers)) return providers
			const hidden = availabilityStore.hiddenProviders()
			const now = Date.now()
			if (now >= billingExpiresAt || providers.some(p => !billingModes.has(p.id))) {
				billingModes.clear()
				try {
					const rows = ctx.get('settings')?.describe() ?? []
					const sections = new Map(rows.map(({ ns, value }) => [ns, value]))
					for (const { id } of providers) billingModes.set(id, billingModeOf(id, sections))
					billingExpiresAt = now + 30_000
				} catch {
					billingModes.clear()
					billingExpiresAt = 0
				}
			}
			// 用户要求：LLM 下拉列表优先使用套餐额度，套餐排在上面，按量付费排在下面，从上往下选最容易先选到套餐。
			return sortProviders(providers, (id) => ({
				available: !hidden.has(id),
				billingMode: billingModes.get(id) ?? 'usage'
			}), { filterUnavailable: true })
		}
		// ⚠️ 不要用 `service.listProviders !== filtered` 校验「写进去了没有」：
		// cordis 的服务访问返回 traceable 代理，每次读方法都是一个新的包装对象，永远不相等。
		// 上一版就是被这个假阴性坑的 —— 它把自己判成「赋值未生效」，顺手清掉了探针用的
		// 未过滤表，于是探针改读**过滤后**的路由表，隐藏的 provider 再也不会被重探
		// （2026-09-16 实测：minimax 被隐藏后再也没恢复）。改看真实例上的属性描述符。
		let installed = false
		try {
			service.listProviders = filtered
			const descriptor = Object.getOwnPropertyDescriptor(service, 'listProviders')
			installed = descriptor === undefined || descriptor.value === filtered
		} catch (error) {
			ctx.logger?.warn?.(`dsh-llm-hub: 包不住 llm.listProviders，模型可用性过滤未安装：${describeError(error)}`)
			return () => {}
		}
		if (!installed) {
			ctx.logger?.warn?.('dsh-llm-hub: llm.listProviders 赋值未生效，模型可用性过滤未安装')
			return () => {}
		}
		return () => {
			try {
				service.listProviders = original
			} catch {
				// 还原失败：进程退出即消失，不做补救
			}
		}
	}
	ctx.effect(() => installProviderFilter(), 'dsh-llm-hub: hide unavailable providers from llm.listProviders')

	ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path: AVAILABILITY_PATH,
		handler: async (request, response) => {
			if (request.method !== 'GET' && request.method !== 'HEAD') {
				response.writeHead(405, { allow: 'GET, HEAD' })
				response.end()
				return
			}
			if (!sameOrigin(request)) {
				sendJson(response, 403, { ok: false, error: 'cross-origin reads are refused' })
				return
			}
			ensureAvailabilityFresh()
			if (request.method === 'HEAD') {
				response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
				response.end()
				return
			}
			sendJson(response, 200, availabilityPayload())
		}
	}), 'dsh-llm-hub: availability route')

	// 健康看板：复用 availability 数据，附加 latencyMs / status 字段。
	// 触发重探是异步的、不阻塞响应 —— 用户点重探看到 loading，点完了切回稳态。
	const healthPayload = () => {
		const payload = availabilityPayload()
		ensureAvailabilityFresh()
		return payload
	}
	ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path: HEALTH_PATH,
		handler: (request, response) => {
			if (request.method !== 'GET' && request.method !== 'HEAD') {
				response.writeHead(405, { allow: 'GET, HEAD' })
				response.end()
				return
			}
			if (!sameOrigin(request)) {
				sendJson(response, 403, { ok: false, error: 'cross-origin reads are refused' })
				return
			}
			if (request.method === 'HEAD') {
				response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
				response.end()
				return
			}
			sendJson(response, 200, healthPayload())
		}
	}), 'dsh-llm-hub: health route')

	ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path: AVAILABILITY_RECHECK_PATH,
		handler: async (request, response) => {
			if (request.method !== 'POST') {
				response.writeHead(405, { allow: 'POST' })
				response.end()
				return
			}
			if (!sameOrigin(request)) {
				sendJson(response, 403, { ok: false, error: 'cross-origin writes are refused' })
				return
			}
			// 手动重探 = 全部作废重来：运行期标记也清掉，否则「充值了却还藏着」。
			runtimeMarks.clear()
			successAt.clear()
			baseVerdicts.clear()
			lastProbeAt = 0
			try {
				await refreshAvailability(true)
			} catch (error) {
				sendJson(response, 502, { ok: false, error: describeError(error) })
				return
			}
			sendJson(response, 200, availabilityPayload())
		}
	}), 'dsh-llm-hub: availability recheck route')
	//#endregion

	// settings.yaml 里 modelgo 那种 pi-ai provider 把 `models:` 留成空列表时，
	// 启动时主动去网关拉一份目录写回去 —— settings.yaml 里就不再留空列表。下次 reload /
	// 重启不需要重做这件事（pi-ai 自己的 onChange 会按 settings 重新注册 model 目录）。
	//
	// 写入前再 `get` 一次当前段，把期间用户已经填上的 provider 过滤掉 —— 避免
	// fetch 期间（几百毫秒到几秒）用户在外部编辑 settings.yaml 之后，被 fetch 前的
	// 快照结果覆盖。
	ctx.inject(["settings"], (settingsCtx) => {
		void (async () => {
			try {
				// modelgo 这种 pi-ai 风格 provider 在 'llm-pi-ai' namespace 下；
				// dsh-llm-hub 自己的 NS 是 'llm-deepseek'，但写回属于跨 namespace 兜底：
				// plugin 不是 pi-ai 的 owner，只是借用 settings 服务给 pi-ai 段补一份目录。
				const source = sectionOfNs(PIAI_NS)
				const updates = await populateEmptyProviderModels(source)
				if (Object.keys(updates).length === 0) return
				const current = sectionOfNs(PIAI_NS)
				for (const provider of Object.keys(updates)) {
					const live = current?.providers?.[provider]
					if (Array.isArray(live?.models) && live.models.length > 0) {
						delete updates[provider]
					}
				}
				if (Object.keys(updates).length === 0) return
				await settingsCtx.settings.update(PIAI_NS, { providers: updates })
				ctx.logger.info(`llm-deepseek: wrote back discovered models for ${Object.keys(updates).join(', ')}`)
			} catch (err) {
				ctx.logger.warn(`llm-deepseek: settings patch on boot failed: ${err?.message ?? err}`)
			}
		})()
	})

	// ── 用量统计 ────────────────────────────────────────────────────────────
	//
	// 每次真实模型调用都记一条 per-call 记录（provider / model / tokens / 时间），
	// 通过 storageDomain 落到本机 SQLite。client 半按月聚合展示。
	//
	// 与余额/可用性**不**共享失败路径：storageDomain 缺席或损坏只关掉用量统计，
	// 其余功能照常工作 —— 因此走局部注入，不写进模块顶部的 inject 数组。
	//
	// 故意**不**算钱：开源 DSH 的 llm 服务只暴露 imageRequestPricing，没 chat 文本
	// 定价接口。每个 provider 写硬编码价目表既过时又快塌；把 token 用量留给用户自己
	// 对照官方价目表，CSV 导出（`GET /api/dsh-llm-hub/usage/export`）已经做了。
	const usageTable = { current: null }
	/** 用量统计没启用的原因（open 失败 / 服务卸载），给用量卡显示；ready 时为 null。 */
	const usageReason = { current: null }
	const recordUsage = (entry) => {
		const table = usageTable.current
		if (table === null) return
		recordUsageInto(table, entry)
	}

	// 原因**惰性**算，不在 apply 时一次性采样：storage-domain 要等 backend 就绪才 provide，而本插件
	// （inject 只有 llm / webServer）不等它 —— 启动窗口内采样会误报「宿主未提供」。cordis 的 ctx.get 对
	// 未提供的服务回 undefined、不抛（与下面 credentials 的惰性读同一机制）。
	const usageUnavailableReason = () => usageReason.current
		?? (ctx.get('storageDomain') === undefined ? '宿主未提供 storageDomain 服务' : 'storageDomain 已提供，正在打开用量存储…')

	ctx.inject(['storageDomain'], async (scope) => {
		let disposed = false
		let handle = null
		try {
			// v1：首次发布。spec 见顶部的 USAGE_DOMAIN（纯对象，不 import 宿主包）。
			// 上游 schema 升级要走 version bump，不在记录里堆可空字段。
			const domain = await scope.storageDomain.open(USAGE_DOMAIN)
			if (disposed) {
				domain.close()
				return
			}
			handle = domain
			usageTable.current = domain.table('records')
			usageReason.current = null
			ctx.logger.info('dsh-llm-hub: 用量统计已就绪（按月聚合见 /api/dsh-llm-hub/usage/summary）')
		} catch (error) {
			usageReason.current = describeError(error)
			ctx.logger.warn(`dsh-llm-hub: 用量统计未启用：${usageReason.current}`)
		}
		// 卸载时关 domain（参照 dsh-user-mirror 的处理：句柄漏了会在 turn/end 炸
		// "Cannot read properties of undefined (reading 'prepare')"）。
		return () => {
			disposed = true
			usageTable.current = null
			usageReason.current = 'storageDomain 已卸载'
			if (handle !== null) {
				try { handle.close() } catch { /* 关失败即进程退出 */ }
				handle = null
			}
		}
	})

	/**
	 * 给一个时间戳算「本地日历月」的起点 —— 用户看的是"本月"，不是 UTC 月。
	 * 跨年/跨月自动滚到下个月的第一天零点。
	 * @param timestamp - 任意 ms 时刻。
	 * @returns 同月零点的 ms 时刻。
	 */
	const monthStartOf = (timestamp) => {
		const d = new Date(timestamp)
		return new Date(d.getFullYear(), d.getMonth(), 1).getTime()
	}

	/**
	 * 把全部记录按月聚合，返回「本月 + 历史月份」两组数据。
	 * 客户端默认渲染本月；要更长的历史用 export 路由。
	 * @returns 月度聚合结果。
	 */
	const aggregateUsage = () => {
		const table = usageTable.current
		if (table === null) {
			return {
				ok: true,
				ready: false,
				reason: usageUnavailableReason(),
				current: null,
				history: [],
				live: lastTurnTelemetry,
				cumulativeCacheRate: null,
				window5h: { calls: 0, totalTokens: 0, resetInMs: 0 }
			}
		}
		const now = Date.now()
		const currentMonth = monthStartOf(now)
		const winCutoff = now - 5 * 3600_000
		const byMonth = new Map()
		let winCalls = 0
		let winTokens = 0
		let oldestWinAt = 0
		let latestRecord = null
		try {
			// 宿主 KvTable 没有 list()：见 recordsOf。这一行写错了整个聚合就空。
			const records = recordsOf(table)
			for (const record of records) {
				if (record === null || typeof record !== 'object') continue
				const at = typeof record.at === 'number' ? record.at : 0
				if (latestRecord === null || at >= (latestRecord.at || 0)) latestRecord = record
				if (at >= winCutoff) {
					winCalls += 1
					winTokens += typeof record.totalTokens === 'number' ? record.totalTokens : 0
					if (oldestWinAt === 0 || at < oldestWinAt) oldestWinAt = at
				}
				const monthStart = monthStartOf(at)
				const bucket = byMonth.get(monthStart) ?? {
					monthStart,
					calls: 0,
					inputTokens: 0,
					outputTokens: 0,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					totalTokens: 0,
					byModel: {}
				}
				accumulateInto(bucket, record)
				byMonth.set(monthStart, bucket)
			}
		} catch {
			// 聚合失败不算账
		}
		const months = [...byMonth.values()].sort((left, right) => right.monthStart - left.monthStart)
		const current = months.find((bucket) => bucket.monthStart === currentMonth) ?? { monthStart: currentMonth, calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, byModel: {} }
		const history = months.filter((bucket) => bucket.monthStart !== currentMonth).slice(0, 12)
		const cumDenom = current.inputTokens + current.cacheReadTokens + current.cacheWriteTokens
		const cumulativeCacheRate = cumDenom > 0 ? Number(((current.cacheReadTokens / cumDenom) * 100).toFixed(1)) : null
		let live = lastTurnTelemetry
		if (live === null && latestRecord !== null) {
			const inT = typeof latestRecord.inputTokens === 'number' ? latestRecord.inputTokens : 0
			const crT = typeof latestRecord.cacheReadTokens === 'number' ? latestRecord.cacheReadTokens : 0
			const cwT = typeof latestRecord.cacheWriteTokens === 'number' ? latestRecord.cacheWriteTokens : 0
			const used = inT + crT + cwT
			const limit = resolveContextWindowLimit(latestRecord.model)
			live = {
				provider: latestRecord.provider || '',
				model: latestRecord.model || '',
				at: latestRecord.at || 0,
				ttftMs: null,
				durationMs: null,
				tokPerSec: null,
				inputTokens: inT,
				outputTokens: typeof latestRecord.outputTokens === 'number' ? latestRecord.outputTokens : 0,
				cacheReadTokens: crT,
				cacheWriteTokens: cwT,
				totalTokens: typeof latestRecord.totalTokens === 'number' ? latestRecord.totalTokens : used,
				contextUsed: used,
				contextLimit: limit,
				turnCacheRate: used > 0 ? Number(((crT / used) * 100).toFixed(1)) : 0,
				segments: { system: 0.14, messages: 0.72, tools: 0.14 },
				finished: latestRecord.finished !== false
			}
		}
		const shapedCurrent = shapeMonth(current)
		return {
			ok: true,
			ready: true,
			latest: latestRecord ? { provider: latestRecord.provider || '', model: latestRecord.model || '', at: latestRecord.at || 0 } : null,
			totalTokens: shapedCurrent.totalTokens,
			current: shapedCurrent,
			history: history.map(shapeMonth),
			live,
			cumulativeCacheRate,
			window5h: {
				calls: winCalls,
				totalTokens: winTokens,
				resetInMs: oldestWinAt > 0 ? Math.max(0, oldestWinAt + 5 * 3600_000 - now) : 0
			}
		}
	}

	/**
	 * 月份桶 → 给客户端的序列化形态：按 model 分组排个序（calls 降序），只保留前 5。
	 * @param bucket - 累计的原始桶。
	 * @returns 序列化后的月份。
	 */
	const shapeMonth = (bucket) => {
		const byModel = Object.values(bucket.byModel)
			.sort((left, right) => right.calls - left.calls)
			.slice(0, 5)
		return {
			monthStart: bucket.monthStart,
			calls: bucket.calls,
			inputTokens: bucket.inputTokens,
			outputTokens: bucket.outputTokens,
			cacheReadTokens: bucket.cacheReadTokens,
			cacheWriteTokens: bucket.cacheWriteTokens,
			totalTokens: bucket.totalTokens,
			topModels: byModel
		}
	}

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

	ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path: USAGE_SUMMARY_PATH,
		handler: (request, response) => {
			if (request.method !== 'GET' && request.method !== 'HEAD') {
				response.writeHead(405, { allow: 'GET, HEAD' })
				response.end()
				return
			}
			if (!sameOrigin(request)) {
				sendJson(response, 403, { ok: false, error: 'cross-origin reads are refused' })
				return
			}
			if (request.method === 'HEAD') {
				response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
				response.end()
				return
			}
			sendJson(response, 200, aggregateUsage())
		}
	}), 'dsh-llm-hub: usage summary route')

	let activityCache = null
	const readMtime = (p) => { try { return existsSync(p) ? statSync(p).mtimeMs : 0 } catch { return 0 } }
	function readActivityHeatmap() {
		const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
		const sessionsDir = join(dshHome, 'storages/session_projcache/sessions')
		const legacyFile = join(dshHome, 'storages/session_projcache.json')
		const dirMtime = readMtime(sessionsDir)
		const legacyMtime = readMtime(legacyFile)
		let files = []
		if (dirMtime > 0) {
			try { files = readdirSync(sessionsDir).filter((f) => f.endsWith('.json') && !f.startsWith('.')) } catch { files = [] }
		}
		if (activityCache && activityCache.dirMtime === dirMtime && activityCache.fileCount === files.length && activityCache.legacyMtime === legacyMtime) {
			return activityCache.payload
		}
		const entries = []
		const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)
		if (files.length > 0) {
			for (const file of files) {
				try {
					const raw = JSON.parse(readFileSync(join(sessionsDir, file), 'utf8'))
					const rec = raw?.record ?? raw
					if (rec && typeof rec === 'object') entries.push(rec)
				} catch { /* ignore unreadable record */ }
			}
		} else if (legacyMtime > 0) {
			try {
				const raw = JSON.parse(readFileSync(legacyFile, 'utf8'))
				const table = raw?.tables?.sessions
				if (table && typeof table === 'object') entries.push(...Object.values(table))
			} catch { /* ignore unreadable legacy storage */ }
		}
		const dayMap = new Map()
		const today = new Date()
		today.setHours(0, 0, 0, 0)
		const todayMs = today.getTime()
		const dayKey = (ts) => {
			const d = new Date(ts)
			return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
		}
		let totalTokens = 0
		let totalSessions = 0
		for (const entry of entries) {
			const rows = entry?.rows ?? {}
			const meta = rows.sessionListMetadata?.val ?? {}
			const stats = rows.sessionStats?.val ?? {}
			const tok = rows.tokenUsage?.val?.totals ?? {}
			const createdAt = num(entry?.identity?.createdAt)
			const lastAt = num(meta?.lastPromptAt) || createdAt
			if (lastAt <= 0) continue
			const blank = meta?.blank === true || (num(stats?.turns) === 0 && num(stats?.steps) === 0)
			if (blank) continue
			const tokens = num(tok?.uncachedInputTokens) + num(tok?.outputTokens) + num(tok?.cacheReadTokens) + num(tok?.cacheWriteTokens)
			const key = dayKey(lastAt)
			const cur = dayMap.get(key) ?? { tokens: 0, sessions: 0 }
			cur.tokens += tokens
			cur.sessions += 1
			dayMap.set(key, cur)
			if (lastAt >= todayMs - 139 * 86_400_000) {
				totalTokens += tokens
				totalSessions += 1
			}
		}
		const days = []
		let maxTok = 0
		for (let i = 139; i >= 0; i--) {
			const key = dayKey(todayMs - i * 86_400_000)
			const stat = dayMap.get(key) ?? { tokens: 0, sessions: 0 }
			if (stat.tokens > maxTok) maxTok = stat.tokens
			const idx = 139 - i
			days.push({ key, tokens: stat.tokens, sessions: stat.sessions, col: Math.floor(idx / 7), row: idx % 7 })
		}
		let activeDays = 0
		for (const d of days) {
			if (d.tokens <= 0 && d.sessions <= 0) { d.lv = 0; continue }
			activeDays += 1
			const r = maxTok > 0 ? d.tokens / maxTok : 0
			d.lv = r >= 0.72 ? 4 : r >= 0.42 ? 3 : r >= 0.16 ? 2 : 1
		}
		const payload = { ok: true, days, activeDays, totalTokens, totalSessions }
		activityCache = { dirMtime, fileCount: files.length, legacyMtime, payload }
		return payload
	}

	ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path: ACTIVITY_PATH,
		handler: (request, response) => {
			if (request.method !== 'GET' && request.method !== 'HEAD') {
				response.writeHead(405, { allow: 'GET, HEAD' })
				response.end()
				return
			}
			if (!sameOrigin(request)) {
				sendJson(response, 403, { ok: false, error: 'cross-origin reads are refused' })
				return
			}
			if (request.method === 'HEAD') {
				response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
				response.end()
				return
			}
			sendJson(response, 200, readActivityHeatmap())
		}
	}), 'dsh-llm-hub: activity heatmap route')

	/**
	 * 把所有记录导出成 CSV —— 不算钱：留给用户对照官方价目表自己定价。
	 *
	 * 字段顺序固定，方便 grep / awk；列名与 summary 路由对齐。
	 */
	ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path: USAGE_EXPORT_PATH,
		handler: (request, response) => {
			if (request.method !== 'GET' && request.method !== 'HEAD') {
				response.writeHead(405, { allow: 'GET, HEAD' })
				response.end()
				return
			}
			if (!sameOrigin(request)) {
				response.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
				response.end(JSON.stringify({ ok: false, error: 'cross-origin reads are refused' }))
				return
			}
			const table = usageTable.current
			if (table === null) {
				response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
				response.end(JSON.stringify({ ok: false, error: '用量统计未启用' }))
				return
			}
			if (request.method === 'HEAD') {
				response.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' })
				response.end()
				return
			}
			let records = []
			try {
				records = recordsOf(table)
			} catch {
				records = []
			}
			const header = 'id,provider,model,at,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,total_tokens,finished\n'
			const escape = (value) => {
				const text = String(value ?? '')
				return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
			}
			const lines = records.map((record) => [
				escape(record.id),
				escape(record.provider),
				escape(record.model),
				record.at ?? 0,
				record.inputTokens ?? 0,
				record.outputTokens ?? 0,
				record.cacheReadTokens ?? 0,
				record.cacheWriteTokens ?? 0,
				record.totalTokens ?? 0,
				record.finished === true ? 'true' : 'false'
			].join(','))
			response.writeHead(200, {
				'content-type': 'text/csv; charset=utf-8',
				'content-disposition': `attachment; filename="dsh-llm-hub-usage-${new Date().toISOString().slice(0, 10)}.csv"`,
				'cache-control': 'no-store'
			})
			response.end(header + lines.join('\n') + (lines.length > 0 ? '\n' : ''))
		}
	}), 'dsh-llm-hub: usage export route')

	/**
	 * 清空用量记录 —— 显式 POST，避免被预取/前进后退误触发。
	 */
	ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path: USAGE_CLEAR_PATH,
		handler: (request, response) => {
			if (request.method !== 'POST') {
				response.writeHead(405, { allow: 'POST' })
				response.end()
				return
			}
			if (!sameOrigin(request)) {
				response.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
				response.end(JSON.stringify({ ok: false, error: 'cross-origin writes are refused' }))
				return
			}
			const table = usageTable.current
			if (table === null) {
				response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
				response.end(JSON.stringify({ ok: false, error: '用量统计未启用' }))
				return
			}
			// 宿主 KvTable 没有 list()：按 keys() 整批删（deleteMany），桩没有 deleteMany 时逐个 delete。
			let keys
			try {
				keys = typeof table.keys === 'function'
					? [...table.keys()]
					: recordsOf(table).map((record) => record?.id).filter((id) => id !== undefined)
			} catch (error) {
				response.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
				response.end(JSON.stringify({ ok: false, error: describeError(error) }))
				return
			}
			const finish = (removed) => {
				response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
				response.end(JSON.stringify({ ok: true, removed }))
			}
			const fail = (error) => {
				response.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
				response.end(JSON.stringify({ ok: false, error: describeError(error) }))
			}
			try {
				if (keys.length === 0) {
					finish(0)
					return
				}
				const done = typeof table.deleteMany === 'function' ? table.deleteMany(keys) : Promise.all(keys.map((key) => table.delete(key)))
				Promise.resolve(done).then(() => finish(keys.length), fail)
			} catch (error) {
				fail(error)
			}
		}
	}), 'dsh-llm-hub: usage clear route')

	/**
	 * 余额预警判定 —— 客户端把当前余额信封 POST 进来，host 半返回
	 * 「是否低于阈值 + 人话提示」。
	 *
	 * 请求体形态（任一字段缺失都按 null 处理）：
	 *   {
	 *     provider: 'deepseek-official' | 'minimax' | 'moonshot' | ...,
	 *     // 任选一种：
	 *     deepseek: { total: '8.50', currency: 'CNY' },           // 官方直连 cash
	 *     envelope: { ok: true, kind: 'cash'|'plan'|'quota', items: [...] }  // pi-ai
	 *   }
	 *
	 * 响应：`{ ok, level: 'low'|null, text: '...', thresholds: { cashCNY, planPercent } }`。
	 * 阈值不在响应里：客户端不需要数字本身，只判定是否警告。
	 */
	ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path: WARNING_CHECK_PATH,
		handler: async (request, response) => {
			if (request.method !== 'POST') {
				response.writeHead(405, { allow: 'POST' })
				response.end()
				return
			}
			if (!sameOrigin(request)) {
				sendJson(response, 403, { ok: false, error: 'cross-origin writes are refused' })
				return
			}
			let payload
			try {
				const collected = []
				for await (const chunk of request) collected.push(chunk)
				payload = JSON.parse(Buffer.concat(collected).toString('utf8'))
			} catch {
				sendJson(response, 400, { ok: false, error: '请求内容不是合法 JSON' })
				return
			}
			const provider = typeof payload?.provider === 'string' ? payload.provider : ''
			const deepseekTotal = typeof payload?.deepseek?.total === 'string' ? payload.deepseek.total : ''
			const deepseekCurrency = typeof payload?.deepseek?.currency === 'string' ? payload.deepseek.currency : ''
			const envelope = payload?.envelope
			const warn = warningFor(provider, envelope, deepseekTotal, deepseekCurrency)
			sendJson(response, 200, {
				ok: true,
				level: warn?.level ?? null,
				text: warn?.text ?? null
			})
		}
	}), 'dsh-llm-hub: warning check route')

	// ── 智能路由建议 ─────────────────────────────────────────────────────────
	//
	// 用户在 settings 里声明 `routing.primary` + `routing.fallbacks[]`，host 半按
	// 当前可用性判定，给出「该用哪个」。**只建议，不替用户点** —— DSH 的
	// `conversation.input.model` 是 single + user-controlled slot，没有供插件
	// 改值的 setter；强行覆盖会撞 README 红线（`replaceRisk: shadows-shipped-ui`）。
	//
	// 设计取舍：
	//   - 配置形态：「provider/model」字符串数组，与 pi-ai 段内 provider 键名 + 已配
	//     model id 对齐；不正则解析，避免「用户写 'minimax'」在 settings 改后无法识别。
	//   - 判定顺序：primary → fallbacks[]；任一 available 的就是 recommendation。
	//   - 全不可用：返 null + reason「全部不可用」，让 UI 显示而不要 fallback 兜底。
	//   - 主动查询当前用户已选的（POST 进来），把它的状态塞进 active 字段 —— UI 用
	//     这个渲染「你现在用的 X 不可用了，点这里切到 Y」的引导。
	const ROUTE_KEY_RE = /^[a-z0-9][a-z0-9_-]*$/i
	// model id 放宽一点：DSH 真实 id 会含 '.'（claude-3.5-sonnet、deepseek-reasoner 之类）。
	// 还是禁掉 '/' '/' 与空白（避免再被切回去当路由），其他字符都放行。
	const ROUTE_MODEL_RE = /^[a-z0-9][a-z0-9_.+-]*$/i

	/**
	 * 解析「provider/model」字符串 —— 委托给模块级真源 `parseRouteEntryPure`。
	 * @param entry - 配置里的一行。
	 * @returns 解析后的 { provider, model }，无效时为 `undefined`。
	 */
	const parseRouteEntry = (entry) => parseRouteEntryPure(entry)

	/**
	 * 合并读 settings 的 `routing` 段：真源 `dsh-llm-hub`（1.5.0 注册），
	 * legacy `llm-deepseek` 段只补缺 —— 用户科研把配置写在新旧两处也能读。
	 * @returns 合并后的 routing 对象（可能为空对象）。
	 */
	const routingObjOf = () => {
		const hub = hubSectionOf() ?? {}
		const legacy = sectionOf() ?? {}
		const hubRouting = hub.routing !== null && typeof hub.routing === 'object' ? hub.routing : {}
		const legacyRouting = legacy.routing !== null && typeof legacy.routing === 'object' ? legacy.routing : {}
		return { ...legacyRouting, ...hubRouting }
	}

	/**
	 * 读路由组（真源实现 `parseRoutingGroups`，settings 惰性重读）。
	 * @returns {{ groups: Array, mode: 'manual'|'smart', activeGroup: string }}
	 */
	const routingGroupsOf = () => parseRoutingGroups(routingObjOf())

	/**
	 * legacy 候选列表（老 resolve 语义保留）：当前激活组展开成
	 * primary → fallbacks 顺序数组。
	 * @returns 配置好的顺序数组，无效项过滤掉。空数组表示未配置。
	 */
	const routingCandidatesOf = (groupId) => {
		const state = routingGroupsOf()
		const group = state.groups.find((candidate) => candidate.id === groupId) ?? state.groups[0]
		if (group === undefined) return []
		const out = []
		if (group.primary !== null) out.push(group.primary)
		for (const fallback of group.fallbacks) out.push(fallback)
		return out
	}

	/**
	 * 给一个 (provider, model) 找它在当前可用性表里的判定。
	 * @param provider - provider id。
	 * @param model - model id。
	 * @returns 该组合的 state（unknown / unavailable / available），未探测到为 'unknown'。
	 */
	const stateFor = (provider, model) => {
		// 直接去 baseVerdicts 拿 —— availability payload 是这个的视图。
		for (const verdict of baseVerdicts.values()) {
			if (verdict.provider === provider) return verdict.state
		}
		return 'unknown'
	}

	/**
	 * 一个 provider 是否在配置里"存在"：要么 `llm-pi-ai` 段有它的 profile，要么
	 * `llm-deepseek` 段存在（即官方直连适配器挂上了）。
	 *
	 * 与 `routableStateFor` 配合用：探测表里没记录的 provider，
	 * 若在此集合里 → 算 unknown（routable，让请求试一把）；
	 * 不在此集合里 → 才算 unavailable（真不认识，路由过去会撞 NO_ADAPTER）。
	 * @returns 已知 provider id 的 Set。
	 */
	const knownConfiguredProviders = () => {
		const ids = new Set()
		for (const [id, profile] of piaiProviders()) {
			if (profile !== null && typeof profile === 'object') ids.add(id)
		}
		if (sectionOf() !== undefined) ids.add(DEEPSEEK_PROVIDER)
		return ids
	}

	/**
	 * 路由目标专线的可用性。
	 *
	 * 判定梯度（决定 `pickSmartRoute` 是跳过还是接管）：
	 *   · 探测表里有 verdict：用 verdict.state（available / unknown / unavailable）
	 *   · 探测表里没有 + provider 在 settings 里配了 → 'unknown'
	 *     （冷启动 / 用户刚加 provider / 探针刚清空 —— 不阻塞路由，让请求发出去
	 *     撞真上游；撞完探针会立刻补 verdict，下一轮就准了）
	 *   · 探测表里没有 + provider **没在** settings 里 → 'unavailable'
	 *     （典型：配置里写错名 / 该 provider 还没注册；路由过去只会撞 NO_ADAPTER，
	 *     fail-open 保留原配置，比打挂请求更稳）
	 *
	 * `stateFor` 把前两种情况都折成 'unknown'，所以信息面板里仍是"待探明"，无歧义；
	 * 区别只在路由**目标**的取与舍 —— 这是 routable vs stateful 的本意。
	 * @param provider - provider id。
	 * @returns 'available' | 'unknown' | 'unavailable'。
	 */
	const routableStateFor = (provider) => {
		for (const verdict of baseVerdicts.values()) {
			if (verdict.provider === provider) return verdict.state
		}
		return knownConfiguredProviders().has(provider) ? 'unknown' : 'unavailable'
	}

	/**
	 * 路由解析：给客户端返回「该用哪个 + 原因」（1.5.0 起按组解析）。
	 * @param active - 客户端 POST 进来的当前已激活 (provider, model)。
	 * @param groupId - 指定组 id；缺省用当前激活组。
	 * @returns 路由建议载荷（附 mode / activeGroup / groups 摘要）。
	 */
	const resolveRoute = (active, groupId) => {
		const state = routingGroupsOf()
		const candidates = routingCandidatesOf(typeof groupId === 'string' && groupId !== '' ? groupId : undefined)
		const activeGroup = state.groups.some((group) => group.id === groupId) ? groupId : state.activeGroup
		const verdicts = new Map()
		for (const candidate of candidates) {
			verdicts.set(`${candidate.provider}/${candidate.model}`, stateFor(candidate.provider, candidate.model))
		}
		// active 可能是 undefined / null / 字符串 —— undefined 与 null 都视为「没激活」。
		const activeParsed = active === undefined || active === null ? null : parseRouteEntry(active)
		const activeState = activeParsed === null
			? null
			: verdicts.get(`${activeParsed.provider}/${activeParsed.model}`) ?? stateFor(activeParsed.provider, activeParsed.model)
		const recommendation = candidates.find((candidate) => verdicts.get(`${candidate.provider}/${candidate.model}`) === 'available')
		const reason = candidates.length === 0
			? '尚未在 settings.dsh-llm-hub.routing 配置主力模型 / fallbacks'
			: (recommendation === undefined ? '主力与 fallbacks 全部不可用 —— 充值或换一个再说' : null)
		return {
			ok: true,
			mode: state.mode,
			activeGroup,
			groups: state.groups.map((group) => ({
				id: group.id,
				label: group.label,
				candidateCount: (group.primary !== null ? 1 : 0) + group.fallbacks.length
			})),
			active: activeParsed === null
				? null
				: { provider: activeParsed.provider, model: activeParsed.model, state: activeState },
			candidates: candidates.map((candidate) => ({
				provider: candidate.provider,
				model: candidate.model,
				state: verdicts.get(`${candidate.provider}/${candidate.model}`) ?? 'unknown'
			})),
			recommendation: recommendation === undefined ? null : { provider: recommendation.provider, model: recommendation.model },
			reason
		}
	}

	ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path: ROUTING_RESOLVE_PATH,
		handler: async (request, response) => {
			if (request.method !== 'POST') {
				response.writeHead(405, { allow: 'POST' })
				response.end()
				return
			}
			if (!sameOrigin(request)) {
				sendJson(response, 403, { ok: false, error: 'cross-origin writes are refused' })
				return
			}
			let payload
			try {
				const collected = []
				for await (const chunk of request) collected.push(chunk)
				payload = JSON.parse(Buffer.concat(collected).toString('utf8'))
			} catch {
				sendJson(response, 400, { ok: false, error: '请求内容不是合法 JSON' })
				return
			}
			sendJson(response, 200, resolveRoute(payload?.active, typeof payload?.group === 'string' ? payload.group : undefined))
		}
	}), 'dsh-llm-hub: routing resolve route')

	// ── 智能路由组 + 模式接管（1.5.0）────────────────────────────────────────
	//
	// 上面的 resolveRoute 是「建议」；这一段是「接管」：
	//
	//   · 配置（settings.dsh-llm-hub.routing）：mode = manual|smart、activeGroup、
	//     groups[] —— 每组 primary + fallbacks[]，「公司」「个人」就是两个组。
	//   · smart 模式：监听 `agent/request` waterfall，每次模型调用拿机器本要用
	//     的 config，按激活组 primary → fallbacks 找第一个未探明不可用的候选，
	//     直接替换 provider/model —— **完全接管**，composer 下拉显示什么不再
	//     决定实际路由（额度耗尽 = 探测 unavailable = 被跳过，这就是「按额度
	//     自动切换」）。waterfall 是官方请求改写点（«Replace the frozen call
	//     configuration»），合法；README 里「不做自动切换」的旧红线只针对
	//     composer slot 本身，这条不碰 slot。
	//   · manual 模式：行为与 1.1.0 完全一致 —— 只建议，不改请求。
	//   · 切组 / 切模式：POST /routing/select 持久化进 settings，重启不丢。
	//
	// 稳定状态：最近一次 smart 判断存 `lastSmartDecision`（内存即可，用于 chip
	// 展示「当前实际路由」）。
	const lastSmartDecision = { at: 0, group: null, from: null, to: null, reason: null }

	/** smart 状态给前端（不带 settings 原文）。 */
	const smartStateOf = () => {
		const state = routingGroupsOf()
		const groups = state.groups.map((group) => {
			const candidates = [
				...(group.primary !== null ? [group.primary] : []),
				...group.fallbacks
			]
			const winner = pickSmartRoute(candidates, (provider) => routableStateFor(provider), null)
			return {
				id: group.id,
				label: group.label,
				note: group.note ?? null,
				candidates: candidates.map((candidate) => ({
					provider: candidate.provider,
					model: candidate.model,
					note: group.notes?.[`${candidate.provider}/${candidate.model}`] ?? null,
					state: stateFor(candidate.provider, candidate.model)
				})),
				wouldRoute: winner.to,
				reason: winner.reason
			}
		})
		return {
			ok: true,
			mode: state.mode,
			activeGroup: state.activeGroup,
			groups,
			lastDecision: lastSmartDecision.at > 0 ? {
				at: lastSmartDecision.at,
				group: lastSmartDecision.group,
				from: lastSmartDecision.from,
				to: lastSmartDecision.to,
				reason: lastSmartDecision.reason
			} : null
		}
	}

	/** 读 settings 的 routing 段并按需覆写 mode / activeGroup，持久化。 */
	const applyRoutingSelect = async (patch) => {
		const settings = ctx.get('settings')
		if (settings === undefined) {
			return { ok: false, error: 'settings 命名空间 dsh-llm-hub 尚未就绪 —— 稍后重试' }
		}
		const current = routingObjOf()
		const merged = { ...current }
		if (patch.mode === 'manual' || patch.mode === 'smart') merged.mode = patch.mode
		if (typeof patch.activeGroup === 'string' && patch.activeGroup.trim() !== '') merged.activeGroup = patch.activeGroup.trim()
		try {
			await settings.update(HUB_NS, { routing: merged })
			return { ok: true, ...smartStateOf() }
		} catch (error) {
			return { ok: false, error: `写不进 settings（${error?.message ?? error}）` }
		}
	}

	/** 读一个 POST body（JSON）；非法返 null。 */
	const readPostBody = async (request) => {
		try {
			const collected = []
			for await (const chunk of request) collected.push(chunk)
			return JSON.parse(Buffer.concat(collected).toString('utf8'))
		} catch {
			return null
		}
	}

	/**
	 * 可路由目录：settings 里已配置的 provider 与各自的模型 id（离线，不打网关）。
	 *
	 * 数据源是**配置段**而不是 `ctx.llm.listProviders()`：后者会被本插件的隐藏
	 * 过滤器影响，拿它当候选来源会「隐藏了就再也加不回来」。
	 * @returns {{ providers: Array<{ id, displayName, ns, models: string[] }> }}
	 */
	/**
	 * 从 settings 里的一个 model 条目读输入模态。
	 *
	 * 两种字段名都收：llm-deepseek 段写 `inputModalities: [text, image]`，
	 * llm-pi-ai 段写 `input: [text, image]`。读不到时为空数组 —— 空数组表示
	 * 「不知道」，UI 不标（而不是猜一个）。
	 * @param model - settings 里的 model 条目对象。
	 * @returns {string[]}
	 */
	const modalitiesOf = (model) => {
		const raw = Array.isArray(model?.inputModalities) ? model.inputModalities : (Array.isArray(model?.input) ? model.input : [])
		return raw.filter((item) => typeof item === 'string')
	}

	/**
	 * 从 settings 里的一个 model 条目读推理（reasoning）能力。
	 *
	 * 形态是 `{ off: null, low: 'low', high: 'high', max: 'max' }`：键名 = 人类可读
	 * 的档位名，值 = 适配器真正认的 effort id（`null` 表示「这个档位不开放」，
	 * 比如 `off: null` 就是该模型强制思考、不能关）。模型没有这条字段时返回 null
	 * —— UI 不标，而不是猜一个（用户没声明「能思考」就当不能）。
	 *
	 * 只暴露非空档位；off/null 这类「不可用」档位不进 chip 文本，免得显示「思考 · off」
	 * 自相矛盾。
	 * @param model - settings 里的 model 条目对象。
	 * @returns {{ levels: Array<{ id: string, name: string }> } | null}
	 */
	const reasoningOf = (model) => {
		const efforts = model?.reasoningEfforts
		if (efforts === null || typeof efforts !== 'object') return null
		const levels = []
		for (const [name, id] of Object.entries(efforts)) {
			if (id === null || id === undefined || id === '') continue
			levels.push({ id: String(id), name: String(name) })
		}
		if (levels.length === 0) return null
		return { levels }
	}

	/**
	 * 可路由目录：settings 里已配置的 provider 与各自的模型 id（离线，不打网关）。
	 *
	 * 数据源是**配置段**而不是 `ctx.llm.listProviders()`：后者会被本插件的隐藏
	 * 过滤器影响，拿它当候选来源会「隐藏了就再也加不回来」。
	 *
	 * 每个模型带两条 capability 事实：
	 *   · `input: string[]` —— 输入模态（text / image …）；空数组表示「不知道」。
	 *   · `reasoning: { levels: [{ id, name }, …] } | null` —— 推理档位；
	 *     非空 = 模型能思考，UI 标「思考 · low/high/max」；null = 不标。
	 * 这两条都是 settings 里原本就有的事实（2026-09-27 用户反馈），不亮出来
	 * 用户就只能靠背 —— 「这个模型支持多模态吗」「它能思考吗」每次都得查文档。
	 * @returns {{ providers: Array<{ id, displayName, ns, models: Array<{ id, input: string[], reasoning: object | null }> }> }}
	 */
	const routingCatalogOf = () => {
		const out = []
		for (const [id, profile] of piaiProviders()) {
			const models = (Array.isArray(profile.models) ? profile.models : [])
				.map((model) => (model !== null && typeof model === 'object' && typeof model.id === 'string' ? { id: model.id, input: modalitiesOf(model), reasoning: reasoningOf(model) } : undefined))
				.filter((model) => model !== undefined)
			out.push({
				id,
				displayName: typeof profile.displayName === 'string' && profile.displayName.trim() !== '' ? profile.displayName : id,
				ns: PIAI_NS,
				models
			})
		}
		const deepseek = sectionOf()
		if (deepseek !== undefined) {
			const models = (Array.isArray(deepseek.models) ? deepseek.models : [])
				.map((model) => (model !== null && typeof model === 'object' && typeof model.id === 'string' ? { id: model.id, input: modalitiesOf(model), reasoning: reasoningOf(model) } : undefined))
				.filter((model) => model !== undefined)
			out.push({
				id: DEEPSEEK_PROVIDER,
				displayName: typeof deepseek.displayName === 'string' && deepseek.displayName.trim() !== '' ? deepseek.displayName : 'DeepSeek 官方直连',
				ns: NS,
				models
			})
		}
		out.sort((a, b) => a.id.localeCompare(b.id))
		return { providers: out }
	}

	/** 写回整份路由组（设置页编辑器保存路径），并返回最新状态。 */
	const applyRoutingConfig = async (payload) => {
		const settings = ctx.get('settings')
		if (settings === undefined) {
			return { ok: false, error: 'settings 命名空间 dsh-llm-hub 尚未就绪 —— 稍后重试' }
		}
		const normalized = normalizeRoutingGroupsInput(payload?.groups)
		if (normalized.groups.length === 0) {
			return { ok: false, error: '至少需要一组有效候选（provider/model）', dropped: normalized.dropped }
		}
		const current = routingObjOf()
		// 生效组若在新配置里没了，落到第一组 —— 不让 settings 里留一个悬空的 activeGroup。
		const requested = typeof payload?.activeGroup === 'string' ? payload.activeGroup.trim() : ''
		const fallbackActive = normalized.groups.some((group) => group.id === requested)
			? requested
			: (normalized.groups.some((group) => group.id === current.activeGroup) ? current.activeGroup : normalized.groups[0].id)
		const mode = payload?.mode === 'smart' || payload?.mode === 'manual'
			? payload.mode
			: (current.mode === 'smart' ? 'smart' : 'manual')
		try {
			await settings.update(HUB_NS, {
				routing: {
					...current,
					mode,
					activeGroup: fallbackActive,
					groups: normalized.groups.map((group) => ({
						id: group.id,
						...(group.label !== null ? { label: group.label } : {}),
						...(group.note ? { note: group.note } : {}),
						...(group.primary !== null ? { primary: `${group.primary.provider}/${group.primary.model}` } : {}),
						fallbacks: group.fallbacks.map((entry) => `${entry.provider}/${entry.model}`),
						...(group.notes ? { notes: group.notes } : {})
					}))
				}
			})
			return { ok: true, dropped: normalized.dropped, ...smartStateOf() }
		} catch (error) {
			return { ok: false, error: `写不进 settings（${error?.message ?? error}）` }
		}
	}

	ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path: ROUTING_CATALOG_PATH,
		handler: (request, response) => {
			if (request.method !== 'GET' && request.method !== 'HEAD') {
				response.writeHead(405, { allow: 'GET, HEAD' })
				response.end()
				return
			}
			if (!sameOrigin(request)) {
				sendJson(response, 403, { ok: false, error: 'cross-origin reads are refused' })
				return
			}
			if (request.method === 'HEAD') {
				response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
				response.end()
				return
			}
			sendJson(response, 200, { ok: true, ...routingCatalogOf() })
		}
	}), 'dsh-llm-hub: routing catalog route')

	ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path: ROUTING_CONFIG_PATH,
		handler: async (request, response) => {
			if (request.method !== 'POST') {
				response.writeHead(405, { allow: 'POST' })
				response.end()
				return
			}
			if (!sameOrigin(request)) {
				sendJson(response, 403, { ok: false, error: 'cross-origin writes are refused' })
				return
			}
			const payload = await readPostBody(request)
			if (payload === null) {
				sendJson(response, 400, { ok: false, error: '请求内容不是合法 JSON' })
				return
			}
			const result = await applyRoutingConfig(payload)
			sendJson(response, result.ok === true ? 200 : 400, result)
		}
	}), 'dsh-llm-hub: routing config route')

	ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path: ROUTING_STATE_PATH,
		handler: (request, response) => {
			if (request.method !== 'GET' && request.method !== 'HEAD') {
				response.writeHead(405, { allow: 'GET, HEAD' })
				response.end()
				return
			}
			if (!sameOrigin(request)) {
				sendJson(response, 403, { ok: false, error: 'cross-origin reads are refused' })
				return
			}
			if (request.method === 'HEAD') {
				response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
				response.end()
				return
			}
			ensureAvailabilityFresh()
			sendJson(response, 200, smartStateOf())
		}
	}), 'dsh-llm-hub: routing state route')

	ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path: ROUTING_SELECT_PATH,
		handler: async (request, response) => {
			if (request.method !== 'POST') {
				response.writeHead(405, { allow: 'POST' })
				response.end()
				return
			}
			if (!sameOrigin(request)) {
				sendJson(response, 403, { ok: false, error: 'cross-origin writes are refused' })
				return
			}
			const payload = await readPostBody(request)
			if (payload === null) {
				sendJson(response, 400, { ok: false, error: '请求内容不是合法 JSON' })
				return
			}
			const result = await applyRoutingSelect({
				mode: payload?.mode,
				activeGroup: payload?.activeGroup
			})
			sendJson(response, result.ok === true ? 200 : 503, result)
		}
	}), 'dsh-llm-hub: routing select route')

	// smart 模式的请求接管。global: true —— 根上下文的监听要覆盖所有 agent
	// （含子代理），否则「自动按额度切换」只对当前会话生效。
	// 任何异常都吞掉并返回 next() 的原 config：路由接管必须 fail-open，不能
	// 因为分组配置写错了一行让会话发不出请求。
	ctx.on('agent/request', async (payload, next) => {
		const config = await next()
		try {
			if (config === null || typeof config !== 'object') return config
			const state = routingGroupsOf()
			if (state.mode !== 'smart' || state.groups.length === 0) return config
			// 探测表空 = 还没人探过。后台热一把（不阻塞这次请求），这次照 fail-open 走原配
			// —— 否则「刚开机就发请求」会让智能路由一直等到用户开设置页才生效。
			if (baseVerdicts.size === 0) ensureAvailabilityFresh()
			const group = state.groups.find((candidate) => candidate.id === state.activeGroup) ?? state.groups[0]
			const candidates = [
				...(group.primary !== null ? [group.primary] : []),
				...group.fallbacks
			]
			const active = { provider: config.provider, model: config.model }
			const decision = pickSmartRoute(candidates, (provider) => routableStateFor(provider), active)
			lastSmartDecision.at = Date.now()
			lastSmartDecision.group = group.id
			lastSmartDecision.from = active
			lastSmartDecision.to = decision.to
			lastSmartDecision.reason = decision.reason
			if (decision.switched !== true || decision.to === null) return config
			return { ...config, provider: decision.to.provider, model: decision.to.model }
		} catch (error) {
			ctx.logger.warn(`dsh-llm-hub: smart routing intercept failed, keeping original config: ${error?.message ?? error}`)
			return config
		}
	}, { global: true })

	// ── 模型别名 ──────────────────────────────────────────────────────────────
	//
	// settings.dsh-llm-hub.aliases：把长 model id 映射成短显示名，典型场景：
	//   aliases:
	//     'deepseek-official/deepseek-reasoner': '推理'
	//     'modelgo/claude-3.5-sonnet': 'Sonnet'
	//
	// 设计取舍：
	//   - **只渲染短名 + 留完整 id 在 title**：别名只是「人话」，不能让 client 把 id
	//     也丢了 —— 用户复制 model id 粘到配置文件里的时候不能是「推理」。
	//   - **不绑死 provider**：key 是 `<provider>/<model>`，缺斜杠或 provider 含
	//     '/' 的不合法；保证 key 是 settings 段内的稳定引用。
	//   - **空值过滤**：值是空字符串或纯空白时视为未配置；不让「短名 = 」这种
	//     占位塞进 UI。
	//   - **路由是 GET**：纯读，不需要 POST；每次拉目录时连同读。
	const ALIAS_KEY_RE = /^[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_.+-]*$/i

	/**
	 * 读 `aliases` 段为「键 → 短名」map。
	 * @returns 规范化后的别名表（空值 / 非法 key 全过滤掉）。
	 */
	const aliasesOf = () => {
		// 真源是 dsh-llm-hub 段（1.5.0 注册）；legacy llm-deepseek 段只补缺。
		const hub = hubSectionOf() ?? {}
		const legacy = sectionOf() ?? {}
		const raw = {
			...(legacy.aliases !== null && typeof legacy.aliases === 'object' ? legacy.aliases : {}),
			...(hub.aliases !== null && typeof hub.aliases === 'object' ? hub.aliases : {})
		}
		const out = {}
		for (const [key, value] of Object.entries(raw)) {
			if (!ALIAS_KEY_RE.test(key)) continue
			if (typeof value !== 'string') continue
			const trimmed = value.trim()
			if (trimmed.length === 0) continue
			out[key] = trimmed
		}
		return out
	}

	/**
	 * 给一个 (provider, model) 找短名（无别名时返 null）。
	 * @param provider - provider id。
	 * @param model - model id。
	 * @returns 别名或 null。
	 */
	const aliasFor = (provider, model) => {
		if (typeof provider !== 'string' || typeof model !== 'string') return null
		const key = `${provider}/${model}`
		const aliases = aliasesOf()
		return aliases[key] ?? null
	}

	ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path: ALIASES_PATH,
		handler: (request, response) => {
			if (request.method !== 'GET' && request.method !== 'HEAD') {
				response.writeHead(405, { allow: 'GET, HEAD' })
				response.end()
				return
			}
			if (!sameOrigin(request)) {
				sendJson(response, 403, { ok: false, error: 'cross-origin reads are refused' })
				return
			}
			if (request.method === 'HEAD') {
				response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
				response.end()
				return
			}
			sendJson(response, 200, { ok: true, aliases: aliasesOf() })
		}
	}), 'dsh-llm-hub: aliases route')


	// ── harness 子代理 ────────────────────────────────────────────────────────

	// 把本机装好的外部 agent CLI（codex / claude / agy）注册成子代理提供方，详见
	// `./harness.js`。
	//
	// 为什么用**局部注入**而不是加进模块顶部的 `inject` 数组：`inject` 是硬依赖，
	// 少一个服务整个插件就不加载 —— 那会让「宿主没装子代理栈」的部署连余额和模型
	// 发现一起失去。局部注入只让 harness 这一段跟着服务走，缺了就不启用。
	ctx.inject(['subagents', 'subprocess'], (scope) => {
		applyHarness(scope).catch((error) => {
			scope.logger?.warn?.(`dsh-llm-hub: harness 探测失败：${error?.message ?? error}`)
		})
	})

	// 自检路由：`GET /api/dsh-llm-hub/harness` 报告探到了什么、注册了几个。
	//
	// 为什么需要它：宿主的 `info` 级日志**不落盘**（实测 launchd.log 里只有
	// event-dispatch / mcp / web url 三行），所以「provider 到底注册上了没有」
	// 从外部无从确认，只能靠在会话里真跑一次委派 —— 那要花钱调模型。这条路由
	// 让同一份判定可读，也是 client 半渲染 harness 卡的数据源。
	ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path: HARNESS_PATH,
		handler: (request, response) => {
			if (request.method !== 'GET' && request.method !== 'HEAD') {
				response.writeHead(405, { allow: 'GET, HEAD' })
				response.end()
				return
			}
			if (!sameOrigin(request)) {
				sendJson(response, 403, { ok: false, error: 'cross-origin reads are refused' })
				return
			}
			if (request.method === 'HEAD') {
				response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
				response.end()
				return
			}
			const report = harnessReport()
			sendJson(response, 200, {
				ok: true,
				probedAt: report.probedAt,
				// 还没探完（启动竞态）时 entries 是空的 —— 明说，不要让读者以为「一个都没装」。
				probed: report.probedAt > 0,
				harnesses: report.entries
			})
		}
	}), 'dsh-llm-hub: harness 自检路由')
}
