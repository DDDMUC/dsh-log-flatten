/**
 * `flattenHistory` 的行为契约。
 *
 * 这一层是纯函数：给一堆事件，回一堆事件 + 统计。它是折叠的全部语义所在 ——
 * 上层只负责读文件、验校验器、改名备份。所以这里测的是「折完长什么样」。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { flattenHistory } from '../lib/flatten.js'

/** 造一条最小事件。 */
function ev(seq, type, data = {}) {
  return { seq, type, time: seq, data }
}

/**
 * 一条在表面上的事件 —— 真实日志里每条消息都带 `surfaceOp: 'append'`。
 * 少了它 `foldSurface` 根本不认这条事件，重建会把整份日志清空，测试就测了个寂寞。
 */
function onSurface(seq, type, data) {
  return { seq, type, time: seq, data, surfaceOp: 'append' }
}

/** 一条用户消息（`data.content` 形状）。 */
function userMessage(seq, text, extra = {}) {
  return onSurface(seq, 'user/message', { role: 'user', ...extra, content: [{ type: 'text', text }] })
}

/** 一条带替换载体的用户消息（edit 的载体：`source.editedBy` + sourceEventSeqs）。 */
function editCarrier(seq, text, shadowedSeqs) {
  const first = shadowedSeqs[0]
  const last = shadowedSeqs[shadowedSeqs.length - 1]
  return {
    seq,
    type: 'user/message',
    time: seq,
    data: {
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user', editedBy: 'dsh-edit-turn' },
    },
    surfaceOp: { op: 'replace', startSeq: first, endSeq: last },
    sourceEventSeqs: shadowedSeqs,
  }
}

/** 一条静默载体（rerun / delete 的形状）。 */
function silentCarrier(seq, pluginKind, sourceEventSeqs) {
  return {
    seq,
    type: 'user/message',
    time: seq,
    data: { role: 'user', content: [{ type: 'text', text: '\u200b' }], source: { kind: pluginKind } },
    surfaceOp: { op: 'replace', startSeq: sourceEventSeqs[0], endSeq: sourceEventSeqs[sourceEventSeqs.length - 1] },
    sourceEventSeqs,
  }
}

/** 一条回复块补丁记录。 */
function replyPatch(seq, targets) {
  return ev(seq, 'plugin:dsh-edit-turn/patch', { targets })
}

test('没有载体时原样返回，一条都不动', () => {
  const events = [userMessage(1, '你好'), userMessage(2, '再来')]
  const result = flattenHistory(events)
  assert.equal(result.events, events, 'must return the same array, untouched')
  assert.equal(result.folded.edits, 0)
  assert.equal(result.folded.reruns, 0)
  assert.equal(result.folded.deletes, 0)
  assert.equal(result.folded.patches, 0)
})

test('edit 载体的正文被抄回它替换的那一行', () => {
  // 1 是原话，2 是改过之后的样子（载体），它 replace 掉 1。
  const events = [
    userMessage(1, '原话'),
    editCarrier(2, '改后', [1]),
    ev(3, 'turn/start', { turn: 1 }),
    userMessage(4, '下一句'),
  ]
  const result = flattenHistory(events)
  const kept = result.events.filter((event) => event.type === 'user/message')
  assert.equal(result.folded.edits, 1, 'one edit folded')
  // 载体被删掉，原行还在 —— 但正文换成了新的。
  assert.equal(kept.length, 2, 'the carrier is gone, the two real rows remain')
  assert.equal(kept[0].data.content[0].text, '改后', 'the edit lands on the row it replaced')
  assert.equal(kept[0].data.role, 'user', 'identity survives: role is untouched')
})

test('重跑载体连同它盖住的目标行一起消失', () => {
  const events = [
    userMessage(1, '问题'),
    onSurface(2, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: '旧回答' }] } }),
    silentCarrier(3, 'plugin:dsh-rerun-turn', [2]),
    onSurface(4, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: '新回答' }] } }),
  ]
  const result = flattenHistory(events)
  assert.equal(result.folded.reruns, 1)
  const texts = result.events
    .filter((event) => event.type === 'assistant/message')
    .map((event) => event.data.message.content[0].text)
  assert.deepEqual(texts, ['新回答'], 'the old answer is gone, the rerun answer stays')
  // 载体本身也不在了。
  assert.equal(result.events.some((event) => event.type === 'user/message' && String(event.data?.source?.kind).startsWith('plugin:')), false)
})

