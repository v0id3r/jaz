import { describe, expect, test } from 'bun:test'
import {
  SESSION_PAGE_SIZE,
  applySessionDragOrder,
  orderProjects,
  sessionDisplayBlocks,
  sessionPage,
  sidebarSessionSections,
  sortSessionBlocksByActivity,
} from './sidebarSessionModel'
import { sessionFocusScore } from '@/lib/sessionFocus'

function session(id, { space, pinned = false, parent, at = '2026-11-21T04:00:00Z' } = {}) {
  return {
    id,
    parent_id: parent,
    pinned,
    space_id: space,
    updated_at: at,
    last_attention_at: at,
  }
}

const ALPHA = { id: 'prj_alpha', name: 'Alpha' }
const BETA = { id: 'prj_beta', name: 'Beta' }

describe('sidebar session organization', () => {
  test('shows fifty recent sessions before exposing the remainder', () => {
    const sessions = Array.from({ length: 55 }, (_, index) => session(`session-${index}`))
    const { recentItems } = sidebarSessionSections(sessions)

    const page = sessionPage(recentItems, SESSION_PAGE_SIZE)

    expect(page.items).toHaveLength(50)
    expect(page.total).toBe(55)
  })

  test('keeps each recent child under its own parent despite interleaved attention times', () => {
    const sections = sidebarSessionSections([
      session('other', { at: '2026-11-21T04:06:00Z' }),
      session('copilot-child', { parent: 'copilot', at: '2026-11-21T04:05:00Z' }),
      session('rust-child', { parent: 'rust', at: '2026-11-21T04:14:00Z' }),
      session('copilot', { at: '2026-11-13T11:38:00Z' }),
      session('rust', { at: '2026-11-21T04:02:00Z' }),
    ])

    expect(sections.recentItems.map(({ session, child }) => [session.id, child])).toEqual([
      ['rust', false],
      ['rust-child', true],
      ['other', false],
      ['copilot', false],
      ['copilot-child', true],
    ])
  })

  test('files a thread and all its descendants under the project named by the root space_id', () => {
    const { groups, ungrouped } = sidebarSessionSections([
      session('parent', { space: BETA.id }),
      session('child', { space: ALPHA.id, parent: 'parent' }),
      session('grandchild', { parent: 'child' }),
      { ...session('folder-only'), runtime_ref: { project_path: '/alpha', cwd: '/alpha' } },
    ], { projects: [ALPHA, BETA] })

    expect(groups.map((group) => [group.key, group.items.map(({ session, child }) => [session.id, child])])).toEqual([
      [ALPHA.id, []],
      [BETA.id, [['parent', false], ['child', true], ['grandchild', true]]],
    ])
    expect(ungrouped.map((item) => item.session.id)).toEqual(['folder-only'])
  })

  test.each(['project', 'date', 'status', 'none'])('keeps pinned families together when grouped by %s', (groupBy) => {
    const { pinnedItems, recentItems, groups, ungrouped } = sidebarSessionSections([
      session('grandchild', { parent: 'child', at: '2026-11-21T04:14:00Z' }),
      session('pinned-child', { pinned: true, parent: 'recent' }),
      session('other-child', { parent: 'pinned', space: BETA.id }),
      session('recent', { space: BETA.id }),
      session('pinned', { pinned: true, space: ALPHA.id }),
      session('child', { parent: 'pinned' }),
      session('recent-child', { parent: 'recent' }),
    ], { projects: [ALPHA, BETA], groupBy })

    expect(pinnedItems.map(({ session, child }) => [session.id, child])).toEqual([
      ['pinned', false],
      ['child', true],
      ['grandchild', true],
      ['other-child', true],
      ['pinned-child', false],
    ])
    expect(recentItems.map(({ session, child }) => [session.id, child])).toEqual([
      ['recent', false],
      ['recent-child', true],
    ])
    const groupedRecent = [...groups.flatMap((group) => group.items), ...ungrouped]
    expect(groupedRecent.map(({ session }) => session.id)).toEqual(['recent', 'recent-child'])
  })

  test('keeps project expansion independent from the no-project page', () => {
    const projectID = 'ungrouped'
    const projectSessions = Array.from(
      { length: 55 },
      (_, index) => session(`project-${index}`, { space: projectID }),
    )
    const ungroupedSessions = Array.from(
      { length: 55 },
      (_, index) => session(`ungrouped-${index}`),
    )
    const sections = sidebarSessionSections(
      [session('pinned', { pinned: true }), ...projectSessions, ...ungroupedSessions],
      { projects: [{ id: projectID, name: 'Named project' }] },
    )

    const blocks = sessionDisplayBlocks(
      sections.groups,
      sections.ungrouped,
      new Set([projectID]),
      false,
      new Set(),
    )
    const project = blocks.find((block) => block.kind === 'project')
    const ungrouped = blocks.find((block) => block.kind === 'ungrouped')

    expect(sections.pinnedItems.map((entry) => entry.session.id)).toEqual(['pinned'])
    expect(project?.items).toHaveLength(55)
    expect(ungrouped?.items).toHaveLength(5)
    expect(new Set(blocks.map((block) => block.key)).size).toBe(blocks.length)
  })

  test('shows five conversations per folder and expands only the requested folder', () => {
    const groups = ['physicslab', 'jaz'].map((key) => ({
      key,
      label: key,
      items: Array.from({ length: 12 }, (_, index) => ({ session: session(`${key}-${index}`), child: false })),
    }))
    const initial = sessionDisplayBlocks(groups, [], new Set(), false, new Set())

    expect(initial.map((block) => block.items.length)).toEqual([5, 5])
    expect(initial[0].items.map((entry) => entry.session.id)).toEqual([
      'physicslab-0', 'physicslab-1', 'physicslab-2', 'physicslab-3', 'physicslab-4',
    ])

    const expanded = sessionDisplayBlocks(groups, [], new Set(['physicslab']), false, new Set())
    expect(expanded.map((block) => block.items.length)).toEqual([12, 5])
  })

  test.each([
    '2026-10-07T12:00:00Z',
    '2026-10-05T12:00:00Z',
    '2026-10-01T12:00:00Z',
  ])('keeps every project above Recents with ungrouped activity at %s', (at) => {
    const sections = sidebarSessionSections([
      session('alpha', { space: ALPHA.id, at: '2026-10-06T12:00:00Z' }),
      session('beta', { space: BETA.id, at: '2026-10-04T12:00:00Z' }),
      session('recent', { at }),
    ], { projects: [ALPHA, BETA] })

    for (const order of [null, ['project:prj_beta', 'ungrouped', 'project:prj_alpha']]) {
      const groups = applySessionDragOrder(sections.groups, order)
      const blocks = sessionDisplayBlocks(groups, sections.ungrouped, new Set(), false, new Set())

      expect(blocks.map((block) => block.key)).toEqual(
        order ? ['project:prj_beta', 'project:prj_alpha', 'ungrouped'] : ['project:prj_alpha', 'project:prj_beta', 'ungrouped'],
      )
    }
  })

  test('preserves project drag order independently of the no-project block', () => {
    const groups = [
      { key: '/alpha', label: 'Alpha', items: [] },
      { key: '/beta', label: 'Beta', items: [] },
    ]

    const ordered = applySessionDragOrder(groups, ['project:/beta', 'ungrouped', 'project:/alpha'])

    expect(ordered.map((group) => group.key)).toEqual(['/beta', '/alpha'])
  })

  test('orders projects by the saved order, then the server order, whatever a legacy star says', () => {
    const projects = [
      { id: 'a', name: 'A' },
      { id: 'b', name: 'B', starred: true },
      { id: 'c', name: 'C' },
      { id: 'd', name: 'D', starred: false },
      { id: 'e', name: 'E', starred: true },
    ]

    expect(orderProjects(projects, []).map((project) => project.id)).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(orderProjects(projects, ['d', 'e', 'c']).map((project) => project.id)).toEqual(['d', 'e', 'c', 'a', 'b'])
  })
})


