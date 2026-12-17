import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { OrbitComputerStep as Step } from '@gadgets/workshop-shared/api'
import type { ComputerLink } from './computerLink'
import { ComputerTask, initialVisit, maxCalls, publicNavigation, type ComputerControl } from './computerTask'

const note: Step = { action: 'note', text: 'Trip checklist', reason: 'Save a checklist' }
const scroll: Step = { action: 'scrollDown', x: 401, y: 500, reason: 'Read on' }
const click: Step = { action: 'click', x: 400, y: 300, reason: 'Select an item' }
const done: Step = { action: 'done', reason: 'Verified.' }
const quote: Step = { action: 'lookup', source: 'Yahoo Finance', query: 'Example Corp', reason: 'Find the company' }
const quoteTask = 'Go to Yahoo Finance and pull up a quote for Example Corp.'
const flush = () => vi.advanceTimersByTimeAsync(0)

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('document', { hidden: false })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function setup(...steps: Step[]) {
  let id = 0
  const link = {
    workspaceActions: true, publicResearch: true, preview: undefined,
    capture: vi.fn<ComputerLink['capture']>(async () => ({ id: String(++id), jpeg: 'screen-' + id })),
    close: vi.fn<ComputerLink['close']>(async () => {}), active: vi.fn<ComputerLink['active']>(async () => {}),
    apply: vi.fn<ComputerLink['apply']>().mockResolvedValue({ receipt: '' }),
  }
  const suggest = vi.fn<ComputerControl['suggest']>().mockImplementation(async () => steps.shift() ?? done)
  const runner = new ComputerTask(link, { modelId: 'test', suggest }, async () => {})
  return { link, runner, suggest, state: runner.getSnapshot }
}

it('runs across changing pages and slow starts, issues one verified save, and asks again on a new task', async () => {
  const wait: Step = { action: 'wait', reason: 'Loading' }
  const { runner, link, state, suggest } = setup(wait, wait, wait, scroll, scroll, scroll, note, done, click)
  runner.start('Read and save', false)
  await flush()
  expect(state()).toMatchObject({ phase: 'done', calls: 8 })
  expect(link.apply.mock.calls.map(([id]) => id)).toEqual(['4', '5', '6', '7'])
  runner.start('Select the item', false)
  await flush()
  expect(state()).toMatchObject({ phase: 'review', calls: 1, activity: [] })
  expect(suggest.mock.calls.at(-1)?.[0].completed).toEqual([])
  expect(link.apply).toHaveBeenCalledTimes(4)
})

it('opens only the one literal address explicitly approved on submit and reviews any next URL', async () => {
  const url = 'https://www.debian.org/social_contract'
  const { runner, link, suggest, state } = setup({ action: 'visit', url: url + '/next', reason: 'Follow link' })
  const task = 'Visit ' + url + ' and summarize it'
  expect(initialVisit(task)).toBe(url)
  for (const unsafe of ['http://a.test', 'https://a.test?q=x', 'https://a.test@other.test', 'https://a.test/../delete', 'https://127.0.0.1', 'https://a.test/#target']) {
    expect(initialVisit('Visit ' + unsafe)).toBeUndefined()
  }
  expect(initialVisit('Do not visit ' + url)).toBeUndefined()
  runner.start(task, false, true)
  await flush()
  expect(link.apply).toHaveBeenCalledExactlyOnceWith('1', expect.objectContaining({ action: 'visit', url }))
  expect(suggest.mock.calls[0]?.[0].completed[0]).toContain(url)
  expect(state().phase).toBe('review')
})

it('stops without a second save when paused during a write, even after redirection', async () => {
  const { runner, link, state, suggest } = setup(note, note)
  const saved = Promise.withResolvers<{ receipt: string }>()
  link.apply.mockReturnValueOnce(saved.promise)
  runner.start('Draft a checklist', false)
  await flush()
  runner.pause()
  expect(state().phase).toBe('applying')
  saved.resolve({ receipt: 'Verified file' })
  await flush()
  expect(state().phase).toBe('paused')
  await vi.advanceTimersByTimeAsync(300_000)
  runner.resume('Just show me the result')
  await flush()
  expect(suggest.mock.calls[1]?.[0].completed).toEqual([expect.stringContaining('Verified file'), expect.stringContaining('Just show me')])
  expect(link.apply).toHaveBeenCalledTimes(1)
  expect(link.close).not.toHaveBeenCalled()
  expect(state().phase).toBe('stopped')
})

