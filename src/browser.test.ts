import { assert, test } from 'orca/testing'
import { SCRIPT } from './browser.ts'

interface FakeWindow {
  tabs: { url: () => string[] }
  activeTabIndex: number
  index: number
}

// Browsers by id: their tab URLs per window, or an error for one Orca may not control
type Fake = Record<string, string[][] | Error>

function runScript(target: string, browsers: Fake) {
  const windows = new Map<string, FakeWindow[]>()
  const Application = (id: string) => {
    const browser = browsers[id]
    if (browser === undefined) throw new Error("Error: Application can't be found.")
    return {
      running: () => true,
      windows: () => {
        if (browser instanceof Error) throw browser
        const made = browser.map((urls) => ({
          tabs: { url: () => urls },
          activeTabIndex: 1,
          index: 9,
        }))
        windows.set(id, made)
        return made
      },
      activate: () => undefined,
      frontmost: () => true,
    }
  }
  const run = new Function('Application', 'delay', `${SCRIPT}\nreturn run`)(Application, () => {})
  const call = () => run([target, 'chrome', 'missing', 'brave'])
  return { call, windows }
}

const PR = 'https://github.com/acme/api/pull/12'

test('a tab on the PR or one of its pages is brought forward', () => {
  for (const url of [PR, `${PR}/files`, `${PR}#discussion_r1`, `${PR}?w=1`, PR.toUpperCase()]) {
    const { call, windows } = runScript(PR, { chrome: [['https://example.com'], ['x', url]] })
    assert.equal(call(), 'focused', url)
    const [, second] = windows.get('chrome') ?? []
    assert.equal(second?.activeTabIndex, 2)
    assert.equal(second?.index, 1)
  }
})

test('another PR whose number starts the same is not a match', () => {
  const { call } = runScript(PR, { chrome: [[`${PR}3`, `${PR}3/files`]] })
  assert.equal(call(), 'none')
})

test('a browser Orca may not control does not stop the others', () => {
  const denied = new Error('Error: Not authorized to send Apple events to Google Chrome. (-1743)')
  assert.equal(runScript(PR, { chrome: denied, brave: [[PR]] }).call(), 'focused')
  // With no tab found, the refusal is reported so it reaches the log
  assert.throws(() => runScript(PR, { chrome: denied, brave: [['x']] }).call(), /-1743/)
})