test('keeps saved projects visible even when they have no unpinned sessions, and hides empty ones when filtered', () => {
  const projects = [
    { id: 'empty', name: 'Empty' },
    { id: 'pinned', name: 'Pinned only' },
    { id: 'active', name: 'Active' },
  ]
  const sessions = [session('pinned', { space: 'pinned', pinned: true }), session('thread', { space: 'active' })]
  const sections = sidebarSessionSections(sessions, { projects })
  expect(sections.groups.map((group) => [group.key, group.items.length])).toEqual([
    ['empty', 0],
    ['pinned', 0],
    ['active', 1],
  ])
  const blocks = sessionDisplayBlocks(sections.groups, [], new Set(), false, new Set())
  expect(blocks.map((block) => block.key)).toEqual(['project:empty', 'project:pinned', 'project:active'])
  expect(sections.pinnedItems.map((entry) => entry.session.id)).toEqual(['pinned'])
  expect(sidebarSessionSections([], { projects }).groups.map((group) => [group.key, group.items.length])).toEqual([
    ['empty', 0],
    ['pinned', 0],
    ['active', 0],
  ])

  expect(sidebarSessionSections(sessions, { projects, show: 'unread' }).groups).toEqual([])

  const removed = sidebarSessionSections(sessions, { projects: projects.filter((project) => project.id !== 'active') })
  expect(removed.groups.map((group) => group.key)).toEqual(['empty', 'pinned'])
  expect(removed.ungrouped.map((entry) => entry.session.id)).toEqual(['thread'])
})

