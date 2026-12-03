import { expect, it } from 'vitest'
import { retrievalQuery } from '../followUp'
it('明确的指代和省略追问延续上一问，独立问题保留原文', () => {
  const prev = '前一问的主题为合成设备验收。'
  for (const text of ['价格呢？', '那这个方案怎么样？', '还有哪些条件需要做明确的对照判断？', '它们在全部验收项目之间的联系怎么解释？'])
    expect(retrievalQuery(text, prev)).toBe(text + '\n' + prev)
  expect(retrievalQuery('请从课程材料中解释实验设计与统计假设之间的关系。', prev)).toBe('请从课程材料中解释实验设计与统计假设之间的关系。')
  expect(retrievalQuery('价格呢？', null)).toBe('价格呢？')
  expect(retrievalQuery('采样频谱呢？', prev)).toBe('采样频谱呢？\n' + prev)
})
it('保留上一问尾部约束，空白主题不产生无意义的附加查询', () => {
  const previous = '甲'.repeat(250) + '；排除《旧方案》'
  expect(retrievalQuery('价格呢？', previous)).toBe('价格呢？\n' + previous)
  expect(retrievalQuery('价格呢？', '')).toBe('价格呢？')
})
it('不因字数短就继承无关主题，也不把显式换话题当追问', () => {
  const previous = '比较《设备协议》的验收要求；排除《旧方案》。'
  for (const text of ['北京天气？', '量子力学是什么？', '换个话题，它是什么？', '另外一个问题：税率呢？'])
    expect(retrievalQuery(text, previous)).toBe(text)
})
