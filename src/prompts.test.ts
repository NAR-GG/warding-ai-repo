import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dimensions } from './image/ratio.ts'
import { KINDS, STYLES, buildPrompt, type Style } from './prompts.ts'
import { PRODUCTS, type Product } from './products.ts'
import { buildTemplate } from './template.ts'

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
  assert.match(buildPrompt('champion', { ratio: '3:4', accent: 'red' }), /Style: .*using red as the main accent colour/)
})

test('비율이 16의 배수 크기로 바뀐다', () => {
  assert.deepEqual(dimensions('3:4'), { width: 768, height: 1024 })
  assert.deepEqual(dimensions('3:2'), { width: 1024, height: 688 })
  assert.deepEqual(dimensions('21:9'), { width: 1024, height: 432 })
})

test('모든 광고 규격 템플릿에 배경·인물·제목·부제 레이어가 있고 캔버스 안에 들어간다', () => {
  for (const product of Object.keys(PRODUCTS) as Product[]) {
    const template = buildTemplate({ kind: 'debut', product, fill: '#FFFFFF', name: '테스트', years: 3, background: 'bg.png' })
    assert.deepEqual(
      template.layers.map((layer) => layer.role),
      ['background', 'cutout', 'headline', 'subcopy'],
    )
    assert.equal(template.width, PRODUCTS[product].width)
    assert.equal(template.height, PRODUCTS[product].height)
    for (const layer of template.layers) {
      assert.ok(layer.x >= 0 && layer.x + layer.width <= template.width, `${product} ${layer.role} 가로`)
      assert.ok(layer.y >= 0 && layer.y <= template.height, `${product} ${layer.role} 세로`)
    }
    const headline = template.layers.find((layer) => layer.role === 'headline')
    assert.equal(headline?.type === 'text' && headline.text, '테스트님, 데뷔 3주년!')
    assert.equal(headline?.type === 'text' && headline.fill, '#FFFFFF')
  }
})

test('포스터 모드는 Text 섹션에 문구를 그대로 담고 사진 참조·비율별 구도를 지시하며 글자 금지 규칙은 뺀다', () => {
  const prompt = buildPrompt('midnight', { ratio: '21:9', poster: { headline: 'HAPPY DEFT DAY', date: '1996.10.23' } })
  const titles = prompt.split('\n').map((line) => line.split(':')[0])
  assert.deepEqual(titles, ['Subject', 'Context', 'Style', 'Details', 'Text', 'Constraints'])
  assert.match(prompt, /attached photo/)
  assert.match(prompt, /headline \(largest\): "HAPPY DEFT DAY"/)
  assert.match(prompt, /date \(small\): "1996.10.23"/)
  assert.doesNotMatch(prompt, /note \(small\)/)
  assert.match(prompt, /silver chrome/)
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
