/**
 * dsh-llm-hub —— Client（浏览器）半。
 *
 * 在 **Models 设置页的 provider 卡片里** 显示 DeepSeek 账户余额与可用性；
 * 并为官方 pi-ai 路由（`llm-pi-ai` 段里的 modelgo / minimax / zai-coding-cn …）
 * 旁路补上网关可达性探测与目录拉取 —— 官方适配器占着自己的 discovery 坑、
 * 其 LISTABLE_PROTOCOLS 又不含 anthropic-messages，那部分缺口只能旁路补。
 *
 * ## 挂在哪
 *
 * 官方为"本仓库之外分发的插件"留了两个扩展位，本插件用的是
 * `settings.models.provider-card` —— 它**按 settings 命名空间做 key 分发**
 * （`entryKey = settingsNs`），所以注册 `key: 'llm-deepseek'` 就能收到
 * DeepSeek 官方直连那一张卡片的每次渲染，而 Models 页本身完全不知道我们是谁。
 * 官方文档（`slot-contract.d.ts`）原话：这两个座位就是给外部分发插件用的。
 *
 * 收到的 owner props 是 `{ provider, configured, keyConfigured }`，其中
 * `keyConfigured` 是本页的凭据 join 结果 —— 它决定我们要不要去查余额。
 *
 * ## 形态
 *
 * `classic script`：DSH 的 client 插件以 classic script 加载并由
 * `window.__ModuleLoader__.load({ id, factory })` 注册；**产物里不能出现顶层
 * import/export**，而 `factory(require)` 里的 `require` 才是拿 React 等模块的正路。
 * 因此本文件是源码即产物（无构建步骤，零依赖）。
 *
 * @module dsh-llm-hub/client
 */

