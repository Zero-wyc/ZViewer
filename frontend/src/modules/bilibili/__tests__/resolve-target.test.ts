/**
 * 多 P 目标推导单测：切 P / 缓存 / 重新加载必须都落在同一个分 P，
 * 不能偷偷回落到第 1 P（首 P 只有两分钟时会表现为「解析出来只有 2 分钟」）。
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  positivePage,
  resolveMovieTargetCid,
  resolveMovieTargetPage,
} from '../resolve-target.ts'

const multiPart = {
  cid: 200,
  currentPage: 2,
  pages: [
    { page: 1, cid: 100 },
    { page: 2, cid: 200 },
    { page: 3, cid: 300 },
  ],
}

describe('resolveMovieTarget', () => {
  it('切 P 后按 cid 定位当前分 P', () => {
    assert.equal(resolveMovieTargetPage(multiPart), 2)
    assert.equal(resolveMovieTargetCid(multiPart), 200)
  })

  it('显式 page 优先于影片记录', () => {
    assert.equal(resolveMovieTargetPage(multiPart, 3), 3)
    // 显式换到 P3 时不能再沿用 P2 的 cid
    assert.equal(resolveMovieTargetCid(multiPart, 3), undefined)
    assert.equal(resolveMovieTargetCid(multiPart, 2), 200)
  })

  it('pages 缺失时回落到 currentPage，cid 仍可用于当前页', () => {
    const movie = { cid: 200, currentPage: 2 }
    assert.equal(resolveMovieTargetPage(movie), 2)
    assert.equal(resolveMovieTargetCid(movie, 2), 200)
  })

  it('cid 不在 pages 中时按 currentPage 定位并丢弃失效 cid', () => {
    const movie = { cid: 999, currentPage: 2, pages: multiPart.pages }
    assert.equal(resolveMovieTargetPage(movie), 2)
    assert.equal(resolveMovieTargetCid(movie), undefined)
  })

  it('无有效 page 时返回 undefined 且不传非法 0/负数', () => {
    assert.equal(positivePage(0), undefined)
    assert.equal(positivePage(-1), undefined)
    assert.equal(positivePage(Number.NaN), undefined)
    assert.equal(resolveMovieTargetPage({}), undefined)
    assert.equal(resolveMovieTargetCid({ cid: 100 }), 100)
  })
})
