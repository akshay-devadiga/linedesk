import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { ActionError, createApiClient } from './api-client.ts'
import { parseSimScript, simScriptSchema, simScripts } from './sim-scripts.ts'
import { defaultNumber, explain, parseArgs, playScript, readSimScript } from './simulate.ts'

type Sent = { action: string; body: any; headers: Record<string, string> }

function fakeApi(sent: Sent[]) {
  const fakeFetch: typeof fetch = async (url, init) => {
    const action = String(url).split('/v1/actions/')[1]!
    sent.push({ action, body: JSON.parse(String(init!.body)), headers: init!.headers as Record<string, string> })
    const data =
      action === 'call.start'
        ? {
            callId: 'call_1',
            workspaceId: 'ws_1',
            contact: { id: 'ct_1' },
            assistant: { greeting: 'Hello from Maya.' },
          }
        : undefined
    return Response.json({ ok: true, rows: {}, data })
  }
  return createApiClient({ baseUrl: 'http://api.test', token: 'secret', fetch: fakeFetch })
}

test('plays a script as start, transcript segments, finish', async () => {
  const sent: Sent[] = []
  const callId = await playScript(fakeApi(sent), simScripts.leak, { to: '+15035550142', wait: async () => {} })

  expect(callId).toBe('call_1')
  expect(sent.map(s => s.action)).toEqual([
    'call.start',
    ...simScripts.leak.lines.map(() => 'call.appendTranscript'),
    'call.finish',
  ])
  expect(sent[0]!.body).toEqual({ from: simScripts.leak.from, to: '+15035550142', source: 'simulated' })
  expect(sent[0]!.headers.authorization).toBe('Bearer secret')
  expect(sent[1]!.body).toMatchObject({ callId: 'call_1', speaker: 'agent', text: 'Hello from Maya.' })
  expect(sent[1]!.headers['x-workspace-id']).toBe('ws_1')
  const flagged = sent.find(s => s.body.toolEvent?.tool === 'call.flagUrgent')
  expect(flagged?.body.speaker).toBe('system')
  expect(sent.at(-1)!.body).toMatchObject({ callId: 'call_1', outcome: 'callback', urgency: 'urgent' })
})

test('a rejected action throws with the API error', async () => {
  const api = createApiClient({
    baseUrl: 'http://api.test',
    token: 'secret',
    fetch: async () => Response.json({ ok: false, error: 'no workspace for number +1' }, { status: 409 }),
  })
  await expect(playScript(api, simScripts.hangup, { to: '+1', wait: async () => {} })).rejects.toThrow(
    new ActionError('call.start', 409, 'no workspace for number +1'),
  )
})

test('--to takes the number in either form and is never read as the script', () => {
  expect(parseArgs(['booking', '--to', '+15550100000', '--fast'])).toEqual({
    to: '+15550100000',
    fast: true,
    help: false,
    list: false,
    name: 'booking',
  })
  expect(parseArgs(['--to=+15550100000'])).toEqual({
    to: '+15550100000',
    fast: false,
    help: false,
    list: false,
    name: 'leak',
  })
  expect(parseArgs([])).toEqual({ to: undefined, fast: false, help: false, list: false, name: 'leak' })
  expect(parseArgs(['--help'])).toEqual({ to: undefined, fast: false, help: true, list: false, name: 'leak' })
  expect(parseArgs(['--list'])).toEqual({ to: undefined, fast: false, help: false, list: true, name: 'leak' })
  expect(() => parseArgs(['--to'])).toThrow('--to needs a number')
  expect(() => parseArgs(['--bogus'])).toThrow('unknown flag "--bogus"')
})

const listing = (numbers: string[]) =>
  createApiClient({
    baseUrl: 'http://api.test',
    token: 'secret',
    fetch: async () => Response.json({ ok: true, rows: {}, data: { numbers } }),
  })

test("without --to the install's only number is dialled; none or several say what to pass", async () => {
  expect(await defaultNumber(listing(['+15550100000']))).toBe('+15550100000')
  await expect(defaultNumber(listing([]))).rejects.toThrow('has no Linedesk number yet')
  await expect(defaultNumber(listing(['+15550100000', '+15550100001']))).rejects.toThrow(
    'Pass --to <your Linedesk number>',
  )
})

test('a wrong number or token says what to do', () => {
  expect((explain(new ActionError('call.start', 409, 'no workspace for number +1')) as Error).message).toBe(
    'No workspace has this number. Pass --to <your Linedesk number>.',
  )
  expect((explain(new ActionError('call.listNumbers', 401, 'not signed in or no workspace')) as Error).message).toBe(
    "AGENT_API_TOKEN does not match the API's. Use the same value as the API's .env.",
  )
})