describe('sidebar grouping, sorting, and filtering', () => {
  test('supports Date and Status grouping, Created sorting, and Show filters', () => {
    const now = new Date('2026-11-25T12:00:00Z')
    const sessions = [
      { id: 'run', status: 'running', backend: 'cloud', created_at: '2026-11-20T10:00:00Z', updated_at: '2026-11-25T11:00:00Z', last_attention_at: '2026-11-25T11:00:00Z' },
      { id: 'unread', status: 'idle', unread: true, backend: 'local', created_at: '2026-11-24T10:00:00Z', updated_at: '2026-11-24T11:00:00Z', last_attention_at: '2026-11-24T11:00:00Z' },
      { id: 'old', status: 'idle', backend: 'cloud', created_at: '2026-10-01T10:00:00Z', updated_at: '2026-10-01T10:00:00Z', last_attention_at: '2026-10-01T10:00:00Z' },
    ]

    const byDate = sidebarSessionSections(sessions, { groupBy: 'date', now })
    expect(byDate.groups.map((g) => [g.label, g.items.map((i) => i.session.id)])).toEqual([
      ['Today', ['run']],
      ['Yesterday', ['unread']],
      ['Older', ['old']],
    ])

    const byStatus = sidebarSessionSections(sessions, { groupBy: 'status' })
    expect(byStatus.groups.map((g) => [g.label, g.items.map((i) => i.session.id)])).toEqual([
      ['Running', ['run']],
      ['Unread', ['unread']],
      ['Idle', ['old']],
    ])

    const byCreated = sidebarSessionSections(sessions, { groupBy: 'none', sortBy: 'created' })
    expect(byCreated.recentItems.map((i) => i.session.id)).toEqual(['unread', 'run', 'old'])

    const onlyUnread = sidebarSessionSections(sessions, { groupBy: 'none', show: 'unread' })
    expect(onlyUnread.recentItems.map((i) => i.session.id)).toEqual(['unread'])

    const onlyActive = sidebarSessionSections(sessions, { groupBy: 'none', show: 'active' })
    expect(onlyActive.recentItems.map((i) => i.session.id)).toEqual(['run', 'unread'])
  })
})

const NOW = Date.parse('2026-11-16T12:00:00Z')
const HOUR = 60 * 60 * 1000

function item(id, { space, at = id, status = 'idle', unread = false, child = false, parentId } = {}) {
  const timestamp = typeof at === 'number' ? new Date(at).toISOString() : at
  return {
    child,
    session: { id, status, unread, parent_id: parentId, space_id: space, updated_at: timestamp, last_attention_at: timestamp },
  }
}

function activity(entries, projects, focus) {
  return sidebarSessionSections(entries.map((entry) => entry.session), { projects, sortBy: 'activity', focus })
}