window.__ModuleLoader__.load({
	// **必须是完整包名**（含 scope），宿主按 package.json 的 name 找这个注册 ——
	// 对不上就是 "loaded without registering ... via __ModuleLoader__.load"，
	// 而且整个 client bundle 一起失败（DSH 把所有插件打进一个 bundle），
	// 表现成「Failed to load plugins」，看不出是哪个插件的锅。
	//
	// 2026-09-17 踩到：上一版把包名迁到 @webkubor/ scope（commit f907589），
	// package.json 改了、这里漏了。同仓的 dsh-bloom-theme 用的是
	// PLUGIN_ID = "@webkubor/dsh-bloom-theme"，那个写法才是对的。
	id: '@dsh-plugins/dsh-llm-hub',
	factory: (require) => {
		var module = { exports: {} }
		var exports = module.exports

		const React = require('react')
		const h = React.createElement

		/** 与 host 半一致：官方直连适配器拥有的 settings 命名空间。 */
		const NS = 'dsh-llm-hub'
		/** 本插件注册进 provider-card 的 key —— 必须等于适配器的 settingsNs。 */
		const CARD_KEY = 'llm-deepseek'
		/** 官方直连的 provider id（见 dsh-llm-deepseek 的 PROVIDER）。 */
		const DEEPSEEK_PROVIDER = 'deepseek-official'
		/** host 半注册的余额路由。 */
		const BALANCE_URL = '/api/dsh-llm-hub/balance'
		/** host 半的余额预警路由。 */
		const WARNING_URL = '/api/dsh-llm-hub/warning/check'
		/** 本插件为 pi-ai 路由注册进 provider-card 的 key —— 等于 pi-ai 的 settingsNs。 */
		const PIAI_CARD_KEY = 'llm-pi-ai'
		/** host 半的 pi-ai 旁路路由前缀。 */
		const PIAI_BASE = '/api/dsh-llm-hub/pi-ai'
		/** 插件元信息端点（版本 / 仓库 / 反馈）。 */
		const META_URL = '/api/dsh-llm-hub/meta'

		/** 模型可用性：读缓存 / 强制全量重探（host 半同名路由）。 */
		/** harness 探测快照；host 半在 apply 时探一次，这里只读。 */
		const HARNESS_URL = '/api/dsh-llm-hub/harness'
		const AVAILABILITY_URL = '/api/dsh-llm-hub/availability'
		const AVAILABILITY_RECHECK_URL = '/api/dsh-llm-hub/availability/recheck'
		/** 用量统计：月度聚合 + 导出 CSV + 清空。 */
		const USAGE_URL = '/api/dsh-llm-hub/usage/summary'
		const USAGE_EXPORT_URL = '/api/dsh-llm-hub/usage/export'
		const ACTIVITY_URL = '/api/dsh-llm-hub/activity'
		/** 健康看板：所有 provider 的探测结果（延迟 / HTTP 状态 / 原因）。 */
		const HEALTH_URL = '/api/dsh-llm-hub/health'
		/** 智能路由建议：当前激活 + 推荐 fallback。 */
		const ROUTING_URL = '/api/dsh-llm-hub/routing/resolve'
		/** 路由组状态：模式、激活组、每组候选与可用性、最近实际路由。 */
		const ROUTING_STATE_URL = '/api/dsh-llm-hub/routing/state'
		/** 路由组切换：POST { mode?, activeGroup? }，持久化进 settings。 */
		const ROUTING_SELECT_URL = '/api/dsh-llm-hub/routing/select'
		/** 可路由目录：settings 里已配置的 provider 与模型（离线读，不打网关）。 */
		const ROUTING_CATALOG_URL = '/api/dsh-llm-hub/routing/catalog'
		/** 路由组编辑保存：POST { groups, mode?, activeGroup? }。 */
		const ROUTING_CONFIG_URL = '/api/dsh-llm-hub/routing/config'
		/** 模型别名：把长 id 显示成短名（人话）。 */
		const ALIASES_URL = '/api/dsh-llm-hub/aliases'
		const BILLING_MODE_URL = '/api/dsh-llm-hub/billing-mode'

		const LOCALES = {
			zh: {
				balance: '余额',
				loading: '查询中…',
				refresh: '刷新余额',
				retry: '重试',
				noKey: '未配置 API Key',
				billingUsage: '按量付费',
				billingSub: '套餐',
				billingSwitchToSub: '切换为套餐模式',
				billingSwitchToUsage: '切换为按量付费模式',
				noKeyHint: '在下方填入 DeepSeek API Key 后即可查询余额。',
				granted: '赠送',
				toppedUp: '充值',
				unavailable: '账户不可用',
				failed: '查询失败',
				harnessTitle: '外部 Agent',
				harnessReady: '可委派',
				harnessOccupied: '已由其它插件提供',
				harnessMissing: '未安装',
				harnessHintReady: '会话里可用 subagent_%s 把独立任务交给它',
				harnessHintOccupied: '本机装了，但这个提供方已被另一个插件注册',
				harnessHintMissing: '装上 %s 并重启 DSH，它就会出现',
				probe: '探测网关',
				probing: '探测中…',
				reachable: '可达',
				unreachable: '不可达',
				remoteCount: '网关在售',
				configuredModels: '已配',
				modelsUnit: '个模型',
				keyMissing: '未配 Key',
				copiedKey: '已复制 Key',
				showKey: '查看原密码',
				hideKey: '收起脱敏',
				showKeyHint: '点击复制完整 Key · 眼睛图标查看原密码',
				hideKeyHint: '点击复制完整 Key · 眼睛图标收起脱敏',
				showKeyUnavailable: '点击复制（当前凭据受安全保护仅展示脱敏标识）',
				noBaseURLHint: '没填服务地址，探测不了；模型只能手填',
				pullCatalog: '拉取目录',
				pick: '选择要用的模型',
				save: '保存到配置',
				saving: '保存中…',
				saved: '已保存',
				saveFail: '保存失败',
				configured: '已配置',
				inputImage: '图片',
				inputText: '仅文本',
				contextTag: '上下文',
				inputTitle: '保存时写入的输入类型',
				defaultImageToggle: '新模型默认接受图片',
				defaultImageHint: '写入该 provider 的 defaultInput：没写 input 的模型都按接受图片处理。个别纯文本模型请在模型选项里单独取消图片。',
				viewProject: 'GitHub',
				feedback: '问题反馈',
				share: '分享插件',
				shareCopied: '安装命令已复制',
				protocol: '协议',
				endpoint: '接入地址',
				pulling: '拉取中…',
				copyIds: '复制全部 id',
				copied: '已复制 id',
				copyFail: '复制失败',
				statusFail: '状态读取失败',
				statusLoading: '读取中…',
				remain: '余',
				used: '已用',
				week: '周',
				planQuota: '配额',
				availabilityRecheck: '重新探测全部',
				availabilityRechecking: '探测中…',
				availabilityHiddenCount: '已隐藏',
				availabilityUnavailable: '已从下拉隐藏',
				availabilityFailed: '可用性读取失败',
				healthTitle: 'Provider 健康看板',
				healthState: { available: '可用', unavailable: '不可用', unknown: '未知' },
				healthLatency: '延迟',
				healthStatus: 'HTTP',
				healthReason: '原因',
				healthCheckedAt: '探测于',
				healthNoData: '还没有任何探测',
				healthRecheck: '重新探测',
				healthRechecking: '探测中…',
				routingTitle: '当前路由',
				routingActive: '当前',
				routingSuggestion: '建议切换到',
				routingUnconfigured: '未配置主力模型',
				routingFallback: 'fallback',
				routingPrimary: '主力',
				routingNoRecommendation: '全部不可用',
				routingLoading: '路由解析中…',
				routingNav: '路由',
				// 只讲「这页怎么改」。原先这里还复述了一遍「按顺序取第一个可用的」，
				// 而下面的规则块和模式提示已经各讲了一次 —— 同一件事在三屏之内说了三遍。
				routingPageDesc: '每个组是一串按优先级排的模型：第一个是主力，后面依次兜底。点「设为主力」或直接在下拉框里换模型来调整顺序。',
				routeChipSmart: '智能',
				routeChipManual: '手动',
				routeChipModeSmart: '智能路由',
				routeChipModeManual: '手动模型',
				routeChipWouldRoute: '将路由到',
				routeChipLastRoute: '最近实际',
				routeChipReasonNone: '候选全部不可用',
				routeChipFailOpen: '路由失败时按原配置发出',
				routeRuleTitle: '规则',
				routeRuleText: '按组内顺序取第一个可用；探测失败或额度耗尽的自动跳过；全不可用则保持原样（fail-open）。顺序即优先级 —— 固定成本（包月/订阅）放前面，按量付费放后面兜底。',
				routeSmartNotice: '已接管：输入框的模型下拉只作参考，实际请求按本卡规则走（实时结果见聊天框左侧 chip）。',
				routeChipNoSwitch: '模型切换请用上方主模型下拉',
				routeManualNotice: '未接管：请求还是用你在模型下拉里选的；点「智能路由」才按本卡规则自动切。',
				routeEditHint: '改动会自动保存到 settings.dsh-llm-hub.routing',
				routeSave: '保存',
				routeSaved: '已保存',
				routeSaveFailed: '保存失败',
				routeSaving: '保存中…',
				routeAutoSaved: '已自动保存',
				routeRetry: '重试',
				routeEdit: '编辑',
				routeCollapse: '收起',
				routeMakePrimary: '设为主力',
				routeNotePlaceholder: '备注',
				routeGroupNotePlaceholder: '这组的备注（比如：公司报销额度，先用它）',
				routeAddCandidate: '+ 添加候选',
				routeAddProvider: '提供方',
				routeAddModel: '模型',
				routeAdd: '添加',
				routeNewGroup: '+ 新建组',
				routeDeleteGroup: '删除该组',
				routeUp: '上移',
				routeDown: '下移',
				routeNoCandidate: '（还没加候选）',
				routeFallbackCount: '条兜底',
				routeRemove: '移除',
				routeGroupLabelPlaceholder: '组名（公司 / 个人）',
				routeActiveTag: '当前组',
				routeSetActive: '设为当前组',
				routePrimaryTag: '主力',
				routeFallbackTag: '备',
				routeNoCatalog: '读不到 provider 目录 —— 先在设置里配好 provider 再来加候选',
				routeDropped: '有配置被忽略',
				routeMultimodalTip: '多模态：输入含图像等非文本模态（来自 settings 的模态声明）',
				routeMultimodalShort: '图像',
				routeReasoningTip: '思考链：该模型声明的推理档位（来自 settings 的 reasoningEfforts）',
				routeReasoningShort: '思考',
				aliasesMissing: '尚未配置别名',
				heroTitle: 'LLM 矩阵概览',
				heroProviders: '活跃提供方',
				heroModels: '可用模型',
				heroFastest: '最优延迟',
				heroSecurity: '凭据防护',
				heroSecSafe: '零明文脱敏中',
				presetsDocsBtn: '获取 Key ↗',
				usageTitle: '本月用量',
				usageCalls: '次调用',
				usageInput: '输入',
				usageOutput: '输出',
				usageCache: '缓存',
				usageTotal: '合计',
				usageTopModels: '最常用模型',
				usageDisabled: '用量统计未启用',
				usageExport: '导出 CSV',
				usageExported: '已复制 CSV 内容',
				usageExportFail: '导出失败',
				usageClear: '清空记录',
				usageCleared: '已清空',
				usageClearConfirm: '确认清空？',
				usageNoData: '本月还没有记录',
				suiteTitle: 'Webkubor DSH 扩展家族',
				suiteDesc: '一键构建完整智能体开发环境',
				suiteActive: '已激活',
				suiteUnknown: '判定不可用',
				suiteCopyInstall: '复制安装',
				suiteCopied: '已复制命令',
				'model-origin.via': '来源：{provider}',
				'model-origin.account': '账号',
				'model-origin.api': 'API'
			},
			en: {
				balance: 'Balance',
				loading: 'Checking…',
				refresh: 'Refresh balance',
				retry: 'Retry',
				noKey: 'No API key',
				noKeyHint: 'Add a DeepSeek API key below to see the balance.',
				billingUsage: 'Pay-As-You-Go',
				billingSub: 'Plan',
				billingSwitchToSub: 'Switch to Plan mode',
				billingSwitchToUsage: 'Switch to Pay-As-You-Go mode',
				granted: 'Granted',
				toppedUp: 'Topped up',
				unavailable: 'Account unavailable',
				failed: 'Balance check failed',
				harnessTitle: 'External agents',
				harnessReady: 'ready',
				harnessOccupied: 'provided by another plugin',
				harnessMissing: 'not installed',
				harnessHintReady: 'Delegate a standalone task with subagent_%s',
				harnessHintOccupied: 'Installed here, but another plugin already registered this provider',
				harnessHintMissing: 'Install %s and restart DSH to make it appear',
				probe: 'Probe gateway',
				probing: 'Probing…',
				reachable: 'Reachable',
				unreachable: 'Unreachable',
				remoteCount: 'remote',
				configuredModels: 'configured',
				modelsUnit: 'models',
				keyMissing: 'No key',
				copiedKey: 'Key copied',
				showKey: 'Show key',
				hideKey: 'Mask key',
				showKeyHint: 'Click to copy full key · Eye icon to reveal',
				hideKeyHint: 'Click to copy full key · Eye icon to mask',
				showKeyUnavailable: 'Click to copy masked key',
				noBaseURLHint: 'No service address configured — probing unavailable, models are hand-typed',
				pullCatalog: 'Fetch catalog',
				pick: 'Pick models',
				save: 'Save to config',
				saving: 'Saving…',
				saved: 'Saved',
				saveFail: 'Save failed',
				configured: 'configured',
				inputImage: 'image',
				inputText: 'text only',
				contextTag: 'context',
				inputTitle: 'Input types written on save',
				defaultImageToggle: 'New models accept images by default',
				defaultImageHint: 'Writes the provider\u2019s defaultInput: models without their own input are treated as image-capable. Untick image per model for text-only ones.',
				viewProject: 'GitHub',
				feedback: 'Report an issue',
				share: 'Share',
				shareCopied: 'Install command copied',
				protocol: 'Protocol',
				endpoint: 'Endpoint',
				pulling: 'Fetching…',
				copyIds: 'Copy all ids',
				copied: 'Ids copied',
				copyFail: 'Copy failed',
				statusFail: 'Status check failed',
				statusLoading: 'Loading…',
				remain: 'left',
				used: 'used',
				week: 'wk',
				planQuota: 'quota',
				availabilityRecheck: 'Re-check all',
				availabilityRechecking: 'Checking…',
				availabilityHiddenCount: 'hidden',
				availabilityUnavailable: 'hidden from dropdown',
				availabilityFailed: 'Availability read failed',
				healthTitle: 'Provider health',
				healthState: { available: 'up', unavailable: 'down', unknown: 'unknown' },
				healthLatency: 'latency',
				healthStatus: 'HTTP',
				healthReason: 'reason',
				healthCheckedAt: 'probed at',
				healthNoData: 'no probes yet',
				healthRecheck: 'Re-check all',
				healthRechecking: 'Checking…',
				routingTitle: 'Current routing',
				routingActive: 'Active',
				routingSuggestion: 'Try switching to',
				routingUnconfigured: 'routing not configured',
				routingFallback: 'fallback',
				routingPrimary: 'primary',
				routingNoRecommendation: 'none available',
				routingLoading: 'resolving routing…',
				routingNav: 'Routing',
				routingPageDesc: 'Each group is a priority-ordered list: the first is primary, the rest follow as fallbacks. Use “Make primary” or swap the model in a dropdown to change the order.',
				routeChipSmart: 'Smart',
				routeChipManual: 'Manual',
				routeChipModeSmart: 'Smart routing',
				routeChipModeManual: 'Manual model',
				routeChipWouldRoute: 'Routes to',
				routeChipLastRoute: 'Last used',
				routeChipReasonNone: 'All candidates unavailable',
				routeChipFailOpen: 'Falls back to your selection when routing fails',
				routeRuleTitle: 'Rule',
				routeRuleText: 'First usable candidate in group order wins; failed probes and exhausted quotas are skipped; if none is usable the original selection is kept (fail-open). Order is priority — fixed-cost plans first, metered pay-as-you-go last.',
				routeSmartNotice: 'Takeover is on: the composer model dropdown is only a reference; requests follow this card (live result shows in the chip beside the composer).',
				routeChipNoSwitch: 'Switch models from the model selector above',
				routeManualNotice: 'Not taking over: requests still use the model you picked in the dropdown. Switch to Smart routing to auto-select.',
				routeEditHint: 'Changes auto-save to settings.dsh-llm-hub.routing',
				routeSaving: 'Saving…',
				routeAutoSaved: 'Auto-saved',
				routeRetry: 'Retry',
				routeEdit: 'Edit',
				routeCollapse: 'Collapse',
				routeMakePrimary: 'Make primary',
				routeNotePlaceholder: 'Note',
				routeGroupNotePlaceholder: 'Group note (e.g. company quota, use first)',
				routeSave: 'Save',
				routeSaved: 'Saved',
				routeSaveFailed: 'Save failed',
				routeAddCandidate: '+ Add candidate',
				routeAddProvider: 'Provider',
				routeAddModel: 'Model',
				routeAdd: 'Add',
				routeNewGroup: '+ New group',
				routeDeleteGroup: 'Delete group',
				routeUp: 'Move up',
				routeDown: 'Move down',
				routeNoCandidate: '(no candidates yet)',
				routeFallbackCount: 'fallbacks',
				routeRemove: 'Remove',
				routeGroupLabelPlaceholder: 'Group name (work / personal)',
				routeActiveTag: 'active',
				routeSetActive: 'Set active',
				routePrimaryTag: 'primary',
				routeFallbackTag: 'alt',
				routeNoCatalog: 'No provider directory — configure a provider first',
				routeDropped: 'Some entries ignored',
				routeMultimodalTip: 'Multimodal: accepts non-text input such as images (from the modality declared in settings)',
				routeMultimodalShort: 'vision',
				routeReasoningTip: 'Reasoning chain: effort levels declared by this model (from settings.reasoningEfforts)',
				routeReasoningShort: 'think',
				aliasesMissing: 'no aliases configured',
				heroTitle: 'LLM Matrix Overview',
				heroProviders: 'Active providers',
				heroModels: 'Models',
				heroFastest: 'Fastest ping',
				heroSecurity: 'Key security',
				heroSecSafe: 'Masked in memory',
				presetsDocsBtn: 'Get Key ↗',
				usageTitle: 'This month',
				usageCalls: 'calls',
				usageInput: 'in',
				usageOutput: 'out',
				usageCache: 'cached',
				usageTotal: 'total',
				usageTopModels: 'top models',
				usageDisabled: 'usage tracking not enabled',
				usageExport: 'Export CSV',
				usageExported: 'CSV copied',
				usageExportFail: 'Export failed',
				usageClear: 'Clear records',
				usageCleared: 'Cleared',
				usageClearConfirm: 'Confirm clear?',
				usageNoData: 'no calls this month yet',
				suiteTitle: 'Webkubor DSH Plugin Suite',
				suiteDesc: 'One-click full agent development environment',
				suiteActive: 'Active',
				suiteUnknown: 'Undetectable',
				suiteCopyInstall: 'Copy install',
				suiteCopied: 'Command copied',
				'model-origin.via': 'via {provider}',
				'model-origin.account': 'acct',
				'model-origin.api': 'API'
			}
		}

		/** 词典未就绪时的兜底（键原样返回，绝不显示 undefined）。 */
		const fallbackT = (key) => (LOCALES.zh[key] ?? key)

		/**
		 * 全局别名表 —— 启动时拉一次，所有组件共用。
		 *
		 * 数据来源 `GET /api/dsh-llm-hub/aliases`：返回 `{ ok, aliases: { "<provider>/<model>": "短名" } }`。
		 * 启动后注入一次，所有 picker 行都用它把长 id 翻成短名。
		 * 失败/未配置：aliasesMap = {}，aliasFor 永远返 null，UI 退回到只显示 model.id
		 * （与没装本插件时一致）。
		 *
		 * 为什么不在每张卡 mount 时各自 fetch：每个卡都发一次就 N 张卡 N 个请求，
		 * 还要写一份交叉去重。集中一次、所有卡读同一份快照就完事。
		 * @returns {{ map, aliasFor }}
		 */
		const aliasesStore = (() => {
			let map = {}
			const listeners = new Set()
			const publish = (next) => {
				map = next
				for (const listener of [...listeners]) { try { listener() } catch { /* 不让订阅者炸 */ } }
			}
			const aliasFor = (provider, model) => {
				if (typeof provider !== 'string' || typeof model !== 'string') return null
				return map[`${provider}/${model}`] ?? null
			}
			fetch(ALIASES_URL, { headers: { accept: 'application/json' } })
				.then((res) => res.json())
				.then((body) => {
					if (body !== null && typeof body === 'object' && body.ok === true && typeof body.aliases === 'object' && body.aliases !== null) {
						publish(body.aliases)
					}
				})
				.catch(() => { /* 静默：UI 退回 model.id 渲染 */ })
			return {
				aliasFor,
				/** 订阅别名表变更 —— 组件 mount 后调用一次，以后改了会刷新。 */
				subscribe(listener) {
					listeners.add(listener)
					return () => listeners.delete(listener)
				},
				snapshot: () => map
			}
		})()

		/** 注入一次卡片样式；用 DSH 主题变量，明暗自适应。 */
		function ensureStyle() {
			const id = 'dsh-llm-hub-style'
			if (document.getElementById(id) !== null) return
			const style = document.createElement('style')
			style.id = id
			style.textContent = [
				'@keyframes dsh-llm-hub-spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}',
				'.dsh-llm-hub-spin{animation:dsh-llm-hub-spin 1s linear infinite;display:inline-block}',
				// 清爽无边框 List Card 容器：自然融入宿主，呼吸感通透
				// 模型行来源徽标：低调、不抢模型名的视觉权重，用宿主次级文字色
				'.dshllmh-model-origin{display:inline-flex;align-items:center;gap:6px;min-width:0}',
				// 模型名必须**显式**取宿主主文字色，不能靠 inherit：宿主下拉的
				// option 是 color:inherit，一路继承到 .menu；主题插件把某层 token
				// 调淡、或 option 处于 disabled（宿主用 label-dimmed），继承链断在
				// 哪层名字就跟着变淡 —— 2026-11-22 实测浅色主题下模型名几乎看不见。
				// 锁定官方 token 后与主题解耦。
				'.dshllmh-model-origin__name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
				'color:var(--dsw-alias-label-primary,currentColor)}',
				'.dshllmh-model-origin__tag{flex:none;font-size:10px;line-height:14px;padding:1px 6px;border-radius:99px;',
				'background:color-mix(in oklab,var(--dsw-alias-label-secondary,currentColor) 10%,transparent);',
				'color:var(--dsw-alias-label-secondary,currentColor);opacity:.85;user-select:none;cursor:help}',
				'.dsh-llm-hub-card{display:flex;flex-direction:column;gap:6px;margin-top:4px;',
				'padding:4px 0 2px 0;border:none;background:transparent;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
				'.dsh-llm-hub-card__meta{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;min-width:0}',
				'.dsh-llm-hub-card__tags{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}',
				'.dsh-llm-hub-meta-sep{opacity:.35;font-size:10px;user-select:none;margin:0 1px}',
				'.dsh-llm-hub-meta-text{font-size:11.5px;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
				'.dsh-llm-hub-card__actions{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding-top:2px}',
				'.dsh-llm-hub-card__btn-group{display:flex;align-items:center;gap:5px;flex-wrap:wrap}',
				'.dsh-llm-hub-card__status-group{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-left:auto}',
				// 兼容旧 balance 容器类名
				'.dsh-llm-hub-balance{display:flex;align-items:center;gap:8px;flex-wrap:wrap;',
				'margin-top:4px;padding:4px 0;border:none;background:transparent;',
				'font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
				'.dsh-llm-hub-balance--stack{flex-direction:column;align-items:stretch;gap:6px}',
				'.dsh-llm-hub-balance__facts{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}',
				'.dsh-llm-hub-balance-label{font-size:12px;color:var(--dsw-alias-label-secondary);font-weight:500}',
				'.dsh-llm-hub-amount{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);',
				'font-variant-numeric:tabular-nums;letter-spacing:-0.2px}',
				'.dsh-llm-hub-amount.is-low{color:var(--dsw-alias-state-error-primary)}',
				'.dsh-llm-hub-subtext{font-size:11px;color:var(--dsw-alias-label-secondary);opacity:.8}',
				'.dsh-llm-hub-warn{color:var(--dsw-alias-state-warn-primary);font-size:11px}',
				'.dsh-llm-hub-error{color:var(--dsw-alias-state-error-primary);font-size:11px}',
				'.dsh-llm-hub-billing-capsule{display:inline-flex;align-items:center;background:var(--dsw-alias-fill-quaternary, rgba(125,125,125,0.08));border-radius:12px;padding:1.5px;gap:2px;user-select:none;margin-right:2px}',
				'.dsh-llm-hub-billing-pill{font-size:10px;line-height:14px;padding:1px 6px;border-radius:10px;cursor:pointer;color:var(--dsw-alias-label-tertiary);transition:all .15s ease}',
				'.dsh-llm-hub-billing-pill:hover{color:var(--dsw-alias-label-primary)}',
				'.dsh-llm-hub-billing-pill.is-active{font-weight:600;background:var(--dsw-alias-fill-primary, #fff);box-shadow:0 1px 2px rgba(0,0,0,0.08)}',
				'.dsh-llm-hub-billing-pill.is-active.is-usage{color:#2563eb}',
				'.dsh-llm-hub-billing-pill.is-active.is-sub{color:#059669}',
				'.dsh-llm-hub-key-chip{display:inline-flex;align-items:center;gap:3px;font-size:10.5px;padding:1px 5px;border-radius:4px;background:var(--dsw-alias-fill-quaternary, rgba(125,125,125,0.06));border:1px solid var(--dsw-alias-line-secondary, rgba(125,125,125,0.15));margin-right:4px}',
				'.dsh-llm-hub-key-chip.is-down{opacity:.6;border-style:dashed}',
				// 去掉粗糙灰底框，改用轻量排版标签
				'.dsh-llm-hub-tag{display:inline-flex;align-items:center;gap:3px;padding:0 2px;',
				'border:none;background:transparent;',
				'color:var(--dsw-alias-label-secondary);font-size:11.5px;white-space:nowrap;line-height:16px}',
				'.dsh-llm-hub-tag--muted{opacity:.65}',
				'.dsh-llm-hub-warn-badge{display:inline-flex;align-items:center;gap:3px;padding:1px 5px;border-radius:3px;',
				'border:.5px solid var(--dsw-alias-state-warn-primary);background:rgba(234,179,8,.08);',
				'color:var(--dsw-alias-state-warn-primary);font-size:10.5px}',
				// 现代 Ghost 微操作按钮：去硬框、低视觉干扰
				'.dsh-llm-hub-btn{box-sizing:border-box;display:inline-flex;align-items:center;gap:3px;',
				'height:22px;padding:0 6px;font:inherit;font-size:11px;line-height:1;color:var(--dsw-alias-label-secondary);',
				'background:transparent;cursor:pointer;border:.5px solid var(--dsw-alias-border-l1);',
				'border-radius:4px;white-space:nowrap;transition:all .15s ease}',
				'.dsh-llm-hub-btn:hover:not(:disabled){color:var(--dsw-alias-label-primary);',
				'background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-border-l2)}',
				'.dsh-llm-hub-btn:disabled{cursor:default;opacity:.45}',
				// API Key 徽章：透明极简底色，精致内联 SVG
				'.dsh-llm-hub-key-badge{box-sizing:border-box;display:inline-flex;align-items:center;',
				'height:20px;padding:0 3px 0 6px;gap:3px;border-radius:4px;flex:0 0 auto;',
				'border:.5px solid var(--dsw-alias-border-l1);background:transparent;',
				'color:var(--dsw-alias-label-secondary);font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;',
				'font-size:10.5px;cursor:pointer;user-select:none;transition:all .15s ease;max-width:260px}',
				'.dsh-llm-hub-quota-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
				'.dsh-llm-hub-key-badge:hover{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary);',
				'background:var(--dsw-alias-bg-layer-2)}',
				'.dsh-llm-hub-key-badge.is-copied{border-color:var(--dsw-alias-state-success-primary,#10b981);',
				'color:var(--dsw-alias-state-success-primary,#10b981);background:rgba(16,185,129,.08)}',
				'.dsh-llm-hub-key-badge__text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;line-height:1}',
				'.dsh-llm-hub-key-badge__copied{display:inline-flex;align-items:center;gap:3px;font-weight:500}',
				'.dsh-llm-hub-key-badge__btn{display:inline-flex;align-items:center;justify-content:center;',
				'width:16px;height:16px;padding:0;border:0;background:0 0;color:inherit;cursor:pointer;',
				'border-radius:3px;opacity:.65;transition:all .12s ease;flex:none}',
				'.dsh-llm-hub-key-badge__btn:hover{opacity:1;background:var(--dsw-alias-interactive-bg-hover)}',
				'.dsh-llm-hub-key-badge__btn.is-active{opacity:1;color:var(--dsw-alias-brand-primary)}',
				// 直接融入 Provider 行的健康与延迟微徽章
				'.dsh-llm-hub-health-badge{display:inline-flex;align-items:center;gap:4.5px;font-size:11px;',
				'font-variant-numeric:tabular-nums;line-height:1;color:var(--dsw-alias-label-secondary)}',
				'.dsh-llm-hub-health-badge.is-ok{color:var(--dsw-alias-state-success-primary,#10b981)}',
				'.dsh-llm-hub-health-badge.is-err{color:var(--dsw-alias-state-error-primary,#ef4444)}',
				'.dsh-llm-hub-health-dot{width:5px;height:5px;border-radius:50%;flex:none}',
				'.dsh-llm-hub-health-dot.is-ok{background:var(--dsw-alias-state-success-primary,#10b981);box-shadow:0 0 4px rgba(16,185,129,.4)}',
				'.dsh-llm-hub-health-dot.is-err{background:var(--dsw-alias-state-error-primary,#ef4444);box-shadow:0 0 4px rgba(239,68,68,.4)}',
				// 状态指示条与小圆点（保留以兼容历史与测试）
				'.dsh-llm-hub-status-text{display:inline-flex;align-items:center;gap:5px;font-size:11px;',
				'color:var(--dsw-alias-label-secondary)}',
				'.dsh-llm-hub-status-text.is-err{color:var(--dsw-alias-state-error-primary)}',
				'.dsh-llm-hub-status-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-label-secondary);flex:none}',
				'.dsh-llm-hub-status-dot.is-ok{background:var(--dsw-alias-state-success-primary,#10b981);',
				'box-shadow:0 0 5px rgba(16,185,129,.5)}',
				'.dsh-llm-hub-status-dot.is-err{background:var(--dsw-alias-state-error-primary);',
				'box-shadow:0 0 5px rgba(239,68,68,.5)}',
				'.dsh-llm-hub-dot-sep{opacity:.35;margin:0 1px}',
				// harness
				'.dsh-llm-hub-harness{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px;',
				'padding:8px 12px;border-radius:8px;border:1px solid var(--bloom-hairline,rgba(255,255,255,.06));',
				'background:var(--dsw-alias-bg-layer-2,rgba(255,255,255,.02));backdrop-filter:blur(8px);',
				'font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-secondary)}',
				'.dsh-llm-hub-harness__title{font-size:11px;font-weight:600;color:var(--dsw-alias-label-tertiary);letter-spacing:.2px;margin-right:2px}',
				'.dsh-llm-hub-harness__chip{display:inline-flex;align-items:center;gap:5px;',
				'padding:3px 9px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08));',
				'background:var(--dsw-alias-bg-layer-3,rgba(255,255,255,.03));transition:all .15s ease}',
				'.dsh-llm-hub-harness__chip:hover{border-color:var(--bloom-accent,#5fa8b2);background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08))}',
				'.dsh-llm-hub-harness__chip--missing{opacity:.45}',
				'.dsh-llm-hub-harness__dot{width:5px;height:5px;border-radius:50%;',
				'background:var(--dsw-alias-label-secondary);flex:none}',
				'.dsh-llm-hub-harness__dot--ready{background:var(--dsw-alias-state-success-primary,#10b981);box-shadow:0 0 6px rgba(16,185,129,.6)}',
				'.dsh-llm-hub-harness__name{color:var(--dsw-alias-label-primary);font-weight:550}',
				'.dsh-llm-hub-harness__state{opacity:.75}',
				// 目录选择器 Drawer
				'.dsh-llm-hub-picker{margin-top:6px;padding:8px 10px;border-radius:6px;',
				'border:.5px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2)}',
				'.dsh-llm-hub-picker__head{display:flex;align-items:center;justify-content:space-between;',
				'gap:8px;font-size:11.5px;color:var(--dsw-alias-label-secondary);margin-bottom:6px}',
				'.dsh-llm-hub-picker__list{max-height:200px;overflow-y:auto;display:flex;',
				'flex-direction:column;gap:2px}',
				'.dsh-llm-hub-picker__item{display:flex;align-items:center;gap:6px;font-size:11.5px;',
				'line-height:20px;color:var(--dsw-alias-label-primary);cursor:pointer}',
				'.dsh-llm-hub-picker__id{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}',
				'.dsh-llm-hub-picker__tag{font-size:10.5px;padding:0 4px;border-radius:3px;',
				'color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-3)}',
				'.dsh-llm-hub-picker__tag--image{color:var(--dsw-alias-brand-primary)}',
				'.dsh-llm-hub-picker__head-left{display:inline-flex;align-items:center;gap:10px;flex-wrap:wrap}',
				'.dsh-llm-hub-picker__default{display:inline-flex;align-items:center;gap:4px;font-size:11px;',
				'cursor:pointer;color:var(--dsw-alias-label-secondary)}',
				// 页脚
				'.dsh-llm-hub-foot{display:flex;align-items:center;gap:8px;margin-top:10px;flex-wrap:wrap;',
				'padding:2px 2px;font-size:11px;color:var(--dsw-alias-label-secondary)}',
				'.dsh-llm-hub-foot__name{font-variant-numeric:tabular-nums;opacity:.85;font-family:ui-monospace,monospace;font-size:10.5px}',
				'.dsh-llm-hub-foot__link{color:var(--dsw-alias-label-secondary);text-decoration:none;',
				'border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08));background:var(--dsw-alias-bg-layer-3,rgba(255,255,255,.02));',
				'padding:3px 8px;border-radius:5px;font:inherit;font-size:10.5px;cursor:pointer;display:inline-flex;align-items:center;gap:4px;transition:all .15s ease}',
				'.dsh-llm-hub-foot__link:hover:not(:disabled){color:var(--dsw-alias-label-primary);border-color:var(--bloom-accent,#5fa8b2);background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08));text-decoration:none}',
				'.dsh-llm-hub-chip{box-sizing:border-box;display:inline-flex;align-items:center;height:20px;padding:0 6px;',
				'border-radius:10px;font-size:10.5px;line-height:14px;white-space:nowrap;',
				'border:.5px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}',
				'.dsh-llm-hub-chip--hidden{border-color:var(--dsw-alias-state-error-primary);',
				'color:var(--dsw-alias-state-error-primary)}',
				'.dsh-llm-hub-foot__hidden{color:var(--dsw-alias-state-error-primary)}',
				// 用量卡：紧凑通透，不再沉重
				'.dsh-llm-hub-usage{display:flex;flex-direction:column;gap:6px;margin-top:10px;',
				'padding:8px 10px;border-radius:6px;',
				'border:.5px solid var(--dsw-alias-border-l1);background:transparent;',
				'font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-secondary)}',
				'.dsh-llm-hub-usage__head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
				'.dsh-llm-hub-usage__title{color:var(--dsw-alias-label-primary);font-weight:600}',
				'.dsh-llm-hub-usage__facts{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
				'.dsh-llm-hub-usage__tag{display:inline-flex;align-items:center;gap:3px;padding:0 5px;',
				'border-radius:3px;border:.5px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);font-size:10.5px}',
				'.dsh-llm-hub-usage__top{display:flex;flex-direction:column;gap:2px;margin-top:2px}',
				'.dsh-llm-hub-usage__top-row{display:flex;justify-content:space-between;gap:8px;',
				'color:var(--dsw-alias-label-primary);font-size:11px}',
				'.dsh-llm-hub-usage__top-row small{color:var(--dsw-alias-label-secondary);opacity:.8}',
				'.dsh-llm-hub-usage__actions{display:flex;gap:10px;flex-wrap:wrap;padding-top:4px;border-top:.5px solid var(--dsw-alias-border-l1)}',
				// 健康看板：样式保留以兼容
				'.dsh-llm-hub-health{display:none}',
				// 当前路由卡
				'padding:8px 10px;border-radius:6px;',
				'border:.5px solid var(--dsw-alias-border-l1);background:transparent;',
				'font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-secondary)}',
				'border-radius:3px;border:.5px solid var(--dsw-alias-border-l2);',
				'background:transparent;font-size:10.5px;color:var(--dsw-alias-label-secondary);transition:all .15s ease}',
				// 主力：品牌色徽标，与兜底行的中性色拉开差距
				'color:var(--dsw-alias-brand-primary,#3b82f6);',
				'border-color:var(--dsw-alias-brand-primary,#3b82f6);',
				'background:var(--dsw-alias-bg-layer-3,rgba(255,255,255,.06));font-weight:600}',
				// capability 标识：思考 / 多模态。两枚 chip 同形，左思考、右图像；
				// 边色走 state 提示色，跟健康状态 chip 区分开 —— 一个说「能干什么」，
				// 一个说「能不能用」。
				'display:inline-flex;align-items:center;justify-content:center;height:18px;min-width:20px;padding:0 3px;',
				'border-radius:3px;font-size:10px;line-height:14px;font-weight:500;',
				'background:transparent;cursor:help}',
				// 思考：走 warn 主题色（消耗更多 token、需要警觉）
				'border:.5px solid var(--dsw-alias-state-warn-primary);',
				'color:var(--dsw-alias-state-warn-primary)}',
				// 多模态：走 success 主题色（输入更丰富 = 好）
				'border:.5px solid var(--dsw-alias-state-success-primary);',
				'color:var(--dsw-alias-state-success-primary)}',
				// composer 快切 chip（conversation.input.left）
				'.dsh-llm-hub-route{position:relative;display:inline-flex}',
				'.dsh-llm-hub-route__btn{box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;height:24px;',
				'padding:0 10px;border-radius:999px;border:.5px solid rgba(255,255,255,.14);',
				'background:rgba(255,255,255,.04);box-shadow:inset 0 1px 0 rgba(255,255,255,.1),0 2px 8px rgba(0,0,0,.18);',
				'cursor:pointer;font:inherit;font-size:11px;color:var(--dsw-alias-label-secondary);',
				'transition:transform .18s cubic-bezier(0.22,1,0.36,1),border-color .18s ease,background .18s ease,box-shadow .18s ease,color .18s ease;white-space:nowrap}',
				'.dsh-llm-hub-route__btn:hover{transform:translateY(-1px);border-color:rgba(234,179,68,.45);color:var(--dsw-alias-label-primary);',
				'background:rgba(255,255,255,.08);box-shadow:inset 0 1px 0 rgba(255,255,255,.16),0 4px 14px rgba(234,179,68,.16)}',
				'.dsh-llm-hub-route__btn:active{transform:scale(.97)}',
				'.dsh-llm-hub-route__btn.is-open{border-color:rgba(234,179,68,.55);color:var(--dsw-alias-label-primary);background:rgba(234,179,68,.10)}',
				'.dsh-llm-hub-route__btn.is-smart{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary)}',
				'.dsh-llm-hub-route__btn.is-busy{opacity:.55;cursor:progress}',
				'.dsh-llm-hub-route__mark{font-size:11px;line-height:1}',
				'@keyframes dshllmhPopIn{0%{opacity:0;transform:translateY(8px) scale(.97)}100%{opacity:1;transform:translateY(0) scale(1)}}',
				'@keyframes dshllmhPulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.42;transform:scale(.82)}}',
				'@keyframes dshllmhBubble{0%{transform:translateY(0) scale(.85);opacity:0}25%{opacity:.72}85%{opacity:.5}100%{transform:translateY(-86px) scale(1.15);opacity:0}}',
				'@keyframes dshllmhWave{0%,100%{transform:translateX(-4%) scaleY(1)}50%{transform:translateX(4%) scaleY(1.25)}}',
				'.dsh-llm-hub-route__menu{position:absolute;bottom:calc(100% + 14px);left:0;z-index:200;min-width:240px;',
				'padding:12px;border-radius:16px;border:1px solid rgba(255,255,255,.15);',
				'background:#14161d;background-color:var(--dsw-alias-bg-base,#14161d);opacity:1;',
				'box-shadow:inset 0 1px 0 rgba(255,255,255,.14),0 22px 54px rgba(0,0,0,.62),0 0 0 .5px rgba(255,255,255,.06);',
				'animation:dshllmhPopIn .22s cubic-bezier(0.22,1,0.36,1) both;transform-origin:bottom left;display:flex;flex-direction:column;gap:8px;font-size:11px}',
				'.dshllmh-pill-row{display:inline-flex;align-items:center;gap:8px;line-height:1}',
				'.dshllmh-pill-dot{width:5px;height:5px;border-radius:999px;background:#eab344;box-shadow:0 0 8px rgba(234,179,68,.85);animation:dshllmhPulse 1.4s ease-in-out infinite}',
				'.dshllmh-pill-item{display:inline-flex;align-items:center;gap:3.5px;font-family:var(--dsw-mono,ui-monospace,SFMono-Regular,monospace);font-variant-numeric:tabular-nums;font-size:11px}',
				'.dshllmh-pill-ico{width:11px;height:11px;flex:none;opacity:.88}',
				'.dshllmh-ctx-shell{display:flex;gap:14px;min-width:410px;max-width:450px;padding:2px;color:var(--dsw-alias-label-primary)}',
				'.dshllmh-tube-col{width:84px;flex:none;display:flex;flex-direction:column;align-items:center;justify-content:space-between;gap:8px;padding:2px 0}',
				'.dshllmh-tube-head{width:100%;display:flex;align-items:baseline;justify-content:space-between;font-size:10.5px;color:var(--dsw-alias-label-secondary);font-family:var(--dsw-mono,ui-monospace,monospace)}',
				'.dshllmh-tube-head b{color:var(--dsw-alias-label-primary);font-weight:700}',
				'.dshllmh-tube-head b.is-high{color:#e56b55}',
				'.dshllmh-tube-wrap{position:relative;display:flex;align-items:center;justify-content:center;width:100%}',
				'.dshllmh-tube{position:relative;width:32px;height:164px;border-radius:999px;border:1px solid rgba(255,255,255,.22);',
				'background:linear-gradient(180deg,rgba(255,255,255,.05),rgba(0,0,0,.42));',
				'box-shadow:inset 0 2px 12px rgba(0,0,0,.72),inset 1.5px 0 0 rgba(255,255,255,.16),inset -1px 0 0 rgba(255,255,255,.06),0 8px 20px rgba(0,0,0,.38);overflow:hidden}',
				'.dshllmh-tube-glare{position:absolute;top:10px;bottom:10px;left:5px;width:4px;border-radius:999px;z-index:4;pointer-events:none;',
				'background:linear-gradient(180deg,rgba(255,255,255,.36),rgba(255,255,255,.06) 55%,rgba(255,255,255,.16))}',
				'.dshllmh-tube-scale{position:absolute;right:0;top:0;bottom:0;width:28px;pointer-events:none}',
				'.dshllmh-tube-tick{position:absolute;left:0;display:flex;align-items:center;gap:2px;transform:translateY(-50%);font-size:9px;color:var(--dsw-alias-label-tertiary);font-family:var(--dsw-mono,ui-monospace,monospace)}',
				'.dshllmh-tube-tick i{display:inline-block;width:4px;height:1px;background:rgba(255,255,255,.28)}',
				'.dshllmh-tube-fill{position:absolute;left:2px;right:2px;bottom:2px;border-radius:0 0 999px 999px;z-index:1;',
				'background:linear-gradient(180deg,#f6c656 0%,#d97b38 55%,#8f3d16 100%);',
				'box-shadow:0 0 20px rgba(234,179,68,.46);transition:height .55s cubic-bezier(0.22,1,0.36,1)}',
				'.dshllmh-tube-meniscus{position:absolute;top:-2px;left:-6%;width:112%;height:5px;border-radius:999px;background:radial-gradient(ellipse at center,rgba(255,248,214,.95) 0%,rgba(246,198,86,.68) 70%,transparent 100%);box-shadow:0 0 10px rgba(255,230,140,.92);animation:dshllmhWave 2.8s ease-in-out infinite}',
				'.dshllmh-tube-bub{position:absolute;bottom:8px;border-radius:999px;background:rgba(255,245,210,.55);animation:dshllmhBubble 3.2s ease-in infinite}',
				'.dshllmh-tube-foot{font-size:10px;color:var(--dsw-alias-label-secondary);font-family:var(--dsw-mono,ui-monospace,monospace);white-space:nowrap}',
				'.dshllmh-ctx-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:9px}',
				'.dshllmh-badge{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:10px;font-weight:600;',
				'border:.5px solid rgba(234,179,68,.38);background:rgba(234,179,68,.12);color:#f3c258;white-space:nowrap}',
				'.dshllmh-badge.is-ok{border-color:rgba(95,168,178,.4);background:rgba(95,168,178,.14);color:#7ccbd5}',
				'.dshllmh-heat-sec{position:relative;display:flex;flex-direction:column;gap:5px;padding-top:6px;border-top:.5px solid var(--dsw-alias-border-l1)}',
				'.dshllmh-heat-head{display:flex;align-items:baseline;justify-content:space-between;font-size:10.5px;color:var(--dsw-alias-label-secondary)}',
				'.dshllmh-heat-head b{color:var(--dsw-alias-label-primary);font-weight:600}',
				'.dshllmh-heat-grid{display:grid;grid-template-rows:repeat(7,9px);grid-auto-flow:column;grid-auto-columns:minmax(9px,1fr);gap:2.5px}',
				'@keyframes dshllmhWaveIn{0%{opacity:0;transform:scale(.7)}70%{opacity:1;transform:scale(1.06)}100%{opacity:1;transform:scale(1)}}',
				'.dshllmh-heat-cell{position:relative;border-radius:3px;cursor:pointer;background:rgba(255,255,255,.06);box-shadow:inset 0 1px 0 rgba(255,255,255,.08);transition:transform 150ms cubic-bezier(.22,1,.36,1),filter 150ms ease,box-shadow 150ms ease;animation:dshllmhWaveIn 320ms cubic-bezier(.22,1,.36,1) backwards;animation-delay:calc(var(--col,0) * 14ms + var(--row,0) * 9ms)}',
				'.dshllmh-heat-cell[data-lv="1"]{background:rgba(234,179,68,.26)}',
				'.dshllmh-heat-cell[data-lv="2"]{background:rgba(234,179,68,.46)}',
				'.dshllmh-heat-cell[data-lv="3"]{background:rgba(234,179,68,.70)}',
				'.dshllmh-heat-cell[data-lv="4"]{background:rgba(246,198,86,.95);box-shadow:inset 0 1px 0 rgba(255,255,255,.32),0 0 8px rgba(234,179,68,.38)}',
				'.dshllmh-heat-cell.is-neighbor{transform:scale(1.08);filter:brightness(1.22);z-index:1}',
				'.dshllmh-heat-cell.is-hover{transform:scale(1.26);z-index:3;box-shadow:0 0 0 1.5px rgba(255,255,255,.78),0 4px 10px rgba(0,0,0,.42)}',
				'.dshllmh-heat-cell.is-hover::after{content:"";position:absolute;inset:-4px;border-radius:5px;border:1px dashed rgba(246,198,86,.85);pointer-events:none}',
				'.dshllmh-heat-tip{position:absolute;right:0;top:-4px;transform:translateY(-100%);pointer-events:none;padding:4px 8px;border-radius:7px;background:#f4f6f9;color:#141821;font-size:10.5px;line-height:1.35;box-shadow:0 8px 20px rgba(0,0,0,.35);white-space:nowrap;z-index:10}',
				'@media(prefers-reduced-motion:reduce){.dsh-llm-hub-route__menu,.dshllmh-pill-dot,.dshllmh-tube-bub,.dshllmh-tube-meniscus,.dshllmh-heat-cell{animation:none !important;transition:none !important}}',
				'.dsh-llm-hub-route__modes{display:flex;gap:4px}',
				'.dsh-llm-hub-route__mode{flex:0 0 auto;padding:4px 9px;border-radius:5px;border:.5px solid var(--dsw-alias-border-l1);',
				'background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font:inherit;font-size:10.5px;',
				'transition:all .15s ease;white-space:nowrap;line-height:1.5}',
				'.dsh-llm-hub-route__mode.is-on{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary);',
				'background:var(--dsw-alias-bg-layer-2)}',
				'.dsh-llm-hub-route__group{display:flex;flex-direction:column;gap:3px;padding:6px 7px;border-radius:6px;',
				'border:.5px solid var(--dsw-alias-border-l1);background:transparent;cursor:pointer;text-align:left;',
				'font:inherit;color:var(--dsw-alias-label-primary);transition:all .15s ease}',
				'.dsh-llm-hub-route__group:hover{border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2)}',
				'.dsh-llm-hub-route__group.is-active{border-color:var(--dsw-alias-state-warn-primary)}',
				'.dsh-llm-hub-route__group-top{display:flex;align-items:center;justify-content:space-between;gap:6px}',
				'.dsh-llm-hub-route__group-name{font-weight:600;font-size:11px}',
				'.dsh-llm-hub-route__state{font-size:10px;color:var(--dsw-alias-label-secondary);max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
				'.dsh-llm-hub-route__hint{font-size:10px;color:var(--dsw-alias-label-tertiary)}',
				'.dsh-llm-hub-route__order{font-size:10px;color:var(--dsw-alias-label-secondary);',
				'font-family:ui-monospace,SFMono-Regular,monospace;word-break:break-all;line-height:1.4}',
				'.dshllmh-ctx-card{min-width:316px;max-width:356px;padding:10px 12px;display:flex;flex-direction:column;gap:8px;color:var(--dsw-alias-label-primary)}',
				'.dshllmh-ctx-top{display:flex;align-items:baseline;justify-content:space-between;gap:10px}',
				'.dshllmh-ctx-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary)}',
				'.dshllmh-ctx-nums{font-family:var(--dsw-mono,ui-monospace,SFMono-Regular,monospace);font-size:11px;color:var(--dsw-alias-label-secondary)}',
				'.dshllmh-ctx-pct-row{display:flex;align-items:baseline;gap:8px}',
				'.dshllmh-ctx-pct{font-size:22px;font-weight:700;line-height:1.1;letter-spacing:-.02em;color:var(--dsw-alias-label-primary)}',
				'.dshllmh-ctx-pct.is-high{color:#e56b55}',
				'.dshllmh-ctx-sub{font-size:11px;color:var(--dsw-alias-label-secondary)}',
				'.dshllmh-ctx-model{font-size:11px;font-weight:500;color:var(--dsw-alias-label-primary);display:flex;align-items:center;gap:6px}',
				'.dshllmh-ctx-dot{width:6px;height:6px;border-radius:999px;background:#e09a3c;display:inline-block;flex:none}',
				'.dshllmh-ctx-bar{height:7px;border-radius:999px;border:.5px solid rgba(255,255,255,.16);background:rgba(255,255,255,.04);padding:1px;overflow:hidden;display:flex;gap:1px}',
				'.dshllmh-ctx-seg-sys{height:100%;background:#d97b38;transition:width .45s cubic-bezier(0.22,1,0.36,1)}',
				'.dshllmh-ctx-seg-msg{height:100%;background:#eab344;transition:width .45s cubic-bezier(0.22,1,0.36,1)}',
				'.dshllmh-ctx-seg-tool{height:100%;background:#5fa8b2;transition:width .45s cubic-bezier(0.22,1,0.36,1)}',
				'.dshllmh-ctx-legend{display:flex;align-items:center;gap:12px;font-size:10.5px;color:var(--dsw-alias-label-secondary)}',
				'.dshllmh-ctx-legend-item{display:inline-flex;align-items:center;gap:4px}',
				'.dshllmh-ctx-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}',
				'.dshllmh-ctx-cell{padding:8px 9px;border-radius:10px;border:.5px solid rgba(255,255,255,.10);background:rgba(255,255,255,.04);display:flex;flex-direction:column;gap:2px;transition:transform .16s ease,border-color .16s ease,background .16s ease}',
				'.dshllmh-ctx-cell:hover{transform:translateY(-1px);border-color:rgba(255,255,255,.18);background:rgba(255,255,255,.07)}',
				'.dshllmh-ctx-cell-k{font-size:10px;color:var(--dsw-alias-label-tertiary)}',
				'.dshllmh-ctx-cell-v{font-size:13px;font-weight:700;font-family:var(--dsw-mono,ui-monospace,SFMono-Regular,monospace);color:var(--dsw-alias-label-primary)}',
				'.dshllmh-ctx-cell-u{font-size:10px;font-weight:400;color:var(--dsw-alias-label-secondary);margin-left:2px;white-space:nowrap}',
				'.dshllmh-ctx-cell-sub{display:block;font-size:10px;font-weight:400;color:var(--dsw-alias-label-secondary);margin-top:1px;white-space:nowrap}',
				'.dshllmh-ctx-win{display:flex;flex-direction:column;gap:5px;padding-top:8px;border-top:.5px solid var(--dsw-alias-border-l1)}',
				'.dshllmh-ctx-win-row{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11px;color:var(--dsw-alias-label-secondary)}',
				'.dshllmh-ctx-win-bar{flex:1;height:5px;border-radius:999px;background:var(--dsw-alias-bg-layer-2,rgba(255,255,255,.08));overflow:hidden}',
				'.dshllmh-ctx-win-fill{height:100%;border-radius:999px;background:linear-gradient(90deg,#d97b38,#eab344)}',
				// Hero 全景统计大横条
				'.dsh-llm-hub-hero{display:grid;grid-template-columns:repeat(auto-fit,minmax(115px,1fr));gap:8px;margin:16px 0 10px 0}',
				'.dsh-llm-hub-hero__card{position:relative;display:flex;flex-direction:column;justify-content:space-between;gap:4px;padding:10px 12px;',
				'border-radius:9px;border:1px solid var(--bloom-hairline,rgba(255,255,255,.08));background:var(--dsw-alias-bg-layer-2,rgba(255,255,255,.03));',
				'backdrop-filter:blur(14px) saturate(1.2);-webkit-backdrop-filter:blur(14px) saturate(1.2);box-shadow:0 2px 10px rgba(0,0,0,.08);',
				'transition:all .2s cubic-bezier(0.16,1,0.3,1);overflow:hidden}',
				'.dsh-llm-hub-hero__card:hover{transform:translateY(-1px);border-color:var(--bloom-accent,var(--dsw-alias-brand-primary,#5fa8b2));box-shadow:0 4px 16px rgba(0,0,0,.16)}',
				'.dsh-llm-hub-hero__card::before{content:"";position:absolute;top:0;left:0;right:0;height:1.5px;',
				'background:linear-gradient(90deg,transparent,var(--bloom-accent,rgba(255,255,255,.2)),transparent);opacity:.65}',
				'.dsh-llm-hub-hero__num{font-size:16px;font-weight:750;color:var(--dsw-alias-label-primary);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:-0.3px;line-height:1.2;display:flex;align-items:center;gap:4px}',
				'.dsh-llm-hub-hero__card--providers .dsh-llm-hub-hero__num{color:var(--bloom-accent,var(--dsw-alias-brand-primary,#5fa8b2))}',
				'.dsh-llm-hub-hero__card--latency.is-fast .dsh-llm-hub-hero__num{color:var(--dsw-alias-state-success-primary,#10b981)}',
				'.dsh-llm-hub-hero__card--latency.is-normal .dsh-llm-hub-hero__num{color:var(--dsw-alias-state-warn-primary,#eab308)}',
				'.dsh-llm-hub-hero__card--latency.is-slow .dsh-llm-hub-hero__num{color:var(--dsw-alias-state-error-primary,#ef4444)}',
				'.dsh-llm-hub-hero__card--security .dsh-llm-hub-hero__num{color:var(--dsw-alias-state-success-primary,#10b981)}',
				'.dsh-llm-hub-hero__label{font-size:10.5px;font-weight:550;color:var(--dsw-alias-label-secondary);opacity:.85;letter-spacing:.2px}',
				// 添加提供方草稿卡上的匹配提示（1.6.0）
				'.dsh-llm-hub-preset-hint{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 8px;margin:0 0 8px;padding:6px 10px;border-radius:6px;',
				'border:.5px solid var(--dsw-alias-border-l1);font-size:11px;line-height:1.5}',
				'.dsh-llm-hub-preset-hint__name{font-weight:600;color:var(--dsw-alias-label-primary)}',
				'.dsh-llm-hub-preset-hint__desc{color:var(--dsw-alias-label-secondary);flex:1 1 auto;min-width:0}',
				'.dsh-llm-hub-preset-hint__link{color:var(--dsw-alias-brand-primary,#3b82f6);text-decoration:none;white-space:nowrap}',
				// 延迟高亮胶囊
				'.dsh-llm-hub-latency-badge{display:inline-flex;align-items:center;gap:3.5px;padding:1px 5px;border-radius:3px;font-size:10.5px;font-variant-numeric:tabular-nums;line-height:1}',
				'.dsh-llm-hub-latency-badge.is-fast{background:rgba(16,185,129,.08);color:var(--dsw-alias-state-success-primary,#10b981);border:.5px solid rgba(16,185,129,.2)}',
				'.dsh-llm-hub-latency-badge.is-normal{background:rgba(234,179,8,.08);color:var(--dsw-alias-state-warn-primary,#eab308);border:.5px solid rgba(234,179,8,.2)}',
				'.dsh-llm-hub-latency-badge.is-slow{background:rgba(239,68,68,.08);color:var(--dsw-alias-state-error-primary,#ef4444);border:.5px solid rgba(239,68,68,.2)}',
				// 订阅制配额可视化进度条与重置倒计时（参考 claude-usage-statusline 规范）
				'.dsh-llm-hub-quota-group{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;vertical-align:middle}',
				'.dsh-llm-hub-quota-bar{display:inline-flex;align-items:center;gap:4.5px;padding:1.5px 6px;border-radius:4px;background:var(--dsw-alias-bg-layer-2,rgba(255,255,255,.03));border:.5px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08));font-size:10.5px;line-height:1;transition:all .15s ease}',
				'.dsh-llm-hub-quota-bar:hover{border-color:var(--dsw-alias-brand-primary,rgba(59,130,246,.4));background:var(--dsw-alias-bg-layer-3,rgba(255,255,255,.06))}',
				'.dsh-llm-hub-quota-label{font-weight:600;color:var(--dsw-alias-label-primary);font-size:10px}',
				'.dsh-llm-hub-quota-track{width:46px;height:4.5px;border-radius:2.5px;background:rgba(255,255,255,.12);overflow:hidden;position:relative;display:inline-block;vertical-align:middle}',
				'.dsh-llm-hub-quota-fill{height:100%;border-radius:2.5px;display:block;transition:width .3s cubic-bezier(0.4,0,0.2,1)}',
				'.dsh-llm-hub-quota-fill.is-high{background:linear-gradient(90deg,#10b981,#34d399)}',
				'.dsh-llm-hub-quota-fill.is-mid{background:linear-gradient(90deg,#f59e0b,#fbbf24)}',
				'.dsh-llm-hub-quota-fill.is-low{background:linear-gradient(90deg,#ef4444,#f87171)}',
				'.dsh-llm-hub-quota-pct{font-variant-numeric:tabular-nums;font-weight:600;color:var(--dsw-alias-label-primary);font-size:10.5px}',
				'.dsh-llm-hub-quota-time{font-size:9.5px;color:var(--dsw-alias-label-secondary);opacity:.8;font-variant-numeric:tabular-nums;display:inline-flex;align-items:center;margin-left:1px}',
				// Webkubor 插件全家桶互导矩阵
				'.dsh-suite-dock{margin-top:14px;padding:14px 16px;background:var(--dsw-alias-bg-layer-2,rgba(255,255,255,0.03));border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,0.08));border-radius:10px;backdrop-filter:blur(10px)}',
				'.dsh-suite-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;flex-wrap:wrap;gap:8px}',
				'.dsh-suite-title{font-size:12px;font-weight:650;color:var(--dsw-alias-label-primary);margin:0;display:flex;align-items:center;gap:6px}',
				'.dsh-suite-desc{font-size:10.5px;color:var(--dsw-alias-label-tertiary);letter-spacing:.2px}',
				'.dsh-suite-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:8px}',
				'.dsh-suite-card{display:flex;flex-direction:column;justify-content:space-between;padding:10px 12px;border-radius:8px;background:var(--dsw-alias-bg-layer-3,rgba(255,255,255,0.02));border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,0.05));transition:all .2s cubic-bezier(0.16,1,0.3,1)}',
				'.dsh-suite-card:hover{transform:translateY(-1px);border-color:var(--dsw-alias-brand-primary,#3b82f6);box-shadow:0 4px 14px rgba(0,0,0,0.15)}',
				'.dsh-suite-card-top{display:flex;align-items:center;gap:6px;margin-bottom:4px}',
				'.dsh-suite-card-icon{font-size:15px;line-height:1}',
				'.dsh-suite-card-name{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary);text-decoration:none}',
				'.dsh-suite-card-desc{font-size:10.5px;color:var(--dsw-alias-label-secondary);line-height:1.4;margin-bottom:8px;flex:1}',
				'.dsh-suite-card-bottom{display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:auto;font-size:10.5px}',
				'.dsh-suite-badge-active{display:inline-flex;align-items:center;gap:4px;color:var(--dsw-alias-state-success-primary,#10b981);font-weight:600;font-size:10.5px}',
				'.dsh-suite-badge-active-dot{width:5px;height:5px;border-radius:50%;background:#10b981;box-shadow:0 0 6px rgba(16,185,129,0.6)}',
				'.dsh-suite-badge-unknown{display:inline-flex;align-items:center;gap:4px;color:var(--dsw-alias-label-tertiary);font-weight:550;font-size:10.5px}',
				'.dsh-suite-btn-action{cursor:pointer;padding:2px 8px;border-radius:4px;font-size:10px;font-weight:550;background:var(--dsw-alias-interactive-bg-subtle,rgba(255,255,255,0.06));border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary);transition:all .15s;text-decoration:none;display:inline-flex;align-items:center;gap:3px}',
				'.dsh-suite-btn-action:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,0.12));border-color:var(--dsw-alias-border-l1)}',
				'.dsh-suite-link{color:var(--dsw-alias-label-tertiary);text-decoration:none;font-size:10px;display:inline-flex;align-items:center}',
				'.dsh-suite-link:hover{color:var(--dsw-alias-label-primary)}'
			].join('')
			document.head.appendChild(style)
		}

		/** 矢量 SVG 线条图标集合（彻底杜绝系统 emoji） */
		function EyeIcon() {
			return h('svg', { width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' },
				h('path', { d: 'M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z' }),
				h('circle', { cx: 12, cy: 12, r: 3 })
			)
		}
		function EyeOffIcon() {
			return h('svg', { width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' },
				h('path', { d: 'M9.88 9.88a3 3 0 1 0 4.24 4.24' }),
				h('path', { d: 'M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68' }),
				h('path', { d: 'M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61' }),
				h('line', { x1: 2, y1: 2, x2: 22, y2: 22 })
			)
		}
		function CopyIcon() {
			return h('svg', { width: 11, height: 11, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' },
				h('rect', { width: 14, height: 14, x: 8, y: 8, rx: 2, ry: 2 }),
				h('path', { d: 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2' })
			)
		}
		function CheckIcon() {
			return h('svg', { width: 11, height: 11, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round', strokeLinejoin: 'round' },
				h('polyline', { points: '20 6 9 17 4 12' })
			)
		}
		function RefreshIcon(props) {
			return h('svg', { width: 11, height: 11, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', className: props?.spinning ? 'dsh-llm-hub-spin' : undefined },
				h('path', { d: 'M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8' }),
				h('path', { d: 'M3 3v5h5' }),
				h('path', { d: 'M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16' }),
				h('path', { d: 'M16 21h5v-5' })
			)
		}

		/**
		 * API Key 脱敏展示与一键复制徽章。
		 * - 默认展示首尾可见的脱敏串（如 mgk_li····8cV9）
		 * - 矢量 Eye 图标切换查看/收起完整明文
		 * - 点击徽章或 Copy 图标一键复制完整 Key，并有绿色无缝状态反馈
		 */
		function ApiKeyBadge(props) {
			const apiKey = typeof props.apiKey === 'string' && props.apiKey.trim() !== '' ? props.apiKey.trim() : null
			const keyMasked = typeof props.keyMasked === 'string' && props.keyMasked.trim() !== '' ? props.keyMasked.trim() : null
			const t = typeof props.t === 'function' ? props.t : fallbackT
			const [revealed, setRevealed] = React.useState(false)
			const [copied, setCopied] = React.useState(false)

			if (apiKey === null && keyMasked === null) {
				return h('span', { className: 'dsh-llm-hub-tag dsh-llm-hub-tag--muted' }, t('keyMissing'))
			}

			const rawDisplay = revealed ? (apiKey ?? keyMasked) : (keyMasked ?? '••••••••')
			const display = rawDisplay.replace(/•+/g, '····')

			const copyKey = (e) => {
				e.stopPropagation()
				const textToCopy = apiKey ?? keyMasked
				if (!textToCopy) return
				navigator.clipboard?.writeText(textToCopy)
					.then(() => {
						setCopied(true)
						setTimeout(() => setCopied(false), 1600)
					})
					.catch(() => {})
			}

			const toggleReveal = (e) => {
				e.stopPropagation()
				if (apiKey === null) return
				setRevealed((prev) => !prev)
			}

			return h('div', {
				className: 'dsh-llm-hub-key-badge' + (copied ? ' is-copied' : ''),
				title: copied ? t('copiedKey') : (apiKey === null ? t('showKeyUnavailable') : (revealed ? t('hideKeyHint') : t('showKeyHint'))),
				onClick: copyKey
			},
				copied
					? h('span', { className: 'dsh-llm-hub-key-badge__copied' },
						h(CheckIcon, null),
						h('span', null, t('copiedKey'))
					)
					: h('span', { className: 'dsh-llm-hub-key-badge__text' }, display),
				!copied && apiKey !== null ? h('button', {
					type: 'button',
					className: 'dsh-llm-hub-key-badge__btn' + (revealed ? ' is-active' : ''),
					title: revealed ? t('hideKey') : t('showKey'),
					onClick: toggleReveal
				}, revealed ? h(EyeOffIcon, null) : h(EyeIcon, null)) : null,
				!copied ? h('button', {
					type: 'button',
					className: 'dsh-llm-hub-key-badge__btn',
					title: t('copiedKey'),
					onClick: copyKey
				}, h(CopyIcon, null)) : null
			)
		}

		/**
		 * 余额卡：挂载即查，可手动刷新。
		 * @param props - owner props（provider/configured/keyConfigured）+ 注入的 `t`。
		 * @returns 一张紧凑的余额行。
		 */
		function BalanceCard(props) {
			const t = typeof props.t === 'function' ? props.t : fallbackT
			const keyConfigured = props.keyConfigured !== false
			const [state, setState] = React.useState({ status: 'idle' })
			const [warning, setWarning] = React.useState(null)
			const [isRefreshing, setIsRefreshing] = React.useState(false)
			// 官方直连也可能被判不可用（key 被拒 / 账户欠费）。同一个状态片，一致的处理。
			const availability = props.availability
			const availabilityState = availability === undefined
				? { providers: [] }
				: React.useSyncExternalStore(availability.subscribe, availability.snapshot)
			const verdict = Array.isArray(availabilityState.providers)
				? availabilityState.providers.find((entry) => entry.provider === DEEPSEEK_PROVIDER)
				: undefined
			const hiddenFromDropdown = Array.isArray(availabilityState.hidden)
				? availabilityState.hidden.includes(DEEPSEEK_PROVIDER)
				: (verdict !== undefined && verdict.state === 'unavailable')

			const load = React.useCallback(() => {
				if (!keyConfigured) {
					setState({ status: 'nokey' })
					return
				}
				setState((prev) => (prev.status === 'ok' ? prev : { status: 'loading' }))
				setIsRefreshing(true)
				fetch(BALANCE_URL, { headers: { accept: 'application/json' } })
					.then(async (response) => {
						let body
						try {
							body = await response.json()
						} catch {
							throw new Error(`HTTP ${response.status}`)
						}
						if (body == null || body.ok !== true) {
							throw new Error(typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`)
						}
						setState((prev) => ({
							status: 'ok',
							isAvailable: body.isAvailable === true,
							balances: Array.isArray(body.balances) ? body.balances : [],
							apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
							keyMasked: typeof body.keyMasked === 'string' ? body.keyMasked : undefined,
							keys: Array.isArray(body.keys) ? body.keys : undefined,
							billingMode: typeof body.billingMode === 'string' ? body.billingMode : (prev.billingMode || 'usage')
						}))
					})
					.catch((error) => {
						setState({ status: 'error', error: error instanceof Error ? error.message : String(error) })
					})
					.finally(() => {
						setIsRefreshing(false)
					})
			}, [keyConfigured])

			React.useEffect(() => {
				load()
			}, [load])

			const primary = state.status === 'ok' && Array.isArray(state.balances) ? state.balances[0] : undefined

			// 余额预警：无条件在最外层声明 Hook，遵从 Rules of Hooks！
			React.useEffect(() => {
				if (!primary || typeof primary.total !== 'string') return
				fetch(WARNING_URL, {
					method: 'POST',
					headers: { 'content-type': 'application/json', accept: 'application/json' },
					body: JSON.stringify({
						provider: DEEPSEEK_PROVIDER,
						deepseek: { total: primary.total, currency: primary.currency }
					})
				})
					.then((res) => res.json())
					.then((body) => {
						if (body?.ok === true && body.level === 'low') {
							setWarning({ level: 'low', text: typeof body.text === 'string' ? body.text : '' })
						} else {
							setWarning(null)
						}
					})
					.catch(() => setWarning(null))
			}, [primary?.total, primary?.currency])

			if (state.status === 'nokey') {
				return h('div', { className: 'dsh-llm-hub-card' },
					h('div', { className: 'dsh-llm-hub-card__meta' },
						h('span', { className: 'dsh-llm-hub-warn' }, t('noKey')),
						h('span', { className: 'dsh-llm-hub-subtext' }, t('noKeyHint'))
					)
				)
			}

			if (state.status === 'loading' || state.status === 'idle') {
				return h('div', { className: 'dsh-llm-hub-card' },
					h('div', { className: 'dsh-llm-hub-card__meta' },
						h('span', { className: 'dsh-llm-hub-subtext' }, t('loading'))
					)
				)
			}

			if (state.status === 'error') {
				return h('div', { className: 'dsh-llm-hub-card' },
					h('div', { className: 'dsh-llm-hub-card__meta' },
						h('span', { className: 'dsh-llm-hub-error' }, `${t('failed')}: ${state.error}`),
						h('button', {
							type: 'button',
							className: 'dsh-llm-hub-btn',
							onClick: load
						}, h(RefreshIcon, { spinning: isRefreshing }), t('retry'))
					)
				)
			}

			if (!primary) {
				return h('div', { className: 'dsh-llm-hub-card' },
					h('div', { className: 'dsh-llm-hub-card__meta' },
						h('span', { className: 'dsh-llm-hub-subtext' }, t('loading'))
					)
				)
			}

			const symbol = primary.currency === 'CNY' ? '¥' : primary.currency === 'USD' ? '$' : `${primary.currency} `
			const breakdown = []
			if (primary.granted !== '0' && primary.granted !== '0.00') breakdown.push(`${t('granted')} ${symbol}${primary.granted}`)
			if (primary.toppedUp !== '0' && primary.toppedUp !== '0.00') breakdown.push(`${t('toppedUp')} ${symbol}${primary.toppedUp}`)

			const mode = state.billingMode || 'usage'
			const switchMode = (newMode) => {
				setState((prev) => ({ ...prev, billingMode: newMode }))
				fetch(BILLING_MODE_URL, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ provider: 'deepseek', mode: newMode })
				}).catch(() => {})
			}

			return h('div', { className: 'dsh-llm-hub-card' },
				h('div', { className: 'dsh-llm-hub-card__meta' },
					h('div', { className: 'dsh-llm-hub-card__tags' },
						h('span', { className: 'dsh-llm-hub-billing-capsule' },
							h('span', {
								className: 'dsh-llm-hub-billing-pill ' + (mode === 'usage' ? 'is-active is-usage' : ''),
								title: mode === 'usage' ? t('billingSwitchToSub') : t('billingSwitchToUsage'),
								onClick: () => switchMode('usage')
							}, t('billingUsage')),
							h('span', {
								className: 'dsh-llm-hub-billing-pill ' + (mode === 'subscription' ? 'is-active is-sub' : ''),
								title: mode === 'subscription' ? t('billingSwitchToUsage') : t('billingSwitchToSub'),
								onClick: () => switchMode('subscription')
							}, t('billingSub'))
						),
						h('span', { className: 'dsh-llm-hub-balance-label' }, t('balance')),
						h('span', { className: 'dsh-llm-hub-amount' + (warning?.level === 'low' ? ' is-low' : '') }, `${symbol}${primary.total}`),
						h('span', { className: 'dsh-llm-hub-meta-sep' }, '·'),
						h('span', { className: 'dsh-llm-hub-meta-text' }, '官方直连'),
						h('span', { className: 'dsh-llm-hub-meta-sep' }, '·'),
						h('span', {
							className: 'dsh-llm-hub-health-badge ' + (state.isAvailable ? 'is-ok' : 'is-err'),
							title: state.isAvailable ? '官方接口连通正常' : t('unavailable')
						},
							h('span', { className: 'dsh-llm-hub-health-dot ' + (state.isAvailable ? 'is-ok' : 'is-err') }),
							state.isAvailable ? '连通正常' : t('unavailable')
						),
						breakdown.length > 0 ? h('span', { className: 'dsh-llm-hub-subtext' }, `(${breakdown.join(' · ')})`) : null,
						hiddenFromDropdown ? h('span', { className: 'dsh-llm-hub-chip dsh-llm-hub-chip--hidden' }, t('availabilityUnavailable')) : null
					),
					h('div', { className: 'dsh-llm-hub-card__btn-group' },
						h(ApiKeyBadge, {
							apiKey: state.apiKey,
							keyMasked: state.keyMasked,
							t
						}),
						h('button', {
							type: 'button',
							className: 'dsh-llm-hub-btn',
							disabled: isRefreshing,
							title: t('refresh'),
							onClick: load
						}, h(RefreshIcon, { spinning: isRefreshing }))
					)
				),
				state.keys && state.keys.length > 0
					? h('div', { className: 'dsh-llm-hub-card__actions', style: { paddingTop: '3px' } },
						h('div', { className: 'dsh-llm-hub-card__tags' },
							state.keys.length > 1
								? state.keys.map((k, idx) => h('span', {
									key: k.ref,
									className: 'dsh-llm-hub-key-chip' + (k.isAvailable ? '' : ' is-down'),
									title: `${k.ref}: ${k.isAvailable ? '正常' : (k.error || '不可用')}`
								}, `Key ${idx + 1} (${k.keyMasked}): ${k.isAvailable ? (k.currency === 'USD' ? '$' : '¥') + k.total : '⚠️ 余额不足'}`))
								: h('span', {
									className: 'dsh-llm-hub-key-chip',
									style: { opacity: '0.8', fontSize: '11px' },
									title: '已配置单 Key。如需多账号自由轮换，可在 apiKeyEnv 中配置多个环境变量名'
								}, `🔑 单 Key: ${state.keys[0].ref || 'DEEPSEEK_API_KEY'} (${state.keys[0].keyMasked}) · 支持多 Key 自由轮换`)
						)
					)
					: null
			)
		}

		function detectBillingMode(profile, status, balance) {
			if (profile?.billingMode === 'usage' || profile?.billingMode === 'subscription') {
				return profile.billingMode
			}
			if (status?.billingMode === 'usage' || status?.billingMode === 'subscription') {
				return status.billingMode
			}
			if (balance && typeof balance === 'object') {
				if (balance.kind === 'plan' || balance.kind === 'quota') return 'subscription'
				if (Array.isArray(balance.items)) {
					for (const item of balance.items) {
						if (item?.resetsAt) return 'subscription'
						if (typeof item?.weeklyPercent === 'number') return 'subscription'
						if (item?.label && /(5h|hour|hourly|week|month|day|分|时|天|周|月)/i.test(item.label)) return 'subscription'
						if (typeof item?.percent === 'number' && balance.meaning) return 'subscription'
					}
				}
			}
			const providerName = String(profile?.provider || profile?.id || status?.provider || '').toLowerCase()
			const baseURL = String(status?.baseURL || profile?.baseURL || '').toLowerCase()

			// 特殊套餐/订阅服务商智能识别（如 OpenCode Go、各类 Coding Plan 等）
			if (providerName.includes('opencode') || baseURL.includes('opencode.ai') || providerName.includes('coding-plan')) {
				if (balance?.kind !== 'cash' && balance?.kind !== 'deepseek') {
					return 'subscription'
				}
			}

			// 中转站（无定时限额的聚合/反代如 modelgo, relay, proxy, oneapi 等）基本都是按量付费
			if (providerName.includes('modelgo') || providerName.includes('relay') || providerName.includes('proxy') || providerName.includes('oneapi') || providerName.includes('newapi') || providerName.includes('gateway')) {
				return 'usage'
			}

			// 厂商原厂域名或现金余额默认按量付费
			if (baseURL.includes('deepseek.com') || baseURL.includes('bigmodel.cn') || baseURL.includes('openai.com') || baseURL.includes('anthropic.com') || baseURL.includes('volces.com') || baseURL.includes('moonshot.cn') || baseURL.includes('minimax.chat') || baseURL.includes('baichuan-ai.com')) {
				return 'usage'
			}
			if (balance?.kind === 'cash' || balance?.kind === 'deepseek') {
				return 'usage'
			}
			return 'usage'
		}

		/**
		 * 把 host 半的余额信封折成一行短文本；未加载 / 不支持时返回 null。
		 * reason 原样透传，因为 host 半保证它一定是人话（"未填写服务地址，查不了余额"、
		 * "连不上服务商"、上游自己的"当前用户不存在coding plan"）。技术细节在 detail 里，
		 * 这里**不展示** —— 设置页是给用人看的，2026-09-15 之前这里印过 fetch 的原始异常
		 * 「could not reach /api/...: Failed to parse URL from ...」，读的人既不知道发生了
		 * 什么，也不知道该做什么。
		 * @param balance - `/pi-ai/balance` 的载荷。
		 * @param t - 词典函数。
		 * @returns 短文本；不可展示时为 null。
		 */
		function renderBalance(balance, t) {
			if (balance === null || typeof balance !== 'object') return null
			if (balance.ok !== true || balance.supported === false) return null
			// 上游说「这个账号没有套餐」时，原样把它那句话印在卡片上是没有信息量的
			// （owner 2026-09-15：「当前用户不存在 coding plan 显示这个没意义」）——
			// 读到的人既不知道发生了什么，也不知道该做什么。没有配额就不显示配额，
			// 这一行上真正有用的是协议和接入地址，它们照常在。原因留给 title，排查时还能看到。
			if (balance.available === false) return null
			const items = Array.isArray(balance.items) ? balance.items : []
			if (items.length === 0) return null
			if (balance.kind === 'cash') {
				const first = items[0]
				const symbol = first.currency === 'CNY' ? '¥' : `${first.currency} `
				const voucher = typeof first.voucher === 'string' && first.voucher !== '0' && first.voucher !== '0.00' ? ` (${t('granted')} ${first.voucher})` : ''
				return `${t('balance')} ${symbol}${first.amount}${voucher}`
			}
			const meaning = balance.meaning === 'used' ? t('used') : t('remain')
			const isUsed = balance.meaning === 'used'
			const bars = []
			for (const item of items.slice(0, 2)) {
				const remainPct = isUsed ? Math.max(0, 100 - (item.percent ?? 0)) : (item.percent ?? 0)
				const fillPct = Math.min(Math.max(remainPct, 0), 100)
				const levelClass = fillPct > 50 ? 'is-high' : (fillPct > 20 ? 'is-mid' : 'is-low')
				const labelText = item.label || '5h'
				const resetTimeNote = item.resetsAt ? `(${item.resetsAt} 重置)` : ''
				// detail（智谱积分用量 "已用/总量"）只进 title，卡片上仍是百分比条
				const detailNote = typeof item.detail === 'string' && item.detail !== '' ? ` · ${t('used')} ${item.detail}` : ''
				bars.push(h('span', {
					key: labelText,
					className: 'dsh-llm-hub-quota-bar',
					title: `${labelText} ${meaning} ${item.percent}%${detailNote}${resetTimeNote ? ` · ${resetTimeNote}` : ''}`
				},
					h('span', { className: 'dsh-llm-hub-quota-label' }, labelText),
					h('span', { className: 'dsh-llm-hub-quota-track' },
						h('span', { className: `dsh-llm-hub-quota-fill ${levelClass}`, style: { width: `${fillPct}%` } })
					),
					h('span', { className: 'dsh-llm-hub-quota-pct' }, `${item.percent}%`),
					resetTimeNote ? h('span', { className: 'dsh-llm-hub-quota-time' }, resetTimeNote) : null
				))
				if (typeof item.weeklyPercent === 'number') {
					const weeklyRemain = isUsed ? Math.max(0, 100 - item.weeklyPercent) : item.weeklyPercent
					const weeklyFill = Math.min(Math.max(weeklyRemain, 0), 100)
					const weeklyClass = weeklyFill > 50 ? 'is-high' : (weeklyFill > 20 ? 'is-mid' : 'is-low')
					bars.push(h('span', {
						key: 'week',
						className: 'dsh-llm-hub-quota-bar',
						title: `${t('week')} ${meaning} ${item.weeklyPercent}%`
					},
						h('span', { className: 'dsh-llm-hub-quota-label' }, t('week')),
						h('span', { className: 'dsh-llm-hub-quota-track' },
							h('span', { className: `dsh-llm-hub-quota-fill ${weeklyClass}`, style: { width: `${weeklyFill}%` } })
						),
						h('span', { className: 'dsh-llm-hub-quota-pct' }, `${item.weeklyPercent}%`)
					))
				}
			}
			return h('span', { className: 'dsh-llm-hub-quota-group' }, bars)
		}

		/**
		 * pi-ai 旁路卡：挂在 `llm-pi-ai` 段的每个 provider 行上。
		 *
		 * 官方 pi-ai 适配器占着自己的 discovery 坑，本卡不与之竞争 —— 只通过
		 * host 半的旁路路由读网关目录与探测可达性。owner props 仍是
		 * `{ provider, configured, keyConfigured }`，`provider` 是段内键名；
		 * 「添加 provider」的草稿行没有 provider，此时渲染 null。
		 * @param props - owner props + 注入的 `t`。
		 * @returns 旁路状态行；无 provider 时为 null。
		 */

	/** 上下文长度缩写：1000000 → 1M（M 档保留一位小数），1000 以上按 k；更小或不合法返回 null。 */
	const formatContextWindow = (n) => {
		if (!Number.isFinite(n) || n < 1000) return null
		if (n >= 999999) {
			const millions = n / 1e6
			return `${millions >= 10 ? Math.round(millions) : Math.round(millions * 10) / 10}M`
		}
		return `${Math.round(n / 1000)}k`
	}

	/**
	 * 勾选列表里每个模型**保存时会写入**的能力：输入类型（图片 / 仅文本）与上下文长度。
	 * 只显示目录给出的、或有把握推断的 —— `input` 为 null 的模型由 pi-ai 回退决定，这里不冒充知道。
	 * @param model - GET catalog 的一条条目（`input` 为 null 表示保存时不写）。
	 * @param t - 文案函数。
	 * @returns 0–2 枚小标签。
	 */
	const capabilityTags = (model, t) => {
		const tags = []
		if (Array.isArray(model?.input)) {
			const image = model.input.includes('image')
			tags.push(h('span', {
				key: `cap-${image ? 'image' : 'text'}`,
				className: image ? 'dsh-llm-hub-picker__tag dsh-llm-hub-picker__tag--image' : 'dsh-llm-hub-picker__tag',
				title: t('inputTitle')
			}, image ? t('inputImage') : t('inputText')))
		}
		const context = formatContextWindow(model?.contextWindow)
		if (context !== null) tags.push(h('span', { key: 'cap-context', className: 'dsh-llm-hub-picker__tag' }, `${t('contextTag')} ${context}`))
		return tags
	}

		function PiAiCard(props) {
			const t = typeof props.t === 'function' ? props.t : fallbackT
			// 宿主传进来的 `provider` 是 **entry 对象**（`{ provider, displayName, settingsNs,
			// settingsPath, declared }`），不是 provider id 字符串 —— 见宿主
			// dsh-client-ui-settings-models/lib/client.js 的三处 renderSlot：
			//     renderSlot('settings.models.provider-card', { provider: row.entry, ... })
			// 原来这里只认字符串，拿到对象就落进 '' 分支、直接 return null，于是整张
			// pi-ai 行静默消失：API 三个端点全通、插件版本也对，页面上就是什么都没有。
			// DeepSeek 那张卡看不出问题，因为它不读这个字段。
			// 两种形态都接：宿主将来改回字符串也不会再坏。
			const provider = typeof props.provider === 'string'
				? props.provider
				: (props.provider && typeof props.provider.provider === 'string' ? props.provider.provider : '')
			const [status, setStatus] = React.useState(null)
			const [probe, setProbe] = React.useState(null)
			const [catalog, setCatalog] = React.useState(null)
			// 勾选集合与保存态。selected 为 null 表示「还没开始挑」，此时用 status.modelIds
			// 作为初始勾选 —— 已经在用的模型默认勾上，人只需要动增量。
			const [selected, setSelected] = React.useState(null)
			const [saveState, setSaveState] = React.useState(null)
			const [copied, setCopied] = React.useState(false)
			const [balance, setBalance] = React.useState(null)
			const [warning, setWarning] = React.useState(null)
			const [billingModeOverride, setBillingModeOverride] = React.useState(null)
			// 「新模型默认接受图片」开关：null = 用户没动过，跟随 status 报的 provider defaultInput。
			const [imageDefaultChoice, setImageDefaultChoice] = React.useState(null)
			const configuredIds = Array.isArray(status?.modelIds) ? status.modelIds : []
			const currentDefault = Array.isArray(status?.defaultInput) ? status.defaultInput : []
			const imageDefault = imageDefaultChoice ?? currentDefault.includes('image')
			// 被摘掉的分组，在它自己的卡片上直接标出来 —— 动作条里一枚小片，不占额外行。
			const availability = props.availability
			const availabilityState = availability === undefined
				? { hidden: [], providers: [] }
				: React.useSyncExternalStore(availability.subscribe, availability.snapshot)
			const verdict = Array.isArray(availabilityState.providers)
				? availabilityState.providers.find((entry) => entry.provider === provider)
				: undefined
			const hiddenFromDropdown = Array.isArray(availabilityState.hidden)
				? availabilityState.hidden.includes(provider)
				: (verdict !== undefined && verdict.state === 'unavailable')

			React.useEffect(() => {
				if (provider === '' || status === null || status.ok !== true || !status.balanceAdapter) return undefined
				let alive = true
				fetch(`${PIAI_BASE}/balance?provider=${encodeURIComponent(provider)}`, { headers: { accept: 'application/json' } })
					.then(async (response) => response.json())
					.then((body) => {
						if (alive) setBalance(body !== null && typeof body === 'object' ? body : { ok: false })
					})
					.catch(() => {
						if (alive) setBalance({ ok: false })
					})
				return () => {
					alive = false
				}
			}, [provider, status])

			// 余额预警：拿到 envelope 后顺手问 host 是否低于阈值。
			React.useEffect(() => {
				if (provider === '' || balance === null || balance.ok !== true) return undefined
				let alive = true
				fetch(WARNING_URL, {
					method: 'POST',
					headers: { 'content-type': 'application/json', accept: 'application/json' },
					body: JSON.stringify({ provider, envelope: balance })
				})
					.then((res) => res.json())
					.then((body) => {
						if (alive && body?.ok === true && body.level === 'low') {
							setWarning({ level: 'low', text: typeof body.text === 'string' ? body.text : '' })
						} else if (alive) {
							setWarning(null)
						}
					})
					.catch(() => { if (alive) setWarning(null) })
				return () => { alive = false }
			}, [provider, balance])

			React.useEffect(() => {
				if (provider === '') return undefined
				let alive = true
				fetch(`${PIAI_BASE}/status?provider=${encodeURIComponent(provider)}`, { headers: { accept: 'application/json' } })
					.then(async (response) => response.json())
					.then((body) => {
						if (alive) setStatus(body !== null && typeof body === 'object' && body.ok === true ? body : { ok: false, error: body?.error })
					})
					.catch(() => {
						if (alive) setStatus({ ok: false })
					})
				return () => {
					alive = false
				}
			}, [provider])

			const runProbe = React.useCallback(() => {
				if (provider === '') return
				setProbe({ phase: 'loading' })
				fetch(`${PIAI_BASE}/probe?provider=${encodeURIComponent(provider)}`, { headers: { accept: 'application/json' } })
					.then(async (response) => response.json())
					.then((body) => setProbe({ phase: 'done', body }))
					.catch((error) => setProbe({ phase: 'done', body: { ok: false, error: error instanceof Error ? error.message : String(error) } }))
			}, [provider])

			const pullCatalog = React.useCallback(() => {
				if (provider === '') return
				setCatalog({ phase: 'loading' })
				setCopied(false)
				fetch(`${PIAI_BASE}/catalog?provider=${encodeURIComponent(provider)}`, { headers: { accept: 'application/json' } })
					.then(async (response) => response.json())
					.then((body) => setCatalog({ phase: 'done', body }))
					.catch((error) => setCatalog({ phase: 'done', body: { ok: false, error: error instanceof Error ? error.message : String(error) } }))
			}, [provider])

			const copyIds = React.useCallback(() => {
				const body = catalog?.phase === 'done' ? catalog.body : undefined
				const models = body?.ok === true && Array.isArray(body.models) ? body.models : []
				if (models.length === 0) return
				navigator.clipboard?.writeText(models.map((model) => model.id).join('\n'))
					.then(() => setCopied(true))
					.catch(() => setCopied(false))
			}, [catalog])

			const saveModels = React.useCallback(() => {
				// 没动过勾选 = 保存「已配置的」那一份。这里曾把 null 当成 []：点一下保存就把该 provider
				// 的模型全清了。
				const ids = [...(selected ?? configuredIds)]
				// 把目录里已有的元数据一起带上，host 侧才有 name / contextWindow / input 可写。
				const body = catalog?.phase === 'done' ? catalog.body : undefined
				const listed = body?.ok === true && Array.isArray(body.models) ? body.models : []
				const models = ids.map((id) => listed.find((model) => model.id === id) ?? { id })
				// 开关只在用户动过时才随保存写入；没动过不碰 provider 的 defaultInput。
				const defaultInput = imageDefaultChoice === null || imageDefaultChoice === currentDefault.includes('image')
					? undefined
					: (imageDefaultChoice ? ['text', 'image'] : null)
				setSaveState('saving')
				fetch(`${PIAI_BASE}/models`, {
					method: 'POST',
					headers: { 'content-type': 'application/json', accept: 'application/json' },
					body: JSON.stringify({ provider, ids, models, ...(defaultInput === undefined ? {} : { defaultInput }) })
				})
					.then((res) => res.json())
					.then((body) => {
						if (body?.ok === true) {
							// 以服务端落盘结果回写本地视图并复位开关。不这么做的话
							// 「开 → 保存 → 关 → 保存」的第二次会拿过期的 status.defaultInput 比较，什么都不发。
							setStatus((current) => (current === null ? current : { ...current, defaultInput: body.defaultInput ?? null }))
							setImageDefaultChoice(null)
						}
						setSaveState(body?.ok === true ? 'done' : 'fail')
					})
					.catch(() => setSaveState('fail'))
			}, [provider, selected, catalog, status, imageDefaultChoice, setStatus, setImageDefaultChoice])

			if (provider === '') return null

			// 三态要分开：null 是「还没拉回来」，不是「失败」。
			// 2026-09-15 owner 报「为啥都显示状态读取失败」—— 页面一打开、或 DSH 刚重启
			// 导致这次 fetch 断掉时，三行全是这句，看着像插件坏了，其实只是还没加载完。
			if (status === null) {
				return h('div', { className: 'dsh-llm-hub-card' },
					h('div', { className: 'dsh-llm-hub-card__meta' },
						h('span', { className: 'dsh-llm-hub-subtext' }, t('statusLoading'))))
			}
			if (status.ok !== true) {
				return h('div', { className: 'dsh-llm-hub-card' },
					h('div', { className: 'dsh-llm-hub-card__meta' },
						h('span', { className: 'dsh-llm-hub-error' }, typeof status.error === 'string' ? status.error : t('statusFail'))))
			}

			const currentBillingMode = billingModeOverride || status.billingMode || detectBillingMode(props.provider, status, balance)
			const switchBillingMode = (newMode) => {
				setBillingModeOverride(newMode)
				fetch(BILLING_MODE_URL, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ provider, mode: newMode })
				}).catch(() => {})
			}

			// 元信息标签组（不重复展示外层已有的大标题，只呈现核心事实）
			const tags = []
			tags.push(h('span', { key: 'billing-capsule', className: 'dsh-llm-hub-billing-capsule' },
				h('span', {
					className: 'dsh-llm-hub-billing-pill ' + (currentBillingMode === 'usage' ? 'is-active is-usage' : ''),
					title: currentBillingMode === 'usage' ? t('billingSwitchToSub') : t('billingSwitchToUsage'),
					onClick: () => switchBillingMode('usage')
				}, t('billingUsage')),
				h('span', {
					className: 'dsh-llm-hub-billing-pill ' + (currentBillingMode === 'subscription' ? 'is-active is-sub' : ''),
					title: currentBillingMode === 'subscription' ? t('billingSwitchToUsage') : t('billingSwitchToSub'),
					onClick: () => switchBillingMode('subscription')
				}, t('billingSub'))
			))
			tags.push(h('span', { key: 'count', className: 'dsh-llm-hub-tag' }, `${t('configuredModels')} ${status.modelCount} ${t('modelsUnit')}`))
			if (typeof status.api === 'string' && status.api !== '') {
				const shortApi = status.api.replace('-messages', '').replace('-completions', '')
				tags.push(h('span', { key: 'api', className: 'dsh-llm-hub-tag', title: `${t('protocol')}: ${status.api}` }, shortApi))
			}
			if (typeof status.baseURL === 'string' && status.baseURL !== '') {
				let host = status.baseURL
				try { host = new URL(status.baseURL).host } catch {}
				tags.push(h('span', { key: 'sep2', className: 'dsh-llm-hub-meta-sep' }, '·'))
				tags.push(h('span', {
					key: 'base',
					className: 'dsh-llm-hub-meta-text',
					title: `${t('endpoint')}: ${status.baseURL}`
				}, host))
			}

			// 健康与延迟直接融入 Provider 行（消除冗余下方看板）
			const probing = probe !== null && probe.phase === 'loading'
			const probeDone = probe !== null && probe.phase === 'done'
			const latency = probeDone && typeof probe.body?.latencyMs === 'number'
				? probe.body.latencyMs
				: (typeof verdict?.latencyMs === 'number' ? verdict.latencyMs : null)
			const isReachable = probeDone
				? (probe.body?.ok === true && probe.body?.reachable === true)
				: (verdict === undefined || verdict.state !== 'unavailable')
			const errMsg = probeDone
				? (probe.body?.error ?? '')
				: (verdict?.state === 'unavailable' ? (verdict.reason ?? t('availabilityUnavailable')) : '')

			tags.push(h('span', { key: 'sep3', className: 'dsh-llm-hub-meta-sep' }, '·'))
			if (probing) {
				tags.push(h('span', { key: 'health', className: 'dsh-llm-hub-health-badge' }, h(RefreshIcon, { spinning: true }), t('probing')))
			} else if (isReachable) {
				const latencyClass = latency === null ? 'is-fast' : (latency < 300 ? 'is-fast' : (latency < 800 ? 'is-normal' : 'is-slow'))
				tags.push(h('span', {
					key: 'health',
					className: 'dsh-llm-hub-health-badge is-ok',
					title: latency !== null ? `连通正常 · 延迟 ${latency}ms` : '连通正常'
				},
					h('span', { className: 'dsh-llm-hub-health-dot is-ok' }),
					latency !== null
						? h('span', { className: `dsh-llm-hub-latency-badge ${latencyClass}` }, `${latency}ms`)
						: '正常'
				))
			} else {
				tags.push(h('span', {
					key: 'health',
					className: 'dsh-llm-hub-health-badge is-err dsh-llm-hub-chip--hidden',
					title: errMsg || t('availabilityUnavailable')
				},
					h('span', { className: 'dsh-llm-hub-health-dot is-err' }),
					t('availabilityUnavailable')
				))
			}

			const balanceText = renderBalance(balance, t)
			if (balanceText !== null) {
				tags.push(h('span', { key: 'sep4', className: 'dsh-llm-hub-meta-sep' }, '·'))
				tags.push(h('span', { key: 'bal', className: 'dsh-llm-hub-meta-text' }, balanceText))
				if (warning !== null && warning.level === 'low') {
					tags.push(h('span', { key: 'warn', className: 'dsh-llm-hub-warn-badge', title: warning.text }, '⚠️ 额度偏低'))
				}
			}

			// 收拢的操作按钮（Ghost 风格）
			const noBaseURL = status.baseURL === undefined || status.baseURL === ''
			const probeBtn = (key, label, busy, spinning, onClick) => h('button', {
				key,
				type: 'button',
				className: 'dsh-llm-hub-btn',
				disabled: busy,
				onClick
			}, spinning ? h(RefreshIcon, { spinning: true }) : null, label)

			const btnGroup = [
				h(ApiKeyBadge, {
					key: 'key',
					apiKey: status.apiKey,
					keyMasked: status.keyMasked,
					t
				})
			]

			if (!noBaseURL) {
				const pulling = catalog !== null && catalog.phase === 'loading'
				btnGroup.push(probeBtn('probe', probing ? t('probing') : t('probe'), probing, probing, runProbe))
				btnGroup.push(probeBtn('catalog', pulling ? t('pulling') : t('pullCatalog'), pulling, pulling, pullCatalog))
			}

			// 配额不可用时的上游原因不进正文，只留在 title 里
			const quotaNote = balance !== null && typeof balance === 'object' && balance.ok === true
				&& balance.available === false && typeof balance.reason === 'string' && balance.reason.length > 0
				? balance.reason
				: undefined

			let picker = null
			if (!noBaseURL && catalog !== null && catalog.phase === 'done') {
				const body = catalog.body
				if (body?.ok === true && Array.isArray(body.models)) {
					btnGroup.push(probeBtn('copy', copied ? t('copied') : t('copyIds'), false, false, copyIds))

					const configured = new Set(configuredIds)
					const picked = selected === null ? configured : selected
					const toggle = (id) => {
						const next = new Set(picked)
						if (next.has(id)) next.delete(id)
						else next.add(id)
						setSelected(next)
						setSaveState(null)
					}
					picker = h('div', { className: 'dsh-llm-hub-picker' },
						h('div', { className: 'dsh-llm-hub-picker__head' },
							h('span', { className: 'dsh-llm-hub-picker__head-left' },
								h('span', null, `${t('pick')}（${picked.size}/${body.models.length}）`),
								// 一键给整个路由设 defaultInput：目录不报模态时，这是让拉下来的对话模型能读图的官方途径。
								h('label', { className: 'dsh-llm-hub-picker__default', title: t('defaultImageHint') },
									h('input', { type: 'checkbox', checked: imageDefault, onChange: () => { setImageDefaultChoice(!imageDefault); setSaveState(null) } }),
									h('span', null, t('defaultImageToggle')))),
							probeBtn('save', saveState === 'saving' ? t('saving') : saveState === 'done' ? t('saved') : saveState === 'fail' ? t('saveFail') : t('save'), saveState === 'saving', saveState === 'saving', saveModels)),
						h('div', { className: 'dsh-llm-hub-picker__list' },
							body.models.map((model) => {
								const alias = aliasesStore.aliasFor(provider, model.id)
								return h('label', {
									key: model.id,
									className: 'dsh-llm-hub-picker__item',
									title: model.id
								},
									h('input', { type: 'checkbox', checked: picked.has(model.id), onChange: () => toggle(model.id) }),
									h('span', { className: 'dsh-llm-hub-picker__id' }, alias === null ? model.id : `${alias} (${model.id})`),
									...capabilityTags(model, t),
									configured.has(model.id) ? h('span', { className: 'dsh-llm-hub-picker__tag' }, t('configured')) : null)
							})))
				} else {
					btnGroup.push(h('span', { key: 'cat-bad', className: 'dsh-llm-hub-error' }, `${t('failed')}: ${body?.error ?? ''}`))
				}
			}

			const actionsRight = []
			if (hiddenFromDropdown) {
				actionsRight.push(h('span', {
					key: 'hidden-chip',
					className: 'dsh-llm-hub-chip dsh-llm-hub-chip--hidden',
					title: typeof verdict?.reason === 'string' ? verdict.reason : ''
				}, t('availabilityUnavailable')))
			}

			return h('div', null,
				h('div', { className: 'dsh-llm-hub-card', title: quotaNote },
					h('div', { key: 'meta', className: 'dsh-llm-hub-card__meta' },
						h('div', { className: 'dsh-llm-hub-card__tags' }, tags),
						h('div', { className: 'dsh-llm-hub-card__btn-group dsh-llm-hub-actions' },
							btnGroup,
							actionsRight.length > 0 ? actionsRight : null
						)
					)
				),
				picker)
		}

		/**
		 * 外部 harness 一览。
		 *
		 * 只读 host 半 apply 时探好的快照（`/api/dsh-llm-hub/harness`），不自己探 ——
		 * 探测要 spawn 解析可执行文件，那是 host 的活，前端重复做一遍只会两处不一致。
		 *
		 * 未安装的**也显示**（置灰）：这一行的用处一半是「现在能派给谁」，另一半是
		 * 「装上哪个就能多派一个」。全过滤掉就只剩前一半，用户永远不知道还能有什么。
		 * @param props - `t` 文案函数。
		 * @returns 一行 chips；探测未完成或接口不可用时返回 null。
		 */
		function HarnessRow(props) {
			const t = typeof props.t === 'function' ? props.t : fallbackT
			const [report, setReport] = React.useState(null)
			React.useEffect(() => {
				let alive = true
				fetch(HARNESS_URL, { headers: { accept: 'application/json' } })
					.then((res) => res.json())
					.then((body) => { if (alive) setReport(body) })
					.catch(() => { if (alive) setReport({ ok: false }) })
				return () => { alive = false }
			}, [])
			// probed 为 false 是启动竞态（host 还没探完），不是「一个都没装」——
			// 这时候渲染「未安装 ×3」会说谎，所以什么都不显示。
			if (report === null || report.ok !== true || report.probed !== true) return null
			const list = Array.isArray(report.harnesses) ? report.harnesses : []
			if (list.length === 0) return null
			ensureStyle()
			return h('div', { className: 'dsh-llm-hub-harness' },
				h('span', { className: 'dsh-llm-hub-harness__title' }, t('harnessTitle')),
				list.map((item) => {
					const state = item.registered === true
						? { text: t('harnessReady'), hint: t('harnessHintReady').replace('%s', String(item.id).replace(/-/g, '_')), ready: true }
						: (item.installed === true
							? { text: t('harnessOccupied'), hint: t('harnessHintOccupied'), ready: false }
							: { text: t('harnessMissing'), hint: t('harnessHintMissing').replace('%s', item.bin), ready: false })
					return h('span', {
						key: item.id,
						className: 'dsh-llm-hub-harness__chip' + (item.installed === true ? '' : ' dsh-llm-hub-harness__chip--missing'),
						// 路径放进 tooltip：装了却不生效时，第一件要确认的就是「它找到的是哪个副本」。
						title: state.hint + (typeof item.executable === 'string' ? '\n' + item.executable : '')
					},
						h('span', { className: 'dsh-llm-hub-harness__dot' + (state.ready ? ' dsh-llm-hub-harness__dot--ready' : '') }),
						h('span', { className: 'dsh-llm-hub-harness__name' }, item.displayName),
						h('span', { className: 'dsh-llm-hub-harness__state' }, state.text)
					)
				})
			)
		}

		/**
		 * 健康看板卡：健康度已直接融合进 Provider 列表，下方不再冗余平铺整张大表。
		 * 保持组件注册以保证向前兼容。
		 */
		function HealthCard(props) {
			return null
		}

		/**
		 * 热门大模型预设库定义
		 */
		const PRESETS = [
			{
				id: 'deepseek',
				match: ['deepseek', 'llm-deepseek'],
				name: '🇨🇳 DeepSeek 官方',
				desc: 'V4.1 Flash / V4 Pro 极速官方直连',
				docUrl: 'https://platform.deepseek.com/api_keys'
			},
			{
				id: 'minimax',
				match: ['minimax', 'minimax-cn'],
				name: '⚡ MiniMax',
				desc: 'MiniMax-M3 百万上下文超强大模型',
				docUrl: 'https://platform.minimaxi.com/user-center/basic-information/interface-key'
			},
			{
				id: 'zhipu',
				match: ['zai-coding-cn', 'zai', 'zhipu'],
				name: '🧠 智谱清言 GLM',
				desc: 'GLM-5 / GLM-4.7 国内 Coding 利器',
				docUrl: 'https://open.bigmodel.cn/usercenter/apikeys'
			},
			{
				id: 'volc',
				match: ['volcengine', 'volc', 'ark'],
				name: '🌋 火山方舟 Ark',
				desc: '字节豆包 Doubao-1.5 多模态矩阵',
				docUrl: 'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey'
			},
			{
				id: 'siliconflow',
				match: ['siliconflow'],
				name: '🚀 硅基流动',
				desc: 'SiliconFlow 聚合开源高性价比模型',
				docUrl: 'https://cloud.siliconflow.cn/account/ak'
			},
			{
				id: 'openrouter',
				match: ['openrouter'],
				name: '🌐 OpenRouter',
				desc: '聚合全球 Claude / GPT / Gemini 全模型',
				docUrl: 'https://openrouter.ai/keys'
			}
		]

		/**
		 * 顶部 Hero 统计横条：4 核心极客 KPI
		 */
		function HeroOverviewCard(props) {
			const t = typeof props.t === 'function' ? props.t : fallbackT
			const availability = props.availability
			const availabilityState = availability === undefined
				? { providers: [] }
				: React.useSyncExternalStore(availability.subscribe, availability.snapshot)

			const list = Array.isArray(availabilityState.providers) ? availabilityState.providers : []
			const totalProviders = list.length
			const readyProviders = list.filter((p) => p.state !== 'unavailable').length
			// 统计可用模型数：只统计健康可用（ready）的 provider 下的模型，并对同名模型去重
			const readyList = list.filter((p) => p.state !== 'unavailable')
			const distinctModels = new Set()
			for (const p of readyList) {
				if (Array.isArray(p.modelIds)) {
					for (const id of p.modelIds) {
						if (typeof id === 'string' && id.trim() !== '') distinctModels.add(id.trim())
					}
				}
			}
			// 若返回的数据带 modelIds 则以去重后的数量为准；若仅有 modelCount 降级累加
			const totalModels = distinctModels.size > 0
				? distinctModels.size
				: readyList.reduce((acc, p) => acc + (typeof p.modelCount === 'number' ? p.modelCount : 0), 0)

			const latencies = list.map((p) => p.latencyMs).filter((l) => typeof l === 'number' && l > 0)
			const minLatency = latencies.length > 0 ? Math.min(...latencies) : null

			ensureStyle()

			const latencyClass = minLatency === null ? '' : (minLatency < 300 ? ' is-fast' : (minLatency < 800 ? ' is-normal' : ' is-slow'))

			return h('div', { className: 'dsh-llm-hub-hero' },
				h('div', { className: 'dsh-llm-hub-hero__card dsh-llm-hub-hero__card--providers' },
					h('span', { className: 'dsh-llm-hub-hero__num' }, totalProviders > 0 ? `${readyProviders} / ${totalProviders}` : '—'),
					h('span', { className: 'dsh-llm-hub-hero__label' }, t('heroProviders'))),
				h('div', { className: 'dsh-llm-hub-hero__card dsh-llm-hub-hero__card--models' },
					h('span', { className: 'dsh-llm-hub-hero__num' }, totalModels > 0 ? `${totalModels}` : '—'),
					h('span', { className: 'dsh-llm-hub-hero__label' }, t('heroModels'))),
				h('div', { className: 'dsh-llm-hub-hero__card dsh-llm-hub-hero__card--latency' + latencyClass },
					h('span', { className: 'dsh-llm-hub-hero__num' }, minLatency !== null ? `${minLatency}ms` : '—'),
					h('span', { className: 'dsh-llm-hub-hero__label' }, t('heroFastest'))),
				h('div', { className: 'dsh-llm-hub-hero__card dsh-llm-hub-hero__card--security' },
					h('span', { className: 'dsh-llm-hub-hero__num' }, '🛡️ 100%'),
					h('span', { className: 'dsh-llm-hub-hero__label' }, t('heroSecSafe'))))
		}

		/**
		 * 添加提供方时的匹配提示（1.6.0 起取代页脚的「热门大模型一键装配」抽屉）。
		 *
		 * 为什么改：抽屉常驻在模型页底部，和用户正在配哪一家毫无关系，读起来像一块广告。
		 * 该出现的时机是「用户在添加提供方里选中了某一家」—— 宿主此时渲染草稿卡，并以
		 * `configured: false` 派发 settings.models.provider-card（见宿主 slot-contract.d.ts）。
		 * 于是只在这张卡上、只给匹配到的那一家一行：名称 · 推荐模型 · 获取 Key。
		 * 不再给 YAML：草稿卡本身就是配置表单，而模板根键（minimax）与目录 id（minimax-cn）
		 * 对不上，复制过去反而误导。没匹配到的厂商不渲染任何东西。
		 *
		 * @param {unknown} provider - 宿主传入的 entry 对象或 provider id 字符串。
		 * @returns {object | undefined} 命中的预设。
		 */
		const presetFor = (provider) => {
			const id = typeof provider === 'string' ? provider : (provider && typeof provider.provider === 'string' ? provider.provider : '')
			return id === '' ? undefined : PRESETS.find((preset) => preset.match.includes(id))
		}

		function PresetHint(props) {
			const t = typeof props.t === 'function' ? props.t : fallbackT
			const preset = presetFor(props.provider)
			if (preset === undefined) return null
			ensureStyle()
			return h('div', { className: 'dsh-llm-hub-preset-hint' },
				h('span', { className: 'dsh-llm-hub-preset-hint__name' }, preset.name),
				h('span', { className: 'dsh-llm-hub-preset-hint__desc' }, preset.desc),
				h('a', {
					href: preset.docUrl,
					target: '_blank',
					rel: 'noreferrer',
					className: 'dsh-llm-hub-preset-hint__link'
				}, t('presetsDocsBtn')))
		}

		/**
		 * 给 provider-card 组件套上草稿态行为。直接调用原组件（而不是 h(Card)），
		 * 保证原组件的 hooks 挂在同一个组件上、调用顺序不变 —— 草稿保存后 configured
		 * 翻成 true，同一个组件实例继续渲染，hook 数量不能变。
		 *
		 * 草稿态（configured === false）只给匹配提示、丢掉原卡输出：原卡此时去查一个
		 * 还没写进配置的 provider，必然渲染红字「llm-pi-ai 段里没有 "xxx" 这个 provider」，
		 * 用户只是选了一下下拉框，看到的却像报错（2026-09-28 浏览器实测）。
		 */
		const withPresetHint = (Card) => (props) => {
			const card = Card(props)
			if (props.configured !== false) return card
			return PresetHint(props)
		}

		/**
		 * composer 路由快切 chip（1.5.0 智能路由组）。
		 *
		 * 挂在 `conversation.input.left`（composer 工具行左端，追加型 list slot）：
		 *   · 未配置任何路由组时整个 chip 不渲染 —— 存在即有意义；
		 *   · 关起时一行小字：⚡智能 · 公司（smart 模式）/ 🧭 · 公司（manual）；
		 *   · 点开是浮层：模式二选一（智能路由 = 接管，实际路由按额度自动切；
		 *     手动 = 尊重你在模型下拉里选的），下面是组列表（每组显示「将路由到
		 *     哪个」与可用状态），点组即切、立即持久化。
		 *
		 * 数据流：GET /routing/state（挂载 + 每 30s 轮询 + 操作后重拉），
		 * 写操作 POST /routing/select。chip 显示「最近实际路由」—— smart 模式
		 * 下模型下拉显示什么已经不重要，这里才是事实。
		 */
		/**
		 * ProviderUsageChip —— composer 左端的信息位：当前供应商 · 当前模型 · 可用数 · 配额 · 本期用量。
		 *
		 * ## 为什么不是原来的「公司 / 个人」切换 chip（2026-10-09）
		 *
		 * owner 决定**去掉公司 / 个人分组与智能开关这一整块路由能力**，只保留主模型下拉链路。
		 * 但那个位置不能留空 —— 它原来是高频入口，空出来等于聊天页少了一块状态。
		 * 所以改成**只读的信息位**：显示当前实际在用的供应商与模型，以及它们的可用数、
		 * 配额与用量；点开看详情。
		 *
		 * ## 三条数据通路都是现成的，不新造接口
		 *
		 *   ROUTING_STATE_URL   → 当前 provider/model（保留调用：路由能力去掉了，但
		 *                         「现在实际在用哪个」这条信息它仍是唯一来源）
		 *   AVAILABILITY_URL    → 可用数（截图里的「9/9 CLI」那类）
		 *   BALANCE_URL         → 配额/余额（截图里的「54%」那类）
		 *   USAGE_URL           → 用量汇总（详情浮层里的 tok / 请求数）
		 *
		 * ## 交互
		 *
		 * 点 chip 展开详情浮层，点外部或按 Esc 收起。**不做任何切换** —— 换模型走上面的
		 * 主模型下拉，那是唯一的模型切换入口。留一个「能点但什么都不改」的入口是误导。
		 */
		/**
		 * 模型行来源标签 —— conversation.input.model.label 槽的组件。
		 *
		 * 宿主 fallback 只渲染 model.name；多 provider 同名模型（账号订阅 vs API
		 * 直连）在行上无差别。本组件在 option 行的模型名后面补一个低调的来源
		 * 徽标，鼠标悬停显示完整 provider 名；trigger 座位直接返回宿主内容。
		 *
		 * props（宿主注入，见 dsh-client-ui-model-selection slots.ts）：
		 *   provider { id, name, models }  分组（不是 llm-hub 的 preset）
		 *   model   { id, name, badge? }   当前行模型
		 *   placement 'trigger' | 'option' 渲染位置
		 *   selected boolean                是否当前选中
		 */
		function ModelOriginLabel(props) {
			const t = typeof props.t === 'function' ? props.t : fallbackT
			const provider = props.provider || {}
			const model = props.model || {}
			const placement = props.placement
			const name = model.name || model.id || ''
			// trigger 座位窄且已有 effort 后缀：不动，返回与宿主一致的最小渲染
			if (placement !== 'option') {
				return h('span', { className: 'dshllmh-model-origin__name' }, name)
			}
			const providerName = provider.name || provider.id || ''
			// 「DeepSeek」和「DeepSeek 账号」都含 DeepSeek；缩写取差异部分而非前缀，
			// 避免两组都缩写成同一个词。
			const short = providerShortName(providerName, provider.id || '')
			return h('span', { className: 'dshllmh-model-origin' },
				h('span', { className: 'dshllmh-model-origin__name' }, name),
				h('span', {
					className: 'dshllmh-model-origin__tag',
					title: providerName,
					'aria-label': t('model-origin.via', { provider: providerName }),
				}, short))
		}

		/**
		 * provider 展示名 → 行内徽标缩写。
		 *
		 * 规则（按序）：
		 *   1. 已知厂商词表命中 → 用词表（DeepSeek 账号 → 账号；DeepSeek → API）
		 *   2. 名字 ≤ 6 字符 → 原样
		 *   3. 截首个词（空格分隔）且 ≤ 8 字符
		 *   4. 兜底截前 8 字符
		 * 「API」只给直连分组 —— 账号分组带「账号」字样即可，避免两个都标 API。
		 */
		function providerShortName(providerName, providerId) {
			const n = String(providerName || '').trim()
			if (!n) return String(providerId || '').slice(0, 8) || '·'
			if (/账号|account|subscription/i.test(n)) return t('model-origin.account')
			if (n === 'DeepSeek' || /^deepseek/i.test(providerId)) return 'API'
			if (n.length <= 6) return n
			const first = n.split(/\s+/)[0] || n
			return first.length <= 8 ? first : first.slice(0, 8)
		}

		function ProviderUsageChip(props) {
			const t = typeof props.t === 'function' ? props.t : fallbackT
			const [routing, setRouting] = React.useState(null)
			const [availability, setAvailability] = React.useState(null)
			const [balance, setBalance] = React.useState(null)
			const [usage, setUsage] = React.useState(null)
			const [activity, setActivity] = React.useState(null)
			const [hoverCell, setHoverCell] = React.useState(null)
			const [open, setOpen] = React.useState(false)
			const [menuBottomOffset, setMenuBottomOffset] = React.useState(14)
			const [isStreaming, setIsStreaming] = React.useState(false)
			const [optimisticRefresh, setOptimisticRefresh] = React.useState(false)
			const rootRef = React.useRef(null)

			// 一个 getJSON 收口：四条通路的失败模式完全一样（网关没起 / 未授权），
			// 分开写四遍 try/catch 只是把同一个空状态抄四遍。
			const getJSON = React.useCallback((url) => fetch(url, { headers: { accept: 'application/json' } })
				.then((res) => (res.ok ? res.json() : null))
				.then((body) => (body !== null && typeof body === 'object' && (body.ok === true || body.ready === true) ? body : null))
				.catch(() => null), [])

			const query = React.useCallback(() => {
				getJSON(ROUTING_STATE_URL).then(setRouting)
				getJSON(AVAILABILITY_URL).then(setAvailability)
				getJSON(BALANCE_URL).then(setBalance)
				getJSON(USAGE_URL).then(setUsage)
				getJSON(ACTIVITY_URL).then(setActivity)
			}, [getJSON])

			React.useEffect(() => {
				const isHidden = () => typeof document !== 'undefined' && document.hidden === true
				const runQuery = () => { if (!isHidden()) query() }
				runQuery()
				const interval = setInterval(runQuery, 10000)
				const onFocus = () => runQuery()
				window.addEventListener('focus', onFocus)
				let wasRunning = false
				let settleTimer = 0
				const probeTurn = () => {
					if (isHidden()) return
					const running = typeof document !== 'undefined' && (
						document.body?.dataset?.bloomTyping === 'true' ||
						document.querySelector('[data-turn-process][data-bloom-live-turn]') !== null
					)
					setIsStreaming(running)
					if (wasRunning && !running) {
						window.clearTimeout(settleTimer)
						settleTimer = window.setTimeout(() => runQuery(), 380)
					}
					wasRunning = running
				}
				const turnPoll = setInterval(probeTurn, 700)
				const onVisibility = () => {
					if (!isHidden()) {
						probeTurn()
						query()
					}
				}
				if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
				return () => {
					clearInterval(interval)
					clearInterval(turnPoll)
					window.clearTimeout(settleTimer)
					window.removeEventListener('focus', onFocus)
					if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
				}
			}, [query])

			// 点浮层外面 / 按 Esc 收起 —— 与原 chip 同款手感。
			// 只在 open 时挂监听；必须写在下面的早返回之前，hooks 不能条件调用。
			React.useEffect(() => {
				if (!open) return undefined
				const onPointerDown = (event) => {
					const root = rootRef.current
					if (root !== null && root !== undefined && typeof root.contains === 'function' && root.contains(event.target)) return
					setOpen(false)
				}
				const onKeyDown = (event) => { if (event.key === 'Escape') setOpen(false) }
				document.addEventListener('mousedown', onPointerDown)
				document.addEventListener('keydown', onKeyDown)
				return () => {
					document.removeEventListener('mousedown', onPointerDown)
					document.removeEventListener('keydown', onKeyDown)
				}
			}, [open])

			// 四条通路都没回来 → 没东西可显示，别占位置。
			if (routing === null && availability === null && balance === null && usage === null) return null
			ensureStyle()

			// 当前 provider/model：routing.active 优先（它是「现在真的在用哪个」）；
			// 没有就退回 usage 里最近一条 —— 至少显示最近用过的，不至于空着。
			const active = (routing && routing.active) || (usage && usage.latest) || null
			const provider = (active && (active.provider ?? active.providerId)) || ''
			const model = (active && (active.model ?? active.modelId)) || ''
			if (provider === '' && model === '') return null

			const availText = availabilitySummary(availability)
			const quotaText = quotaSummary(balance)
			const usageText = usageSummary(usage)
			const live = usage && usage.live && typeof usage.live === 'object' ? usage.live : null
			const win5h = usage && usage.window5h && typeof usage.window5h === 'object' ? usage.window5h : null
			const ctxUsed = live && typeof live.contextUsed === 'number' ? live.contextUsed : 0
			const ctxLimit = live && typeof live.contextLimit === 'number' && live.contextLimit > 0 ? live.contextLimit : 128000
			const ctxPct = live && ctxUsed > 0 ? Math.min(100, Math.round((ctxUsed / ctxLimit) * 100)) : null
			const remPct = ctxPct !== null ? Math.max(0, 100 - ctxPct) : null
			const turnCachePct = live && typeof live.turnCacheRate === 'number' ? live.turnCacheRate : null
			const cumCachePct = usage && typeof usage.cumulativeCacheRate === 'number' ? usage.cumulativeCacheRate : null
			const tokPerSec = live && typeof live.tokPerSec === 'number' && live.tokPerSec > 0 ? live.tokPerSec : null
			const ttftSec = live && typeof live.ttftMs === 'number' && live.ttftMs > 0 ? (live.ttftMs / 1000).toFixed(2) : null

			const parts = []
			if (provider !== '') parts.push(provider)
			if (model !== '') parts.push(model)
			if (availText !== '') parts.push(availText)
			if (quotaText !== '') parts.push(quotaText)
			if (tokPerSec !== null) parts.push(`${tokPerSec} tok/s`)
			if (turnCachePct !== null) parts.push(`缓存 ${turnCachePct}%`)
			if (ctxPct !== null) parts.push(`上下文 ${ctxPct}%`)
			if (usageText !== '') parts.push(usageText)
			const label = parts.join(' · ')

			const segs = (live && live.segments) || { system: 0.14, messages: 0.72, tools: 0.14 }
			const usedRatio = ctxPct !== null ? Math.max(0.03, Math.min(1, ctxUsed / ctxLimit)) : 0
			const sysW = `${(segs.system * usedRatio * 100).toFixed(1)}%`
			const msgW = `${(segs.messages * usedRatio * 100).toFixed(1)}%`
			const toolW = `${(segs.tools * usedRatio * 100).toFixed(1)}%`
			const resetText = win5h && win5h.resetInMs > 0 ? formatDurationHm(win5h.resetInMs) : ''
			const winFillPct = win5h && win5h.calls > 0 ? Math.min(100, Math.max(8, Math.round((win5h.totalTokens / Math.max(ctxLimit * 8, 1)) * 100))) : 0

			const toggleOpen = () => {
				setOpen((prev) => {
					const next = !prev
					if (next) {
						setOptimisticRefresh(true)
						query()
						window.setTimeout(() => setOptimisticRefresh(false), 650)
						if (rootRef.current && typeof rootRef.current.closest === 'function') {
							const card = rootRef.current.closest('[class*="_card"], [class*="_composer"]')
							if (card && typeof card.getBoundingClientRect === 'function' && typeof rootRef.current.getBoundingClientRect === 'function') {
								const btnRect = rootRef.current.getBoundingClientRect()
								const cardRect = card.getBoundingClientRect()
								const lift = Math.max(14, Math.round(btnRect.top - cardRect.top) + 10)
								setMenuBottomOffset(lift)
							}
						}
					}
					return next
				})
			}

			const ringCirc = 34.56
			const ringOffset = ctxPct !== null ? (ringCirc * (1 - Math.max(0.04, ctxPct / 100))).toFixed(2) : '24'
			const icoSpeed = h('svg', { className: 'dshllmh-pill-ico', viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: '1.5' },
				h('path', { d: 'M8.5 2L4 9h4l-.5 5L12 7H8l.5-5z', strokeLinejoin: 'round' }))
			const icoCache = h('svg', { className: 'dshllmh-pill-ico', viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: '1.5' },
				h('ellipse', { cx: '8', cy: '4', rx: '5', ry: '2' }),
				h('path', { d: 'M3 4v4c0 1.1 2.24 2 5 2s5-.9 5-2V4M3 8v4c0 1.1 2.24 2 5 2s5-.9 5-2V8' }))
			const icoCtx = h('svg', { className: 'dshllmh-pill-ico', viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: '1.8', style: { transform: 'rotate(-90deg)' } },
				h('circle', { cx: '8', cy: '8', r: '5.5', opacity: '.24' }),
				h('circle', { cx: '8', cy: '8', r: '5.5', stroke: ctxPct !== null && ctxPct >= 80 ? '#e06c53' : '#eab344', strokeDasharray: String(ringCirc), strokeDashoffset: ringOffset, strokeLinecap: 'round' }))

			const compactItems = []
			if (isStreaming || optimisticRefresh) compactItems.push(h('span', { key: 'dot', className: 'dshllmh-pill-dot', title: isStreaming ? '流式生成中' : '正在同步' }))
			if (tokPerSec !== null) compactItems.push(h('span', { key: 'spd', className: 'dshllmh-pill-item' }, icoSpeed, String(tokPerSec)))
			if (turnCachePct !== null) compactItems.push(h('span', { key: 'cac', className: 'dshllmh-pill-item' }, icoCache, `${Math.round(turnCachePct)}%`))
			if (ctxPct !== null) compactItems.push(h('span', { key: 'ctx', className: 'dshllmh-pill-item' }, icoCtx, `${ctxPct}%`))
			if (compactItems.length === 0) {
				compactItems.push(h('span', { key: 'fb', className: 'dshllmh-pill-item' }, availText || quotaText || model || provider))
			}

			const tubeFillPct = ctxPct !== null ? Math.max(8, Math.min(98, ctxPct)) : 8
			const isHighCtx = ctxPct !== null && ctxPct >= 80
			const quotaBadgeText = win5h && win5h.calls > 240 ? '偏高' : '充裕'
			const tick75 = compactTokens(Math.round(ctxLimit * 0.75)).toLowerCase()
			const tick50 = compactTokens(Math.round(ctxLimit * 0.5)).toLowerCase()
			const tick25 = compactTokens(Math.round(ctxLimit * 0.25)).toLowerCase()

			return h('div', { ref: rootRef, style: { position: 'relative', zIndex: open ? 200 : 'auto' } },
				h('button', {
					type: 'button',
					className: open ? 'dsh-llm-hub-route__btn is-open' : 'dsh-llm-hub-route__btn',
					onClick: toggleOpen,
					title: `${label} —— 点击查看上下文与缓存详情`,
					style: { cursor: 'pointer' },
				},
				h('span', { className: 'dshllmh-pill-row' }, compactItems)),
				open && h('div', {
					className: 'dsh-llm-hub-route__menu',
					style: {
						bottom: `calc(100% + ${menuBottomOffset}px)`,
						backgroundColor: 'var(--dsw-alias-bg-base, #14161d)',
						backgroundImage: 'none',
						backdropFilter: 'none',
						WebkitBackdropFilter: 'none',
					},
				},
					h('div', { className: 'dshllmh-ctx-shell' },
						h('div', { className: 'dshllmh-tube-col' },
							h('div', { className: 'dshllmh-tube-head' },
								h('span', null, 'CTX'),
								h('b', { className: isHighCtx ? 'is-high' : '' }, ctxPct !== null ? `${ctxPct}%` : '--')),
							h('div', { className: 'dshllmh-tube-wrap' },
								h('div', { className: 'dshllmh-tube', title: `上下文液位 ${ctxPct ?? 0}%` },
									h('div', { className: 'dshllmh-tube-glare' }),
									h('div', { className: 'dshllmh-tube-fill', style: { height: `${tubeFillPct}%` } },
										h('div', { className: 'dshllmh-tube-meniscus' }),
										h('div', { className: 'dshllmh-tube-bub', style: { left: '6px', width: '2.5px', height: '2.5px', animationDelay: '0s' } }),
										h('div', { className: 'dshllmh-tube-bub', style: { left: '14px', width: '3.5px', height: '3.5px', animationDelay: '0.9s' } }),
										h('div', { className: 'dshllmh-tube-bub', style: { left: '21px', width: '2px', height: '2px', animationDelay: '1.7s' } }),
										h('div', { className: 'dshllmh-tube-bub', style: { left: '10px', width: '2px', height: '2px', animationDelay: '2.3s' } }))),
								h('div', { className: 'dshllmh-tube-scale' },
									h('div', { className: 'dshllmh-tube-tick', style: { top: '25%' } }, h('i'), tick75),
									h('div', { className: 'dshllmh-tube-tick', style: { top: '50%' } }, h('i'), tick50),
									h('div', { className: 'dshllmh-tube-tick', style: { top: '75%' } }, h('i'), tick25))),
							h('span', { className: 'dshllmh-tube-foot' }, tokPerSec !== null ? `${tokPerSec} tok/s` : '-- tok/s')),
						h('div', { className: 'dshllmh-ctx-main' },
							h('div', { className: 'dshllmh-ctx-top' },
								h('div', { style: { display: 'flex', alignItems: 'center', gap: '7px' } },
									h('span', { className: 'dshllmh-ctx-title' }, '上下文窗口'),
									h('span', { className: 'dshllmh-badge' },
										isStreaming ? '● 生成中' : optimisticRefresh ? '● 同步中' : '● 实体试管')),
								h('span', { className: 'dshllmh-ctx-nums' },
									ctxUsed > 0 ? `${compactTokens(ctxUsed).toLowerCase()} / ${compactTokens(ctxLimit).toLowerCase()}` : `上限 ${compactTokens(ctxLimit).toLowerCase()}`)),
							ctxPct !== null && h('div', { className: 'dshllmh-ctx-pct-row' },
								h('span', { className: isHighCtx ? 'dshllmh-ctx-pct is-high' : 'dshllmh-ctx-pct' }, `${ctxPct}%`),
								h('span', { className: 'dshllmh-ctx-sub' }, `已用 · ${remPct}% 剩余`)),
							h('div', { className: 'dshllmh-ctx-model' },
								h('span', { className: 'dshllmh-ctx-dot' }),
								h('span', null, `${provider ? provider + ' · ' : ''}${model}`)),
							h('div', { className: 'dshllmh-ctx-bar', title: '系统 / 消息 / 工具 上下文占比' },
								h('div', { className: 'dshllmh-ctx-seg-sys', style: { width: sysW } }),
								h('div', { className: 'dshllmh-ctx-seg-msg', style: { width: msgW } }),
								h('div', { className: 'dshllmh-ctx-seg-tool', style: { width: toolW } })),
							h('div', { className: 'dshllmh-ctx-legend' },
								h('span', { className: 'dshllmh-ctx-legend-item' }, h('span', { className: 'dshllmh-ctx-dot', style: { background: '#d97b38' } }), '系统'),
								h('span', { className: 'dshllmh-ctx-legend-item' }, h('span', { className: 'dshllmh-ctx-dot', style: { background: '#eab344' } }), '消息'),
								h('span', { className: 'dshllmh-ctx-legend-item' }, h('span', { className: 'dshllmh-ctx-dot', style: { background: '#5fa8b2' } }), '工具')),
							h('div', { className: 'dshllmh-ctx-grid' },
								h('div', { className: 'dshllmh-ctx-cell' },
									h('span', { className: 'dshllmh-ctx-cell-k' }, '速率'),
									h('span', { className: 'dshllmh-ctx-cell-v' },
										tokPerSec !== null ? String(tokPerSec) : '--',
										h('span', { className: 'dshllmh-ctx-cell-u' }, 'tok/s'))),
								h('div', { className: 'dshllmh-ctx-cell' },
									h('span', { className: 'dshllmh-ctx-cell-k' }, '首字'),
									h('span', { className: 'dshllmh-ctx-cell-v' },
										ttftSec !== null ? String(ttftSec) : '--',
										h('span', { className: 'dshllmh-ctx-cell-u' }, 's'))),
								h('div', { className: 'dshllmh-ctx-cell' },
									h('span', { className: 'dshllmh-ctx-cell-k' }, '缓存'),
									h('span', { className: 'dshllmh-ctx-cell-v' },
										turnCachePct !== null ? `${turnCachePct}%` : '--',
										cumCachePct !== null && h('span', { className: 'dshllmh-ctx-cell-sub' }, `累计 ${cumCachePct}%`)))),
							win5h && h('div', { className: 'dshllmh-ctx-win' },
								h('div', { className: 'dshllmh-ctx-win-row' },
									h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
										'5h 窗口',
										h('span', { className: 'dshllmh-badge is-ok' }, quotaBadgeText)),
									h('div', { className: 'dshllmh-ctx-win-bar' },
										h('div', { className: 'dshllmh-ctx-win-fill', style: { width: `${winFillPct}%` } })),
									h('span', null, `${win5h.calls}次 · ${compactTokens(win5h.totalTokens)}${resetText ? ' · ' + resetText : ''}`))),
							detailRows([
								availText !== '' ? ['可用', availText] : null,
								quotaText !== '' ? ['配额', quotaText] : null,
								usageText !== '' ? ['本月', usageText] : null,
							]),
							activity && Array.isArray(activity.days) && h('div', {
								className: 'dshllmh-heat-sec',
								onMouseLeave: () => setHoverCell(null),
							},
								h('div', { className: 'dshllmh-heat-head' },
									h('span', null, '近 140 天活跃度'),
									h('b', null, activity.activeDays > 0 ? `${activity.activeDays} 天 · ${compactTokens(activity.totalTokens)} tok` : '暂无本地会话记录')),
								hoverCell !== null && activity.days[hoverCell] && h('div', { className: 'dshllmh-heat-tip', role: 'tooltip' },
									`${activity.days[hoverCell].key} · ${activity.days[hoverCell].sessions} 次 · ${compactTokens(activity.days[hoverCell].tokens)} tok`),
								h('div', { className: 'dshllmh-heat-grid' },
									activity.days.map((d, idx) => {
										const isHover = hoverCell === idx
										const hc = hoverCell !== null ? activity.days[hoverCell] : null
										const isNeighbor = !isHover && hc !== null && Math.abs(d.col - hc.col) + Math.abs(d.row - hc.row) === 1
										const cls = `dshllmh-heat-cell${isHover ? ' is-hover' : isNeighbor ? ' is-neighbor' : ''}`
										return h('div', {
											key: d.key,
											className: cls,
											'data-lv': String(d.lv),
											style: { '--col': d.col, '--row': d.row },
											onMouseEnter: () => setHoverCell(idx),
										})
									}))),
							h('div', {
								style: { paddingTop: '6px', borderTop: '.5px solid var(--dsw-alias-border-l1)', fontSize: '10.5px', opacity: '.68' },
							}, t('routeChipNoSwitch') || '模型切换请用上方主模型下拉')))))
		}

		function formatDurationHm(ms) {
			const totalMin = Math.max(1, Math.round(ms / 60000))
			const hNum = Math.floor(totalMin / 60)
			const mNum = totalMin % 60
			return hNum > 0 ? `${hNum}h${mNum}m` : `${mNum}m`
		}

		/** 详情浮层的行：过滤掉 null，键值两列。 */
		function detailRows(pairs) {
			const rows = pairs.filter((p) => p !== null && p !== undefined && p[1])
			if (rows.length === 0) return null
			return h('div', { style: { display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '4px 14px', fontSize: '12px' } },
				rows.map((p, idx) => h(React.Fragment, { key: idx },
					h('span', { style: { opacity: '.65' } }, p[0]),
					h('span', { style: { fontFamily: 'var(--dsw-mono, monospace)' } }, String(p[1])))))
		}

		/** 可用数 → 「9/9」这类。拿不到就返回空串（不编数字）。 */
		function availabilitySummary(body) {
			if (!body) return ''
			const list = Array.isArray(body.providers) ? body.providers : Array.isArray(body) ? body : null
			if (list === null) {
				const ok = body.available
				const total = body.total
				if (typeof ok === 'number' && typeof total === 'number') return `${ok}/${total}`
				return ''
			}
			const ok = list.filter((p) => p && (p.state === 'available' || p.available === true)).length
			return `${ok}/${list.length}`
		}

		/** 配额/余额 → 「54%」这类百分比。算不出就不显示。 */
		function quotaSummary(body) {
			if (!body) return ''
			const used = Number(body.used)
			const limit = Number(body.limit ?? body.quota ?? body.total)
			if (Number.isFinite(used) && Number.isFinite(limit) && limit > 0) {
				return `${Math.round((used / limit) * 100)}%`
			}
			if (typeof body.balance === 'number') return String(body.balance)
			if (typeof body.remaining === 'string') return body.remaining
			return ''
		}

		/** 用量 → 「948M tok」这类紧凑写法。没有就空串。 */
		function usageSummary(body) {
			if (!body) return ''
			const total = Number(body.totalTokens ?? body.total_tokens)
			if (Number.isFinite(total)) return `${compactTokens(total)} tok`
			const reqs = Number(body.requests ?? body.requestCount)
			if (Number.isFinite(reqs)) return `${reqs} 次`
			return ''
		}

		/** token 计数压缩：948M / 12.3K / 456。 */
		function compactTokens(n) {
			if (!Number.isFinite(n)) return '0'
			if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`
			if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`
			if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}K`
			return String(n)
		}
		/**
		 * 当前路由卡 —— 显示用户当前激活的 (provider, model) + 状态 + 推荐的 fallback。
		 *
		 * 不替用户切换：DSH 的 `conversation.input.model` 是 single + user-controlled
		 * slot，没有供插件改值的 setter（README 已经钉死这条）。这条卡只**告诉**
		 * 用户「当前这个不可用了，下一个可用的 fallback 是 X，你自己点一下」。
		 *
		 * 数据来源 `/api/dsh-llm-hub/routing/resolve`：POST 进来 active = (provider, model)，
		 * host 半按 settings.dsh-llm-hub.routing 的 primary + fallbacks[] 返回
		 * recommendation。
		 *
		 * 渲染形式：
		 *   - 当前 active + 状态 chip（与 health 卡共享样式）
		 *   - primary / fallback 候选列表（各自带状态 chip）
		 *   - recommendation ≠ active 时显式提示「建议切换到 X」
		 *   - 未配置 routing：显示「未配置主力模型」+ 引导文本
		 *   - 全不可用：显示「全部不可用」+ reason
		 *
		 * @param props - 注入的 `t`。
		 * @returns 当前路由卡；未配置时不渲染（让用户先配置再说）。
		 */
		/**
		 * 格式化 token 数字 —— 大数带千分位，>9999 折成 1.2万。
		 * @param value - token 数。
		 * @returns 人话短文本。
		 */
		function formatTokens(value) {
			if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '0'
			if (value < 10000) return String(Math.floor(value))
			return `${(value / 10000).toFixed(value < 100000 ? 2 : 1)}万`
		}

		/**
		 * 用量卡 —— 本月调用与 token 统计。
		 */
		function UsageCard(props) {
			const t = typeof props.t === 'function' ? props.t : fallbackT
			const [report, setReport] = React.useState(null)
			const [busy, setBusy] = React.useState(false)
			const [feedback, setFeedback] = React.useState(null)
			React.useEffect(() => {
				let alive = true
				fetch(USAGE_URL, { headers: { accept: 'application/json' } })
					.then((res) => res.json())
					.then((body) => { if (alive) setReport(body !== null && typeof body === 'object' ? body : { ready: false }) })
					.catch(() => { if (alive) setReport({ ready: false }) })
				return () => { alive = false }
			}, [])
			if (report === null) return null
			if (report.ready !== true) {
				// 不再整卡消失：一行说明为什么没有用量（宿主缺 storageDomain / open 失败），用户才知道该修什么。
				ensureStyle()
				const reason = typeof report.reason === 'string' && report.reason !== '' ? report.reason : ''
				return h('div', { className: 'dsh-llm-hub-usage dsh-llm-hub-usage--unavailable', title: reason || undefined },
					h('span', { className: 'dsh-llm-hub-usage__title' }, t('usageDisabled')),
					reason === '' ? null : h('span', { className: 'dsh-llm-hub-usage__tag' }, reason))
			}
			ensureStyle()
			const current = report.current
			const hasCalls = (current?.calls ?? 0) > 0
			const topModels = Array.isArray(current?.topModels) ? current.topModels : []
			const exportCsv = () => {
				setBusy(true)
				setFeedback(null)
				fetch(USAGE_EXPORT_URL, { headers: { accept: 'text/csv' } })
					.then((res) => res.text())
					.then((text) => {
						navigator.clipboard?.writeText(text).then(
							() => setFeedback('ok'),
							() => setFeedback('fail'),
						)
					})
					.catch(() => setFeedback('fail'))
					.finally(() => setBusy(false))
			}
			const clearRecords = () => {
				if (!window.confirm(t('usageClearConfirm'))) return
				setBusy(true)
				fetch('/api/dsh-llm-hub/usage/clear', {
					method: 'POST',
					headers: { accept: 'application/json' }
				})
					.then(() => setReport((prev) => ({ ...prev, current: { ...(prev?.current ?? {}), calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, topModels: [] } })))
					.catch(() => {})
					.finally(() => setBusy(false))
			}
			const facts = []
			if (hasCalls) {
				facts.push(h('span', { key: 'calls', className: 'dsh-llm-hub-usage__tag' }, `${current.calls} ${t('usageCalls')}`))
				facts.push(h('span', { key: 'in', className: 'dsh-llm-hub-usage__tag' }, `${t('usageInput')} ${formatTokens(current.inputTokens)}`))
				facts.push(h('span', { key: 'out', className: 'dsh-llm-hub-usage__tag' }, `${t('usageOutput')} ${formatTokens(current.outputTokens)}`))
				if ((current.cacheReadTokens ?? 0) > 0 || (current.cacheWriteTokens ?? 0) > 0) {
					facts.push(h('span', { key: 'cache', className: 'dsh-llm-hub-usage__tag' }, `${t('usageCache')} ${formatTokens((current.cacheReadTokens ?? 0) + (current.cacheWriteTokens ?? 0))}`))
				}
				facts.push(h('span', { key: 'total', className: 'dsh-llm-hub-usage__tag' }, `${t('usageTotal')} ${formatTokens(current.totalTokens)}`))
			}
			return h('div', { className: 'dsh-llm-hub-usage' },
				h('div', { className: 'dsh-llm-hub-usage__head' },
					h('span', { className: 'dsh-llm-hub-usage__title' }, t('usageTitle')),
					hasCalls
						? h('div', { className: 'dsh-llm-hub-usage__facts' }, facts)
						: h('span', { className: 'dsh-llm-hub-subtext' }, t('usageNoData'))),
				hasCalls && topModels.length > 0
					? h('div', { className: 'dsh-llm-hub-usage__top' },
						h('div', { className: 'dsh-llm-hub-usage__title' }, t('usageTopModels')),
						topModels.map((row, index) => h('div', { key: `${row.provider}/${row.model}/${index}`, className: 'dsh-llm-hub-usage__top-row' },
							h('span', null, `${row.provider}/${row.model}`),
							h('small', null, `${row.calls} ${t('usageCalls')}`))))
					: null,
				hasCalls
					? h('div', { className: 'dsh-llm-hub-usage__actions' },
						h('button', {
							type: 'button',
							className: 'dsh-llm-hub-foot__link',
							disabled: busy,
							onClick: exportCsv
						}, feedback === 'ok' ? t('usageExported') : feedback === 'fail' ? t('usageExportFail') : t('usageExport')),
						h('button', {
							type: 'button',
							className: 'dsh-llm-hub-foot__link',
							disabled: busy,
							onClick: clearRecords
						}, t('usageClear')))
					: null)
		}

		function HubFooter(props) {
			const t = typeof props.t === 'function' ? props.t : fallbackT
			const availability = props.availability
			const availabilityState = availability === undefined
				? { hidden: [], probing: false }
				: React.useSyncExternalStore(availability.subscribe, availability.snapshot)
			const [meta, setMeta] = React.useState(null)
			const [shared, setShared] = React.useState(false)
			const [busy, setBusy] = React.useState(false)
			React.useEffect(() => {
				let alive = true
				fetch(META_URL, { headers: { accept: 'application/json' } })
					.then((res) => res.json())
					.then((body) => { if (alive) setMeta(body) })
					.catch(() => { if (alive) setMeta({ ok: false }) })
				return () => { alive = false }
			}, [])
			if (meta === null || meta.ok !== true) return null
			const links = []
			// 一键分享：复制的是**能直接跑的安装命令**，不是一个仓库链接 ——
			// 拿到链接的人还要自己翻 README 找怎么装，等于把最后一步又推给了对方。
			links.push(h('button', {
				key: 'share',
				type: 'button',
				className: 'dsh-llm-hub-foot__link',
				onClick: () => {
					// 别写死我自己的 profile 名，也别只给一条 npm i —— 装进 node_modules
					// 不等于接进 boot graph，少了 bundles 那行插件根本不会加载。
					// 第 2 步对 `dsh plugin add` 是自动的（装完会 reconcile bundles），
					// 只有手写 package.json 或从别处搬时才需要手动补，所以标成「如果没自动加」。
					const text = [
						`${meta.name} —— DSH 模型页增强：网关可达性探测、余额/配额、模型目录勾选写回配置。`,
						'装到你的 DSH：',
						'  · 桌面端 app：在应用内的「插件管理」里搜 ' + meta.name + ' 直接装',
						'    （app 独占托管 desktop profile，CLI 的 dsh plugin --profile desktop 会被拒）',
						`  · 自建 CLI profile：dsh plugin --profile <你的profile名> add ${meta.name}`,
						`    然后确认 "${meta.name}" 在该 profile 的 package.json 的 dsh.profile.bundles 里（plugin add 会自动加），重启 DSH`,
						typeof meta.homepage === 'string' ? `仓库：${meta.homepage}` : ''
					].filter((line) => line !== '').join('\n')
					navigator.clipboard?.writeText(text).then(() => setShared(true)).catch(() => setShared(false))
				}
			}, shared ? t('shareCopied') : t('share')))
			if (typeof meta.homepage === 'string') {
				links.push(h('a', { key: 'repo', href: meta.homepage, target: '_blank', rel: 'noreferrer', className: 'dsh-llm-hub-foot__link' }, t('viewProject')))
			}
			if (typeof meta.issues === 'string') {
				links.push(h('a', { key: 'issues', href: meta.issues, target: '_blank', rel: 'noreferrer', className: 'dsh-llm-hub-foot__link' }, t('feedback')))
			}
			const hiddenCount = Array.isArray(availabilityState.hidden) ? availabilityState.hidden.length : 0
			return h('div', { className: 'dsh-llm-hub-foot' },
				h('span', { className: 'dsh-llm-hub-foot__name' }, `${meta.name} v${meta.version}`),
				// 可用性只在页脚留这一处全局信息：被摘掉几个 + 一键重探。
				// 逐 provider 的判定不在这里重复 —— 上面每张卡片自己会说（2026-09-16 owner：
				// 「这不是很多余吗，上面不都是显示了吗」）。
				hiddenCount > 0
					? h('span', { key: 'hidden', className: 'dsh-llm-hub-foot__hidden' }, `${t('availabilityHiddenCount')} ${hiddenCount}`)
					: null,
				availability === undefined ? null : h('button', {
					key: 'recheck',
					type: 'button',
					className: 'dsh-llm-hub-foot__link',
					disabled: busy,
					onClick: () => {
						setBusy(true)
						availability.recheck().finally(() => setBusy(false))
					}
				}, busy ? t('availabilityRechecking') : t('availabilityRecheck')),
				links)
		}

		/**
		 * 已激活的客户端插件 id 集合 —— 读宿主注入的 `window.__DSH_BOOT__.entries`。
		 *
		 * 为什么是这个源：`__DSH_BOOT__` 由 `dsh-client-modules` 在渲染 index 时注入，
		 * 就是浏览器真正要拉取并执行的那份组合图。它在，插件就一定活着；它不在，
		 * 无论 npm 装没装都不会加载。比「读 profile 的 package.json」更硬：后者只说明
		 * 装过，**接没接进 boot graph 是另一回事**（少了 `dsh.profile.bundles` 那行，
		 * 依赖装了也不加载），而那正是这套 Dock 想告诉人的事。
		 *
		 * 读不到就返回 null（不是空集合）：分不清「一个都没装」和「读不到」时，
		 * 宁可不做判定 —— 全部显示成未安装，是把探测失败谎报成事实。
		 * @returns 已激活的 id 集合，或 null。
		 */
		function readActivatedPluginIds() {
			try {
				const boot = typeof window === 'undefined' ? undefined : window.__DSH_BOOT__
				if (boot === null || typeof boot !== 'object' || !Array.isArray(boot.entries)) return null
				return new Set(boot.entries.filter((entry) => entry && typeof entry.id === 'string').map((entry) => entry.id))
			} catch {
				return null
			}
		}

		/** 一个家族条目是否已激活：按 id 与 aliases 逐个比对（scope 迁移过的包名都在 aliases 里）。 */
		function isSuiteItemActive(item, activated) {
			if (activated === null) return null
			for (const candidate of [item.id, ...(item.aliases ?? [])]) {
				if (activated.has(candidate)) return true
			}
			return false
		}

		/**
		 * Webkubor DSH 扩展家族互导 Dock
		 */
		function WebkuborSuiteDock(props) {
			const t = typeof props.t === 'function' ? props.t : fallbackT
			const [copiedPkg, setCopiedPkg] = React.useState(null)

			ensureStyle()

			const suite = [
				{
					id: '@dsh-plugins/dsh-bloom-theme',
					aliases: ['dsh-bloom-theme', '@dsh-plugins/dsh-bloom-theme'],
					name: 'Bloom Theme',
					icon: '🌸',
					desc: '落霞 Bloom 极客质感毛玻璃主题与代码高亮',
					repo: 'https://github.com/webkubor/dsh-bloom-theme',
					pkg: '@dsh-plugins/dsh-bloom-theme'
				},
				{
					id: '@dsh-plugins/dsh-llm-hub',
					aliases: ['dsh-llm-hub', '@dsh-plugins/dsh-llm-hub'],
					name: 'LLM Hub',
					icon: '🎛️',
					desc: '多模型网关、余额配额、多Key轮换与极客大屏',
					repo: 'https://github.com/webkubor/dsh-llm-hub',
					pkg: '@dsh-plugins/dsh-llm-hub'
				}
			]

			// 判定在 render 里现读：`__DSH_BOOT__` 是宿主渲染 index 时注入的全局，之后
			// 不会再变（组合图变了要整页重载），所以不需要状态也不需要订阅。
			const activated = readActivatedPluginIds()

			const handleCopy = (pkg) => {
				// 命令必须带 `--profile`：`dsh plugin` 是 pnpm 的透传层，profile 是
				// **必填**选项，漏了直接报错退出 —— 复制出去的命令得是能跑的。
				//
				// ⚠️ 2026-10-12 改：原来写死 `--profile web`。web profile 已于 2026-10-02
				// 退役，当前宿主是桌面端 app（profile `desktop`，app 独占托管，CLI 会被
				// 拒）。写死任何具体 profile 名都等于给一条必然过期的指令，所以两条路
				// 都给：app 里走插件管理，CLI profile 名留占位符由对方自己填。
				const cmd = [
					`# 桌面端 app：在应用内的「插件管理」里搜 ${pkg} 直接装`,
					`#   （app 独占托管 desktop profile，CLI 的 dsh plugin --profile desktop 会被拒）`,
					`# 自建 CLI profile：`,
					`dsh plugin --profile <你的profile名> add ${pkg}`
				].join('\n')
				if (navigator.clipboard) {
					navigator.clipboard.writeText(cmd)
				}
				setCopiedPkg(pkg)
				setTimeout(() => setCopiedPkg(null), 2000)
			}

			return h('div', { className: 'dsh-suite-dock' },
				h('div', { className: 'dsh-suite-head' },
					h('h3', { className: 'dsh-suite-title' },
						h('span', null, '🌟'),
						t('suiteTitle')
					),
					h('span', { className: 'dsh-suite-desc' }, t('suiteDesc'))
				),
				h('div', { className: 'dsh-suite-cards' },
					...suite.map((item) => {
						const active = isSuiteItemActive(item, activated)
						const isCopied = copiedPkg === item.pkg

						return h('div', { key: item.id, className: 'dsh-suite-card' },
							h('div', { className: 'dsh-suite-card-top' },
								h('span', { className: 'dsh-suite-card-icon' }, item.icon),
								h('a', {
									href: item.repo,
									target: '_blank',
									rel: 'noopener noreferrer',
									className: 'dsh-suite-card-name'
								}, item.name)
							),
							h('div', { className: 'dsh-suite-card-desc' }, item.desc),
							h('div', { className: 'dsh-suite-card-bottom' },
								active === true ? (
									h('span', { className: 'dsh-suite-badge-active' },
										h('span', { className: 'dsh-suite-badge-active-dot' }),
										t('suiteActive')
									)
								) : active === null ? (
									// 读不到 boot graph（老宿主 / 非 web 载体）：说「判定不了」，
									// 不说「没装」—— 后者是把探测失败当结论。
									h('span', { className: 'dsh-suite-badge-unknown' }, t('suiteUnknown'))
								) : (
									h('button', {
										type: 'button',
										className: 'dsh-suite-btn-action',
										onClick: () => handleCopy(item.pkg),
										title: `安装：app 插件管理搜 ${item.pkg}，或 dsh plugin --profile <你的profile名> add ${item.pkg}`
									}, isCopied ? `✓ ${t('suiteCopied')}` : `⚡ ${t('suiteCopyInstall')}`)
								),
								h('a', {
									href: item.repo,
									target: '_blank',
									rel: 'noopener noreferrer',
									className: 'dsh-suite-link'
								}, 'GitHub ↗')
							)
						)
					})
				)
			)
		}

		/**
		 * 可用性判定缓存 —— 所有会话共用一份（同一个 host、同一份设置）。
		 *
		 * 存在的意义：composer 的模型下拉里，不可用的分组是**静默消失**的（过滤发生在
		 * host 半的 llm.listProviders），所以「谁被摘掉了、为什么」必须另有一个地方
		 * 能看 —— 就是 设置 → 模型 的 footer 面板。
		 * @returns 带订阅的可用性存储。
		 */
		function createAvailabilityStore() {
			let state = { status: 'idle', checkedAt: 0, probing: false, providers: [], hidden: [], error: null }
			let retry = null
			const listeners = new Set()

			const publish = (next) => {
				state = next
				for (const listener of [...listeners]) {
					try {
						listener()
					} catch {
						// 某个订阅者自己炸了不该拖垮其他订阅者
					}
				}
			}

			let retryAttempt = 0
			const accept = (body) => {
				const providers = Array.isArray(body.providers) ? body.providers : []
				const probing = body.probing === true
				publish({
					status: 'ready',
					checkedAt: typeof body.checkedAt === 'number' ? body.checkedAt : 0,
					probing,
					providers,
					hidden: Array.isArray(body.hidden) ? body.hidden : [],
					error: null
				})
				// host 还在探（启动首轮，或某家网关卡住）：跟一次，别让人停在半份名单上。
				// 退避且封顶 —— 探针最长允许在途 STUCK_PROBE_MS，不能 1.5s 一次打满。
				if (!probing) {
					retryAttempt = 0
					return
				}
				if (retry !== null || retryAttempt >= 5) return
				retryAttempt += 1
				retry = setTimeout(() => {
					retry = null
					load()
				}, 1500 * retryAttempt)
			}

			// 读缓存与强制重探各有一条在途链：共用一条的话，点「重新探测全部」时若正好有
			// 一次读取在途，重探会被静默降级成读缓存 —— 按钮点了没反应，最难查的那种 bug。
			const inflight = { load: null, recheck: null }
			const request = (kind, url, init) => {
				if (inflight[kind] !== null) return inflight[kind]
				inflight[kind] = fetch(url, init)
					.then(async (response) => ({ response, body: await response.json().catch(() => null) }))
					.then(({ response, body }) => {
						if (body === null || typeof body !== 'object' || body.ok !== true) {
							throw new Error(typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`)
						}
						accept(body)
					})
					.catch((error) => {
						publish({ ...state, status: 'error', error: error instanceof Error ? error.message : String(error) })
					})
					.finally(() => {
						inflight[kind] = null
					})
				return inflight[kind]
			}

			const load = () => request('load', AVAILABILITY_URL, { headers: { accept: 'application/json' } })
			const recheck = () => request('recheck', AVAILABILITY_RECHECK_URL, { method: 'POST', headers: { accept: 'application/json' } })

			return {
				load,
				recheck,
				subscribe(listener) {
					listeners.add(listener)
					return () => listeners.delete(listener)
				},
				/** 快照身份只在 publish 时变化 —— useSyncExternalStore 要求这一点。 */
				snapshot: () => state,
				dispose() {
					if (retry !== null) clearTimeout(retry)
					retry = null
					listeners.clear()
				}
			}
		}

		const inject = ['slots', 'locale']

		/**
		 * 注册 provider 卡片扩展与词典。
		 * @param ctx - 插件上下文。
		 */
		function apply(ctx) {
			// 样式标签由 ensureStyle 懒插入；挂在 effect 上，插件停用/卸载时一并移除，不留残留。
			ctx.effect(() => {
				ensureStyle()
				return () => { document.getElementById('dsh-llm-hub-style')?.remove() }
			}, 'dsh-llm-hub: styles')
			ctx.effect(() => ctx.locale.register(NS, LOCALES), 'dsh-llm-hub: dictionaries')
			const t = ctx.locale.bind(NS)

			// 可用性判定：启动即拉一次（host 侧读缓存，很快），不能让用户先看到
			// 一堆本该隐藏的分组。
			const availability = createAvailabilityStore()
			availability.load()
			ctx.effect(() => () => availability.dispose(), 'dsh-llm-hub: availability cache')

			// 设置/凭据一变就重读判定：host 那边已把探针缓存作废，这一次读取会带回重探结果。
			// 少了这一步，在设置页改完 key 之后，面板会停在旧结论 —— 它只在挂载时读一次。
			ctx.inject(['remote'], (scope) => {
				const events = ['settings/document-updated', 'credentials/reference-updated', 'llm/adapters-updated']
				// 用插件自身的 ctx.effect 收尾，不依赖注入 scope 上也提供 effect
				ctx.effect(() => {
					const disposers = []
					for (const event of events) {
						try {
							const off = scope.remote.$on(event, () => {
								availability.load()
							})
							if (typeof off === 'function') disposers.push(off)
						} catch {
							// 该事件在这套组合里不可订阅：跳过，不影响其余刷新路径
						}
					}
					return () => {
						for (const off of disposers) {
							try {
								off()
							} catch {
								// 取消订阅失败无需处理
							}
						}
					}
				}, 'dsh-llm-hub: availability reload on settings/credential change')
			})

			ctx.slots.inject('settings.models.provider-card', () => ctx.slots.register({
				name: 'settings.models.provider-card',
				key: CARD_KEY,
				locale: NS,
				inject: () => ({ t, availability })
			}, withPresetHint(BalanceCard)))
			ctx.slots.inject('settings.models.provider-card', () => ctx.slots.register({
				name: 'settings.models.provider-card',
				key: PIAI_CARD_KEY,
				locale: NS,
				inject: () => ({ t, availability })
			}, withPresetHint(PiAiCard)))
			// settings.models.footer 的契约是 kind:'list'（见宿主 dsh-client-ui-settings-models
			// 的 children 声明），list 类 slot 注册**必须带 id** —— 参照宿主自己的
			// settings.onboarding 注册（id:'welcome-notice', order:-100）。
			// 第一版漏了 id，注册被静默丢弃：接口通、组件在、页面上什么都没有。
			// harness 一览排在 footer 那行之上（order 更小）：它讲的是「能派给谁」，
			// 属于能力信息；footer 那行是插件自身的版本与链接，属于元信息。
			ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
				name: 'settings.models.footer',
				id: 'dsh-llm-hub-hero',
				order: 60,
				locale: NS,
				inject: () => ({ t, availability })
			}, HeroOverviewCard))
			ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
				name: 'settings.models.footer',
				id: 'dsh-llm-hub-health',
				order: 70,
				locale: NS,
				inject: () => ({ t, availability })
			}, HealthCard))
			ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
				name: 'settings.models.footer',
				id: 'dsh-llm-hub-usage',
				order: 80,
				locale: NS,
				inject: () => ({ t })
			}, UsageCard))
			ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
				name: 'settings.models.footer',
				id: 'dsh-llm-hub-harness',
				order: 90,
				locale: NS,
				inject: () => ({ t })
			}, HarnessRow))
			ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
				name: 'settings.models.footer',
				id: 'dsh-llm-hub-footer',
				order: 100,
				locale: NS,
				inject: () => ({ t, availability })
			}, HubFooter))
			ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
				name: 'settings.models.footer',
				id: 'dsh-llm-hub-suite',
				order: 110,
				locale: NS,
				inject: () => ({ t })
			}, WebkuborSuiteDock))
			// composer 工具行左端的信息位 —— 当前供应商 / 模型 / 可用数 / 配额。
			// 2026-10-09 起这个位置不再是「切公司 / 个人 + 智能开关」的路由入口：
			// owner 决定去掉那整块路由能力，位置改放只读状态（点开看详情）。
			// list slot 必须带 id（同 footer 的教训）。
			// ── 模型选择弹窗增强：conversation.input.model.label ─────────────────
			// 宿主 ModelSelect 在每个模型行（与触发器）上调 renderModelLabel，
			// fallback 只显示 model.name（+可选 badge）。多个 provider 上架同名模型
			// 时（如「DeepSeek 账号」与 API 直连都有 V4-Pro），行上没有任何来源
			// 线索，用户只能逐个试。
			// 这里注册 label 槽：在 option 行上把 provider 名称缩写进标签，
			// placement === 'trigger' 时保持宿主原样（座位已经很挤，不加东西）。
			// 2026-11-23 止血：该槽在真宿主里渲染为空，把宿主的模型名整块顶掉，
			// 下拉里只剩分组标题、模型名全空（owner 截图）。组件只有正则结构测试、
			// 没有真宿主跑通，先摘掉注册让宿主按 fallback 渲染 model.name；
			// 修好组件并补真实渲染验证后再挂回。
			if (false) ctx.slots.inject('conversation.input.model.label', () => ctx.slots.register({
				name: 'conversation.input.model.label',
				id: 'dsh-llm-hub.model-origin',
				order: 10,
				locale: NS,
				inject: () => ({ t })
			}, ModelOriginLabel))

			ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
				name: 'conversation.input.left',
				id: 'dsh-llm-hub-provider-usage',
				order: 20,
				locale: NS,
				inject: () => ({ t })
			}, ProviderUsageChip))
		}

		exports.apply = apply
		exports.inject = inject
		return module.exports
	}
})
