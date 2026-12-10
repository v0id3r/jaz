import { afterEach, expect, test } from 'bun:test'
import { build } from 'bun'
import { createRequire } from 'node:module'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const require = createRequire(import.meta.url)
let viewer = false
const stubs = {
  '@tanstack/react-query': {
    ...require('@tanstack/react-query'),
    useMutation: () => ({ mutate() {} }),
    useQueryClient: () => ({}),
  },
  '@tanstack/react-router': {
    Link: ({ children, className }) => React.createElement('a', { className }, children({ isActive: false })),
  },
  '@/components/sidebar/SidebarScroll': {},
  '@/components/ui/HoverCard': { HoverCard: ({ children }) => children },
  '@/lib/cloudSession': { useIsCloudViewer: () => viewer },
}
const bundle = await build({
  entrypoints: [new URL('./SessionRow.tsx', import.meta.url).pathname],
  target: 'browser',
  format: 'cjs',
  external: ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'lucide-react', 'motion/react', ...Object.keys(stubs)],
  define: { 'import.meta.env': '{}' },
})
if (!bundle.success) throw new AggregateError(bundle.logs)

const mod = { exports: {} }
new Function('require', 'module', 'exports', await bundle.outputs[0].text())((name) => stubs[name] ?? require(name), mod, mod.exports)
const { SessionRow, stateDot } = mod.exports

afterEach(() => {
  viewer = false
})

function row(session, props = {}) {
  const at = '2026-12-08T09:00:00Z'
  return renderToStaticMarkup(React.createElement(SessionRow, {
    session: { id: 'thread', slug: 'thread', title: 'Thread', status: 'idle', runtime: 'acp', created_at: at, updated_at: at, ...session },
    reserveIconSpace: false,
    ...props,
  }))
}

// What the row shows after its title, left to right.
function trailing(html) {
  return [...html.matchAll(/role="img"[^>]*aria-label="([^"]+)"|<kbd[^>]*>(.*?)<\/kbd>|<button[^>]*aria-label="([^"]+)"/g)]
    .map((match) => match[1] ?? match[3] ?? match[2].replace(/<[^>]+>/g, ''))
}

const actions = ['Pin thread', 'Archive thread']
const onThisMachine = { backend: 'cloud', runtime_ref: { type: 'acp', agent: 'codex', execution_mode: 'local_acp' } }

test('only a thread that runs in Jaz Cloud carries an execution icon', () => {
  expect(trailing(row({ backend: 'cloud' }))).toEqual(['Cloud thread', ...actions])
  expect(trailing(row({ backend: 'cloud', unread: true }))).toEqual(['Cloud thread', 'Unread reply', ...actions])
  expect(trailing(row({ ...onThisMachine, status: 'running' }))).toEqual(['Running', ...actions])
  expect(trailing(row(onThisMachine))).toEqual(actions)
  expect(trailing(row({ backend: 'local', status: 'error' }))).toEqual(['Failed', 'Dismiss error', ...actions])
  expect(trailing(row({ backend: 'local' }))).toEqual(actions)
})

test('a held shortcut shows its badge in place of the indicators and actions', () => {
  expect(trailing(row({ backend: 'cloud', unread: true }, { shortcut: 3 }))).toEqual(['⌘3'])
})

test('a Cloud viewer sees the indicators without pin or archive', () => {
  viewer = true
  expect(trailing(row({ backend: 'cloud', unread: true }))).toEqual(['Cloud thread', 'Unread reply'])
  expect(trailing(row({ backend: 'local' }))).toEqual(actions)
})


test('an idle thread with live background work is marked as waiting on it', () => {
  const dot = stateDot({ status: 'idle', background_work: true })
  expect(dot?.title).toBe('Waiting for a background task')
})

test('background work does not mask running, failed or unread states', () => {
  expect(stateDot({ status: 'running', background_work: true })?.title).toBe('Running')
  expect(stateDot({ status: 'error', background_work: true })?.title).toBe('Failed')
  expect(stateDot({ status: 'idle', background_work: true, unread: true })?.title).toBe('Waiting for a background task')
  expect(stateDot({ status: 'idle', unread: true })?.title).toBe('Unread reply')
  expect(stateDot({ status: 'idle' })).toBeNull()
})

test('a thread holding a question says it waits for the answer', () => {
  expect(stateDot({ status: 'running', waiting: true })?.title).toBe('Waiting for your answer')
  expect(stateDot({ status: 'idle', waiting: true })?.title).toBe('Waiting for your answer')
  expect(stateDot({ status: 'error', waiting: true })?.title).toBe('Failed')
})
