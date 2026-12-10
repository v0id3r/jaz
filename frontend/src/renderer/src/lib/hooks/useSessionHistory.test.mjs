import { describe, expect, test } from 'bun:test'
import { loadEarlierHistoryPages, mergeEarlierHistory, mergeLatestHistory } from '@/lib/sessionHistory'

const session = { id: 'thread' }
const message = (seq, content) => ({ seq, role: seq % 2 ? 'user' : 'assistant', content, blocks: [], created_at: new Date(seq * 1000).toISOString() })
const text = (seq, content) => ({
  seq,
  projection_key: 'acp_text:thread:agent:acp_message:message:one',
  projection_op: 'replace',
  session_id: 'thread',
  type: 'acp_message',
  content,
  acp: { id: 'agent', text_run_id: 'message:one' },
  at: new Date(seq * 1000).toISOString(),
})

describe('session history ownership', () => {
  test('keeps earlier pages when the latest page refetches', () => {
    const current = {
      session,
      history_revision: 4,
      messages: [message(1, 'old'), message(2, 'middle')],
      events: [text(1, 'Hel')],
      has_earlier: false,
    }
    const latest = {
      session,
      history_revision: 4,
      messages: [message(2, 'middle'), message(3, 'latest')],
      events: [text(2, 'Hello')],
      has_earlier: true,
      before_message_seq: 2,
    }

    const merged = mergeLatestHistory(current, latest)

    expect(merged.messages.map((item) => item.seq)).toEqual([1, 2, 3])
    expect(merged.events).toHaveLength(1)
    expect(merged.events[0].content).toBe('Hello')
    expect(merged.has_earlier).toBe(false)
  })

  test('keeps one copy of a text run refetched while it streams', () => {
    const page = (...events) => ({ session, history_revision: 4, messages: [message(2, 'middle')], events })
    let history = mergeLatestHistory(undefined, page(text(1, 'Hel')))
    history = mergeLatestHistory(history, page(text(1, 'Hel'), text(2, 'Hello')))
    history = mergeLatestHistory(history, page(text(2, 'Hello'), text(3, 'Hello world')))

    expect(history.events).toHaveLength(1)
    expect(history.events[0].content).toBe('Hello world')
  })

  test('drops stale accumulated pages when compaction changes the revision', () => {
    const current = { session, history_revision: 4, messages: [message(1, 'stale')] }
    const latest = { session, history_revision: 5, messages: [message(9, 'fresh')] }

    expect(mergeLatestHistory(current, latest)).toBe(latest)
  })

  test('takes the newest projection of a run split across physical pages', () => {
    const current = { session, history_revision: 7, messages: [], events: [text(2, 'Hello')] }
    const earlier = { session, history_revision: 7, messages: [], events: [text(1, 'Hel')] }

    const merged = mergeEarlierHistory(current, earlier)

    expect(merged.events).toHaveLength(1)
    expect(merged.events[0].content).toBe('Hello')
  })

  test('completes the newest turn across physical event pages before exposing older history', async () => {
    const current = {
      session,
      history_revision: 7,
      messages: [message(15, 'latest prompt')],
      events: [text(600, 'startmiddleend')],
      has_earlier: true,
      before_message_seq: 15,
      before_event_seq: 500,
    }
    const pages = [
      {
        ...current,
        messages: [],
        events: [text(499, 'startmiddle')],
        before_event_seq: 250,
      },
      {
        ...current,
        messages: [],
        events: [text(249, 'start')],
        before_event_seq: undefined,
      },
      {
        ...current,
        messages: [message(1, 'earlier prompt')],
        events: [],
        has_earlier: false,
        before_message_seq: undefined,
        before_event_seq: undefined,
      },
    ]
    let calls = 0

    const loaded = mergeEarlierHistory(current, ...await loadEarlierHistoryPages(current, async () => pages[calls++]))

    expect(calls).toBe(3)
    expect(loaded.messages.map((item) => item.seq)).toEqual([1, 15])
    expect(loaded.events[0].content).toBe('startmiddleend')
  })

  test('stops a bot thread at the page where a turn opens instead of loading its whole history', async () => {
    const room = (seq, speaker) => ({ seq, session_id: 'bot', type: 'room_message', room_message: { speaker, text: `${speaker} ${seq}` }, at: new Date(seq * 1000).toISOString() })
    const current = { session, history_revision: 3, messages: [], events: [room(900, 'bot')], has_earlier: true, before_event_seq: 900 }
    const pages = [
      { ...current, events: [room(600, 'bot')], before_event_seq: 600 },
      { ...current, events: [room(300, 'user'), room(400, 'bot')], before_event_seq: 300 },
      { ...current, events: [room(100, 'user')], has_earlier: false, before_event_seq: undefined },
    ]
    let calls = 0

    const loaded = mergeEarlierHistory(current, ...await loadEarlierHistoryPages(current, async () => pages[calls++]))

    expect(calls).toBe(2)
    expect(loaded.events.map((event) => event.seq)).toEqual([300, 400, 600, 900])
    expect(loaded.has_earlier).toBe(true)
  })

  test('rejects a continuation page whose cursors do not advance', async () => {
    const current = {
      session,
      history_revision: 7,
      messages: [message(15, 'latest prompt')],
      events: [],
      has_earlier: true,
      before_message_seq: 15,
    }

    await expect(loadEarlierHistoryPages(current, async () => current)).rejects.toThrow(
      'Earlier history cursor did not advance',
    )
  })
})

test('loads one bot page and keeps a newer arrival while prepending it', async () => {
  const append = (seq, content) => ({ ...text(seq, content), projection_op: 'append' })
  const current = {
    session: { id: 'bot', source_type: 'bot' }, history_revision: 7,
    messages: [], events: [append(100, 'latest')], has_earlier: true, before_event_seq: 100,
  }
  const earlier = { ...current, events: [append(80, 'earlier')], before_event_seq: 80 }
  let calls = 0
  const pages = await loadEarlierHistoryPages(current, async () => {
    calls += 1
    if (calls > 1) {
      throw new Error('Fetched past one bot page')
    }
    return earlier
  })
  const arrived = { ...current, events: [append(101, 'latestnew')], latest_event_seq: 101 }
  const merged = mergeEarlierHistory(arrived, ...pages)
  expect(calls).toBe(1)
  expect(merged.events.at(-1).content).toBe('earlierlatestnew')
  expect(merged.latest_event_seq).toBe(101)
  expect(merged.before_event_seq).toBe(80)
})