test('--file takes a path in either form; a script name with it, or no path, is refused', () => {
  expect(parseArgs(['--file', 'my-call.json', '--fast'])).toMatchObject({ file: 'my-call.json', fast: true })
  expect(parseArgs(['--file=my-call.json', '--to', '+15550100000'])).toMatchObject({
    file: 'my-call.json',
    to: '+15550100000',
  })
  expect(parseArgs(['booking']).file).toBeUndefined()
  expect(() => parseArgs(['--file'])).toThrow('--file needs a path')
  expect(() => parseArgs(['--file='])).toThrow('--file needs a path')
  expect(() => parseArgs(['booking', '--file', 'my-call.json'])).toThrow('give a script name or --file, not both')
})

test('a flag is never read as the value of --file or --to, and neither is given twice', () => {
  expect(() => parseArgs(['--file', '--fast'])).toThrow('--file needs a path')
  expect(() => parseArgs(['--to', '--file', 'my-call.json'])).toThrow('--to needs a number')
  expect(() => parseArgs(['--file', 'a.json', '--file=b.json'])).toThrow('--file is given more than once')
  expect(() => parseArgs(['--to', '+15550100000', '--to', '+15550100001'])).toThrow('--to is given more than once')
})

test('the built-in scripts pass the same check as a file', () => {
  for (const script of Object.values(simScripts)) expect(simScriptSchema.safeParse(script).error).toBeUndefined()
})

const example = fileURLToPath(new URL('./sim-scripts.example.json', import.meta.url))

test('the example file is valid and plays like a built-in script', async () => {
  const script = await readSimScript(example)
  const sent: Sent[] = []
  await playScript(fakeApi(sent), script, { to: '+15035550142', wait: async () => {} })

  expect(sent.map(s => s.action)).toEqual([
    'call.start',
    ...script.lines.map(() => 'call.appendTranscript'),
    'call.finish',
  ])
  expect(sent[0]!.body).toEqual({ from: '+15035550134', to: '+15035550142', source: 'simulated' })
  expect(sent.find(s => s.body.toolEvent)?.body.toolEvent).toEqual({
    tool: 'call.takeMessage',
    label: 'Took a message',
  })
  expect(sent.at(-1)!.body).toMatchObject({ callId: 'call_1', outcome: 'callback', callerName: 'Lucía Ramírez' })
})

test('a relative path is read from the folder the command was run in', async () => {
  const script = await readSimScript('./src/sim-scripts.example.json', fileURLToPath(new URL('..', import.meta.url)))
  expect(script.from).toBe('+15035550134')
})

test('an invalid file is refused with every wrong field named', () => {
  const file = JSON.stringify({
    from: '+15035550100',
    lines: [
      { speaker: 'agent', text: '{greeting}' },
      { speaker: 'robot', text: 'Let me check.' },
    ],
    result: { outcome: 'banana', actionItems: [{ done: true }] },
  })
  let message = ''
  try {
    parseSimScript(file, 'my-call.json')
  } catch (e) {
    message = (e as Error).message
  }
  expect(message).toMatch(/^my-call\.json is not a valid call script:/)
  expect(message).toContain('at lines[1].speaker')
  expect(message).toContain('at result.outcome')
  expect(message).toContain('at result.actionItems[0].text')
})

test('a misspelt key, a file that is not JSON, and a missing file each say what is wrong', async () => {
  const misspelt = JSON.stringify({
    from: '+15035550100',
    lines: [{ speaker: 'caller', text: 'Hi' }],
    result: { outcome: 'message', sumary: 'Wants a call back.' },
  })
  expect(() => parseSimScript(misspelt, 'my-call.json')).toThrow(/Unrecognized key: "sumary"[\s\S]*at result/)
  expect(() => parseSimScript('{ "from": ', 'my-call.json')).toThrow('my-call.json is not valid JSON')
  await expect(readSimScript('no-such-call.json', '/tmp')).rejects.toThrow(
    'cannot read /tmp/no-such-call.json: no such file',
  )
})

test("a tool on a line that is not the system's, and what only the voice agent sends, are refused", () => {
  const file = JSON.stringify({
    from: '+15035550100',
    lines: [{ speaker: 'caller', text: 'Hi', tool: 'call.flagUrgent' }],
    result: { outcome: 'message', awaitTranscript: true, notReached: true },
  })
  let message = ''
  try {
    parseSimScript(file, 'my-call.json')
  } catch (e) {
    message = (e as Error).message
  }
  expect(message).toContain('tool is only for system lines')
  expect(message).toContain('at lines[0].tool')
  expect(message).toMatch(/Unrecognized keys: "awaitTranscript", "notReached"[\s\S]*at result/)
})