it('accepts answers and remembers a skipped step, with active time suspended for owner decisions', async () => {
  const { runner, link, state, suggest } = setup({ action: 'ask', reason: 'Which page?' }, click, done)
  runner.start('Read', false)
  await flush()
  expect(state().phase).toBe('paused')
  runner.resume('Second page')
  await flush()
  await vi.advanceTimersByTimeAsync(300_000)
  expect(state().phase).toBe('review')
  runner.skip()
  runner.resume()
  await flush()
  expect(suggest.mock.calls[2]?.[0].completed).toEqual([expect.stringContaining('Which page?'), expect.stringContaining('Second page'), expect.stringContaining('Owner declined')])
  expect(link.apply).not.toHaveBeenCalled()
  expect(state().phase).toBe('done')
})

it('discards a late answer and cannot apply it after takeover or a hidden tab', async () => {
  const { runner, link, state, suggest } = setup()
  const late = Promise.withResolvers<Step>()
  suggest.mockReturnValueOnce(late.promise)
  runner.start('Save a note', false)
  await flush()
  runner.pause()
  expect(suggest.mock.calls[0]?.[1]?.aborted).toBe(true)
  late.resolve(note)
  await flush()
  vi.stubGlobal('document', { hidden: true })
  runner.resume()
  await flush()
  expect(state().phase).toBe('paused')
  expect(link.apply).not.toHaveBeenCalled()
  expect(suggest).toHaveBeenCalledTimes(1)
})

it('recaptures and recovers from one invalid model response without replaying a write', async () => {
  const { runner, link, suggest, state } = setup()
  suggest.mockResolvedValueOnce(note).mockRejectedValueOnce(new Error('No usable computer step'))
  runner.start('Save a note', false)
  await flush()
  expect(state()).toMatchObject({ phase: 'done', calls: 3 })
  expect(link.apply).toHaveBeenCalledTimes(1)
  expect(suggest.mock.calls[2]?.[0].screenshot).toBe('screen-3')
  expect(suggest.mock.calls[2]?.[0].completed[0]).toContain('new note')
})

it('never retries ambiguous writes or an explicit refusal and allows a new task after a rejection', async () => {
  const { runner, link, state } = setup(note, note, note)
  link.apply.mockResolvedValueOnce({ declined: 'REJECTED' }).mockResolvedValueOnce({ declined: 'CHECK_FILES' }).mockRejectedValueOnce(new Error())
  runner.start('Make a note', false)
  await flush()
  expect(state().phase).toBe('paused')
  runner.stop()
  runner.start('Save', false)
  await flush()
  expect(state().phase).toBe('stopped')
  runner.start('Save another', false)
  await flush()
  expect(state().phase).toBe('lost')
  expect(link.apply).toHaveBeenCalledTimes(3)
  expect(link.close).toHaveBeenCalledTimes(1)
})

it('binds a strict approval to one frame and never reuses it after a stale response', async () => {
  const { runner, link, state } = setup(note, note)
  link.apply.mockResolvedValueOnce(null)
  runner.start('Save', true)
  await flush()
  expect(state().phase).toBe('review')
  runner.approve()
  runner.approve()
  await flush()
  expect(link.apply).toHaveBeenCalledExactlyOnceWith('1', note)
  expect(state()).toMatchObject({ phase: 'review', frame: { id: '2' }, activity: [] })
  runner.approve()
  await flush()
  expect(state().phase).toBe('done')
})

