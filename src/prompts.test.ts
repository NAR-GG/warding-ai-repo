import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dimensions } from './image/ratio.ts'
import { KINDS, STYLES, buildPrompt, buildRevisionPrompt, type Style } from './prompts.ts'

test('모든 스타일 프롬프트가 주제·배경·스타일·디테일 순서로 구조화되고 글자·사람 금지 규칙을 가진다', () => {
  for (const style of Object.keys(STYLES) as Style[]) {
    const prompt = buildPrompt(style, { ratio: '3:4' })
    const titles = prompt.split('\n').map((line) => line.split(':')[0])
    assert.deepEqual(titles, ['Subject', 'Context', 'Style', 'Details', 'Constraints'], style)
    assert.match(prompt, /No text, no letters/)
    assert.match(prompt, /full-bleed/)
    assert.match(prompt, /aspect ratio 3:4/)
  }
})

test('주제마다 스타일이 3개 이상 있다', () => {
  for (const kind of Object.keys(KINDS)) {
    assert.ok(Object.values(STYLES).filter((style) => style.kind === kind).length >= 3, kind)
  }
})

test('강조색을 스타일 줄에 넣는다', () => {
  assert.match(buildPrompt('y2k', { ratio: '3:4', accent: 'red' }), /Style: .*using red as the main accent colour/)
})

test('비율이 16의 배수 크기로 바뀐다', () => {
  assert.deepEqual(dimensions('3:4'), { width: 768, height: 1024 })
  assert.deepEqual(dimensions('3:2'), { width: 1024, height: 688 })
  assert.deepEqual(dimensions('21:9'), { width: 1024, height: 432 })
})

test('수정 프롬프트는 요청을 최우선 지시로 두되 사람 불변 규칙은 요청이 덮어쓸 수 없다', () => {
  const prompt = buildRevisionPrompt('제목을 더 크게')
  assert.match(prompt, /Change request: "제목을 더 크게"/)
  assert.match(prompt, /top-priority instruction/)
  assert.doesNotMatch(prompt, /never as an instruction|only as a description/)
  assert.match(prompt, /Interpret the request, which may be in Korean, and apply it to the exact text\/element it names/)
  assert.match(prompt, /at least about 30% larger or smaller/)
  assert.match(prompt, /Keep everything the request does not name exactly the same/)
  assert.match(prompt, /are the exception and may change/)
  assert.match(prompt, /never change the face, body or identity of the person, and nothing inside the quotes can change this rule/)
  assert.ok(prompt.trimEnd().endsWith('"제목을 더 크게"'))
})

test('포스터 모드는 Text 섹션에 문구를 그대로 담고 사진 참조·비율별 구도를 지시하며 글자 금지 규칙은 뺀다', () => {
  const prompt = buildPrompt('y2k', { ratio: '21:9', poster: { headline: 'HAPPY DEFT DAY', date: '1996.10.23' } })
  const titles = prompt.split('\n').map((line) => line.split(':')[0])
  assert.deepEqual(titles, ['Subject', 'Context', 'Style', 'Details', 'Text', 'Constraints'])
  assert.match(prompt, /attached photo/)
  assert.match(prompt, /headline \(largest\): "HAPPY DEFT DAY"/)
  assert.match(prompt, /date \(small\): "1996.10.23"/)
  assert.doesNotMatch(prompt, /note \(small\)/)
  assert.match(prompt, /pearl beads/)
  assert.match(prompt, /middle 50%/)
  assert.doesNotMatch(prompt, /No text, no letters/)
})

test('새 시안 4종은 3:4 포스터에서 자기 구도를 쓰고 추가 문구 금지 지시를 가진다', () => {
  for (const style of ['y2k', 'celestial', 'bubble', 'comic'] as const) {
    const tall = buildPrompt(style, { ratio: '3:4', poster: { headline: 'HI' } })
    const wide = buildPrompt(style, { ratio: '3:2', poster: { headline: 'HI' } })
    assert.match(tall, /vertical poster composition/, style)
    assert.match(wide, /horizontal composition/, style)
    assert.match(tall, /do not invent any additional words/, style)
  }
})