describe('adaptive session focus', () => {
  test('keeps attention states and the open session above decaying recency', () => {
    const sections = activity([
      item('recent', { at: NOW }),
      item('current', { at: NOW - 24 * HOUR }),
      item('running', { at: NOW - 10 * 24 * HOUR, status: 'running' }),
      item('unread', { at: NOW - 20 * 24 * HOUR, unread: true }),
      item('error', { at: NOW - 30 * 24 * HOUR, status: 'error' }),
    ], [], { now: NOW, currentSessionID: 'current' })

    expect(sections.recentItems.map((entry) => entry.session.id)).toEqual([
      'error', 'unread', 'running', 'current', 'recent',
    ])
  })

  test('decays activity by half in a day and rewards repeated views with a bounded score', () => {
    const fresh = item('fresh', { at: NOW })
    const dayOld = item('day-old', { at: NOW - 24 * HOUR })
    const viewed = item('viewed', { at: NOW - 10 * 24 * HOUR })

    expect(sessionFocusScore(dayOld, { now: NOW })).toBeCloseTo(sessionFocusScore(fresh, { now: NOW }) / 2)
    const once = sessionFocusScore(viewed, { now: NOW, views: { viewed: { at: NOW, count: 1 } } })
    const repeated = sessionFocusScore(viewed, { now: NOW, views: { viewed: { at: NOW, count: 8 } } })
    expect(repeated).toBeGreaterThan(once)
    expect(repeated).toBeLessThanOrEqual(1)
  })

  test('keeps active, open and three recent units visible in a collapsed project', () => {
    const space = ALPHA.id
    const focus = { now: NOW, currentSessionID: 'current' }
    const sections = activity([
      item('stale', { space, at: NOW - 30 * 24 * HOUR }),
      item('recent-3', { space, at: NOW - 3 * HOUR }),
      item('recent-1', { space, at: NOW - HOUR }),
      item('error', { space, at: NOW - 30 * 24 * HOUR, status: 'error' }),
      item('recent-2', { space, at: NOW - 2 * HOUR }),
      item('current', { space, at: NOW - 10 * 24 * HOUR }),
      item('recent-0', { space, at: NOW }),
    ], [ALPHA], focus)

    const [block] = sessionDisplayBlocks(sections.groups, [], new Set(), false, new Set([space]), focus)

    expect(block.focusItems.map((entry) => entry.session.id)).toEqual([
      'error', 'current', 'recent-0', 'recent-1', 'recent-2',
    ])
  })

  test('ranks projects by their strongest session in activity mode', () => {
    const projects = ['recent', 'error', 'running', 'stale'].map((id) => ({ id, name: id }))
    const sections = activity([
      item('recent', { space: 'recent', at: NOW }),
      item('error', { space: 'error', at: NOW - 30 * 24 * HOUR, status: 'error' }),
      item('running', { space: 'running', at: NOW - 20 * 24 * HOUR, status: 'running' }),
      item('stale', { space: 'stale', at: NOW - 30 * 24 * HOUR }),
    ], projects, { now: NOW })
    const blocks = sessionDisplayBlocks(sections.groups, [], new Set(), false, new Set())

    expect(sortSessionBlocksByActivity(blocks, { now: NOW }).map((block) => block.key)).toEqual([
      'project:error', 'project:running', 'project:recent', 'project:stale',
    ])
  })

  test('keeps a running child attached to its parent through sorting and collapse', () => {
    const space = ALPHA.id
    const focus = { now: NOW }
    const sections = activity([
      item('recent', { space, at: NOW }),
      item('parent', { space, at: NOW - 30 * 24 * HOUR }),
      item('child', { at: NOW - 30 * 24 * HOUR, status: 'running', parentId: 'parent' }),
    ], [ALPHA], focus)
    const [block] = sessionDisplayBlocks(sections.groups, [], new Set(), false, new Set([space]), focus)

    expect(block.group.items.map((entry) => entry.session.id)).toEqual(['parent', 'child', 'recent'])
    expect(block.focusItems.map((entry) => entry.session.id)).toEqual(['parent', 'child', 'recent'])
    expect(block.focusItems[1].child).toBe(true)
  })
})