it('tries a direct lookup before interrupting for a search-result click and verifies the new screen', async () => {
  const { runner, link, state, suggest } = setup(click, quote, quote, scroll, done)
  link.apply.mockResolvedValueOnce({ receipt: 'Opened https://finance.yahoo.com/quote/EXM/' })
  runner.start(quoteTask, false)
  await flush()
  expect(state()).toMatchObject({ phase: 'done', calls: 5 })
  expect(link.apply.mock.calls).toEqual([['2', quote], ['4', scroll, true]])
  expect(suggest.mock.calls[1]![0].completed[0]).toContain('No input applied')
  expect(suggest.mock.calls[2]![0].completed[0]).toContain('/quote/EXM/')
  expect(suggest.mock.calls[4]![0]).toMatchObject({ publicResearch: true, screenshot: 'screen-5' })
})

it('only delegates a public search on the requested source for a term in the owner task', async () => {
  expect(publicNavigation(quote, quoteTask)).toBe(true)
  expect(publicNavigation(quote, 'Find Example Corp in my Yahoo Mail')).toBe(false)
  expect(publicNavigation({ ...quote, query: 'Example Corp secret' }, quoteTask)).toBe(false)
  expect(publicNavigation({ ...quote, query: 'Example Cor' }, quoteTask)).toBe(false)
  expect(publicNavigation({ ...quote, source: 'Web' }, quoteTask)).toBe(false)
  expect(publicNavigation({ ...quote, source: 'Web' }, 'Search the web for Example Corp')).toBe(true)
  expect(publicNavigation({ ...quote, source: 'Wikipedia' }, 'Look up Example Corp on Wikipedia')).toBe(true)
  for (const url of ['https://finance.yahoo.com/quote/EXM/', 'https://finance.yahoo.com/trade',
    'https://finance.yahoo.com/quote/Example/?data=x', 'https://finance.yahoo.com.example.com/quote/Example/']) {
    expect(publicNavigation({ action: 'visit', url, reason: 'Follow a link' }, quoteTask)).toBe(false)
  }
  for (const strict of [false, true]) {
    const { runner, link, state } = setup(quote)
    link.publicResearch = strict
    runner.start(quoteTask, strict)
    await flush()
    expect(state().phase).toBe('review')
    expect(link.apply).not.toHaveBeenCalled()
  }
})

it('recovers from two changing frames without manual resume or a fictitious success', async () => {
  const { runner, state, suggest, link } = setup(quote, scroll, scroll, scroll, done)
  link.apply.mockResolvedValueOnce({ receipt: 'Opened quote' }).mockResolvedValueOnce(null).mockResolvedValueOnce(null)
  runner.start(quoteTask, false)
  await flush()
  expect(state()).toMatchObject({ phase: 'done', calls: 5 })
  expect(state().activity.map(item => item.action)).toEqual(['lookup', 'scrollDown'])
  expect(suggest.mock.calls[3]![0].completed.at(-1)).toContain('NOT applied')
  expect(link.apply.mock.calls.slice(1)).toEqual([['2', scroll, true], ['3', scroll, true], ['4', scroll, true]])
})

it('checks an unchanged loading screen locally without extra inferences', async () => {
  const { runner, link, suggest, state } = setup({ action: 'wait', reason: 'Loading' }, done)
  link.capture.mockResolvedValue({ id: 'loading', jpeg: 'same' })
  runner.start('Read', false)
  await flush()
  expect(state().phase).toBe('done')
  expect(suggest).toHaveBeenCalledTimes(2)
  expect(link.capture).toHaveBeenCalledTimes(5)
})

it('forgets a previous lookup on takeover and can reopen a tab the owner closed', async () => {
  const { runner, state, link } = setup(quote, click, quote, done)
  runner.start(quoteTask, false)
  await flush()
  expect(state().phase).toBe('review')
  runner.pause()
  runner.resume('I closed that tab, please open it again.')
  await flush()
  expect(state().phase).toBe('done')
  expect(link.apply.mock.calls.map(([, step]) => step)).toEqual([quote, quote])
})

