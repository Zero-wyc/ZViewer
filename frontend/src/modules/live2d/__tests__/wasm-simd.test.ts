import assert from 'node:assert/strict'
import { test } from 'node:test'
import { supportsWasmSimd } from '../core/wasm-simd.ts'

// 价值在于探测模块本身合法：字节序列写错会让所有浏览器都判成不支持摄像头动捕

test('SIMD 探测模块本身必须合法', () => {
  // Node 18+ 的 V8 支持 wasm SIMD，这里为 false 说明探测字节序列写错了
  assert.equal(supportsWasmSimd(), true)
})

test('不支持 wasm 的环境下安全返回 false', () => {
  const original = globalThis.WebAssembly
  // 模拟老浏览器：没有 WebAssembly
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  delete (globalThis as any).WebAssembly
  try {
    assert.equal(supportsWasmSimd(), false)
  } finally {
    globalThis.WebAssembly = original
  }
})
