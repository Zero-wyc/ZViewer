import test from 'node:test'
import assert from 'node:assert/strict'
import { extractTwitchLogin, isTwitchLiveUrl, twitchLiveUrl } from '../live.ts'

/** 与后端 internal/twitch/live.go#ExtractLogin 同规则：前后端对同一输入得出同一频道名 */
test('extractTwitchLogin 支持常见直播间链接形态', () => {
  const cases: Array<[string, string]> = [
    ['https://www.twitch.tv/shroud', 'shroud'],
    ['https://twitch.tv/shroud', 'shroud'],
    ['https://m.twitch.tv/shroud', 'shroud'],
    ['https://www.twitch.tv/shroud?referrer=raid', 'shroud'],
    ['https://www.twitch.tv/shroud/', 'shroud'],
    ['shroud', 'shroud'],
  ]
  for (const [input, want] of cases) {
    assert.equal(extractTwitchLogin(input), want, input)
  }
})

test('extractTwitchLogin 不把目录/录播/其他站点误判为频道', () => {
  const inputs = [
    'https://www.twitch.tv/directory/gaming',
    'https://www.twitch.tv/videos/123456',
    'https://www.twitch.tv/settings/profile',
    'https://clips.twitch.tv/SomeSlug',
    'https://www.bilibili.com/123',
    'https://example.com/shroud',
    '',
  ]
  for (const input of inputs) {
    assert.equal(extractTwitchLogin(input), '', input)
  }
})

test('isTwitchLiveUrl 只认完整链接，不接受裸频道名', () => {
  assert.equal(isTwitchLiveUrl('https://www.twitch.tv/shroud'), true)
  assert.equal(isTwitchLiveUrl('shroud'), false)
  assert.equal(isTwitchLiveUrl('https://www.twitch.tv/directory'), false)
})

test('twitchLiveUrl 与提取逻辑往返一致', () => {
  const login = 'shroud'
  const url = twitchLiveUrl(login)
  assert.equal(url, 'https://www.twitch.tv/shroud')
  assert.equal(extractTwitchLogin(url), login)
})