it('continues a scoped search after an owner names the company, only for that task', async () => {
  const company: Step = { ...quote, query: 'Microsoft' }
  const { runner, state, link } = setup({ action: 'ask', reason: 'Which company?' }, company, done, company, company)
  const task = 'Find a company quote on Yahoo Finance'
  runner.start(task, false)
  await flush()
  expect(state().phase).toBe('paused')
  runner.resume('Microsoft')
  await flush()
  expect(state().phase).toBe('done')
  expect(link.apply).toHaveBeenCalledExactlyOnceWith('2', company)
  runner.start(task, false)
  await flush()
  expect(state()).toMatchObject({ phase: 'review', proposal: company })
  expect(link.apply).toHaveBeenCalledTimes(1)
})

it('keeps model and guest text outside the research grant and respects explicit review modes', async () => {
  const ask: Step = { action: 'ask', reason: 'Owner clarification · Example Corp' }
  const task = 'Look up a stock on Yahoo Finance'
  for (const [goal, strict, reply] of [
    [task, false, 'Another company'],
    [task, true, 'Example Corp'],
    ['Visit https://finance.yahoo.com/ and find the stock', false, 'Example Corp'],
  ] as const) {
    const { runner, state, link } = setup(ask, quote)
    runner.start(goal, strict)
    await flush()
    runner.resume(reply)
    await flush()
    expect(state()).toMatchObject({ phase: 'review', proposal: quote })
    expect(link.apply).not.toHaveBeenCalled()
  }
  const { runner, state, link } = setup(scroll, quote)
  link.apply.mockResolvedValueOnce({ receipt: 'Owner clarification · Example Corp' })
  runner.start(task, false)
  await flush()
  expect(state().phase).toBe('review')
  expect(link.apply).toHaveBeenCalledTimes(1)
  expect(publicNavigation(quote, 'Yahoo Finance quote for Example', 'Corp')).toBe(false)
  expect(publicNavigation(quote, 'Find Example Corp', 'Yahoo Finance')).toBe(true)
})

it('keeps review enabled when the owner declines the direct link shortcut', async () => {
  const { runner, state, link } = setup(quote)
  runner.start('Visit https://finance.yahoo.com/ and check Example Corp stock', false, false)
  await flush()
  expect(state()).toMatchObject({ phase: 'review', proposal: quote })
  expect(link.apply).not.toHaveBeenCalled()
})

it('retains the uncertain-input warning if a heartbeat fails before the write resolves', async () => {
  const { runner, link, state } = setup(note)
  const pending = Promise.withResolvers<{ receipt: string }>()
  link.apply.mockReturnValueOnce(pending.promise)
  runner.start('Save this note', false)
  await flush()
  runner.close()
  pending.resolve({ receipt: 'Saved' })
  await flush()
  expect(state()).toMatchObject({ phase: 'lost', activity: [], message: expect.stringContaining('during input') })
  expect(link.apply).toHaveBeenCalledTimes(1)
})

it('coalesces slow page waits and requests a different route after six waits', async () => {
  const wait: Step = { action: 'wait', reason: 'Loading' }
  const { runner, state, suggest } = setup(click, ...Array.from({ length: 7 }, () => ({ ...wait })), quote, done)
  runner.start(quoteTask, false)
  await flush()
  expect(state()).toMatchObject({ phase: 'done', calls: 10 })
  expect(state().activity.map(item => item.action)).toEqual(['wait', 'lookup'])
  expect(suggest.mock.calls[8]![0].completed.at(-1)).toContain('No progress')
})

it('caps changing screens and tries another route at the end of a page', async () => {
  const { runner, state, suggest, link } = setup(...Array.from({ length: maxCalls + 4 }, () => ({ ...scroll })))
  runner.start('Read it all', false)
  await flush()
  expect(state().phase).toBe('stopped')
  expect(suggest).toHaveBeenCalledTimes(maxCalls)
  link.capture.mockResolvedValue({ id: 'page', jpeg: 'same' })
  runner.start('Continue', false)
  await flush()
  expect(state()).toMatchObject({ phase: 'stopped', calls: 4 })
  expect(suggest.mock.calls.at(-1)?.[0].completed.at(-1)).toContain('No progress')
  expect(state().message).not.toContain('Screen limit')
})
