import test from 'node:test'
import assert from 'node:assert/strict'
import { maskKey } from '../lib/index.js'

// 测试用 key 一律在运行时拼出来，源码里不放任何「长得像真 key」的字面量：
// 2026-12-03 发现这里曾放着真实的 ModelGo 生产 key（已吊销），提交前的凭据扫描也会拦这类字面量。
const FAKE_MODELGO_KEY = 'mgk_live_' + '0'.repeat(28) + 'FAKE'
const FAKE_SK_KEY = 'sk-' + '8de' + '0'.repeat(25) + '8710'

test('maskKey: 基本脱敏形态', () => {
	assert.equal(maskKey(FAKE_MODELGO_KEY), 'mgk_li••••FAKE')
	assert.equal(maskKey(FAKE_SK_KEY), 'sk-8de••••8710')
})

test('maskKey: 较短但合规 key 脱敏', () => {
	assert.equal(maskKey('sk-1234567890'), 'sk-1••••7890')
})

test('maskKey: 超短 key 全部脱敏', () => {
	assert.equal(maskKey('12345678'), '••••••••')
	assert.equal(maskKey('short'), '••••••••')
})

test('maskKey: 空值与非法入参安全防护', () => {
	assert.equal(maskKey(''), null)
	assert.equal(maskKey('   '), null)
	assert.equal(maskKey(null), null)
	assert.equal(maskKey(undefined), null)
	assert.equal(maskKey(12345), null)
})
