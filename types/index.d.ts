/**
 * @dsh-plugins/dsh-llm-hub TypeScript Definitions
 */

export const name: 'dsh-llm-hub'
export const inject: string[]

export const MAX_RESPONSE_BYTES: number
export const AVAILABILITY_TTL_MS: number
export const STUCK_PROBE_MS: number
export const REQUEST_TIMEOUT_MS: number

export interface UsageRecord {
	id: string
	provider: string
	model: string
	month: string
	tokensIn: number
	tokensOut: number
	tokensTotal: number
	costUsd: number
	calls: number
	updatedAt: number
}

/** 一条用量记录（与宿主 storage-domain 读回时的 valueSchema 一致）。 */
export interface UsageRecord {
	id: string
	provider: string
	model: string
	at: number
	inputTokens: number
	outputTokens: number
	cacheReadTokens: number
	cacheWriteTokens: number
	totalTokens: number
	finished: boolean
}

/** 记录 schema：zod 对象（宿主 open() 读回记录时调它的 parse）。 */
export const UsageRecordSchema: import('zod').ZodType<UsageRecord>

/** 用量统计 domain 的 spec —— 官方 DomainSpec 形状的纯对象，不 import 宿主包。 */
export const USAGE_DOMAIN: {
	readonly name: 'dsh_llm_hub_usage'
	readonly version: 1
	readonly tables: {
		readonly records: { readonly valueSchema: import('zod').ZodType<UsageRecord> }
	}
}

export function normalizeUsageForTest(usage: any): {
	tokensIn: number
	tokensOut: number
	tokensTotal: number
}

/** 写入一条用量记录，返回记录 id；记录不合法时同步抛 ZodError。 */
export function recordUsageInto(table: any, entry: any): string
/** 读完一张表的全部记录（宿主 KvTable 用 entries()，没有 list()）。 */
export function recordsOf(table: any): UsageRecord[]
export function readBounded(response: any, url: string): Promise<string>
export function maskKey(key: string | null | undefined): string

export interface RotatedEnvResult {
	ref: string
	index: number
	total: number
}

export function pickRotatedEnv(
	refs: string | string[] | undefined,
	provider: string,
	stateMap?: Map<string, number>
): RotatedEnvResult | undefined

export function apply(ctx: any): void