test('删除载体按 source.kind 认出来，计入 deletes 而不是 reruns', () => {
  const events = [
    userMessage(1, '第一句'),
    userMessage(2, '第二句'),
    silentCarrier(3, 'plugin:dsh-delete-turn', [2]),
  ]
  const result = flattenHistory(events)
  assert.equal(result.folded.deletes, 1, 'delete-turn carrier counts as a delete')
  assert.equal(result.folded.reruns, 0, 'and not as a rerun')
  // 第二句没了，第一句还在。
  const texts = result.events.filter((event) => event.type === 'user/message').map((event) => event.data.content[0].text)
  assert.equal(texts.includes('第二句'), false)
  assert.equal(texts.includes('第一句'), true)
})

test('回复块补丁被抄进目标块，然后记录本身消失', () => {
  const events = [
    onSurface(1, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '原文' }, { type: 'reasoning', text: '想' }] } }),
    replyPatch(2, [{ seq: 1, blockIndex: 0, text: '改过' }]),
  ]
  const result = flattenHistory(events)
  assert.equal(result.folded.patches, 1)
  const reply = result.events.filter((event) => event.type === 'assistant/message')
  assert.equal(reply.length, 1, 'the patch record is gone')
  assert.equal(reply[0].data.message.content[0].text, '改过', 'the target block carries the new text')
  assert.equal(reply[0].data.message.content[1].text, '想', 'untouched blocks stay')
})

test('补丁的目标落不到具体块时，整条记录保留（宁可留痕也不丢内容）', () => {
  // 目标块不存在（blockIndex 越界）：抄不进去，就绝不能删记录。
  const events = [
    onSurface(1, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: '只有一块' }] } }),
    replyPatch(2, [{ seq: 1, blockIndex: 7, text: '想写进第七块' }]),
  ]
  const result = flattenHistory(events)
  assert.equal(result.folded.patches, 0, 'nothing was applied')
  assert.equal(result.events.some((event) => String(event.type).endsWith('/patch')), true, 'the record must survive')
})

test('零宽空格的静默载体不算可读正文（不能当编辑正文抄回去）', () => {
  const events = [
    userMessage(1, '真话'),
    editCarrier(2, '\u200b', [1]),
  ]
  const result = flattenHistory(events)
  assert.equal(result.folded.edits, 0, 'a zero-width carrier carries no text to paste back')
})

test('折完的 seq 是连续的', () => {
  const events = [
    userMessage(1, 'a'),
    silentCarrier(2, 'plugin:dsh-rerun-turn', [1]),
    userMessage(3, 'b'),
  ]
  const result = flattenHistory(events)
  const seqs = result.events.map((event) => event.seq)
  for (let index = 0; index < seqs.length; index += 1) {
    assert.equal(seqs[index], index, `seq at index ${index} must be ${index}`)
  }
})

test('表面只能有一条 system/message —— 多条时取最后一条带正文的', () => {
  // 宿主规定表面第一个节点是受保护的 system/message，之后再有追加就拒收整份日志。
  // 原日志的可见表面里可能不止一条（一条被压缩替换掉、另一条补上来），全推会非法。
  const sys = (seq, text) => onSurface(seq, 'system/message', { message: { role: 'system', content: [{ type: 'text', text }] } })
  const events = [
    sys(1, '旧提示词'),
    sys(2, '新提示词'),
    userMessage(3, '你好'),
    silentCarrier(4, 'plugin:dsh-rerun-turn', [3]),
  ]
  const result = flattenHistory(events)
  const systems = result.events.filter((event) => event.type === 'system/message')
  assert.equal(systems.length, 1, 'one system head only')
  assert.equal(systems[0].data.message.content[0].text, '新提示词', 'the last one with text wins')
})

test('折叠后第一个表面节点是受保护的 system/message', () => {
  const sys = (seq, text) => onSurface(seq, 'system/message', { message: { role: 'system', content: [{ type: 'text', text }] } })
  const events = [
    sys(1, '提示词'),
    userMessage(2, '问题'),
    silentCarrier(3, 'plugin:dsh-delete-turn', [2]),
  ]
  const result = flattenHistory(events)
  const firstSurface = result.events.find((event) => event.surfaceOp === 'append' && event.type !== 'turn/start' && event.type !== 'step/start')
  assert.ok(firstSurface, 'there is a surface stack')
  assert.equal(firstSurface.type, 'system/message', 'the surface opens on the system prompt')
})
