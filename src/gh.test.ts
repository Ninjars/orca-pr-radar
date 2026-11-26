import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { assert, test } from 'orca/testing'
import { createGh } from './gh.ts'

const NO_SHELL = async () => null

function fakeGh(body: string, name = 'gh'): { dir: string; command: string } {
  const dir = mkdtempSync(join(tmpdir(), 'orca-prs-gh-'))
  const command = join(dir, name)
  writeFileSync(command, `#!/bin/sh\n${body}\n`)
  chmodSync(command, 0o755)
  return { dir, command }
}

const ask = (command: string, timeoutMs?: number) =>
  createGh({ command, askShellPath: NO_SHELL, timeoutMs }).graphql('query', { q: 'x', after: null })

test('the query goes on stdin, not in arguments', async () => {
  const { dir, command } = fakeGh(
    'cd "$(dirname "$0")"; echo "$@" > args; cat > input; env > env; echo "{\\"data\\":1}"',
  )
  assert.equal(await ask(command), '{"data":1}\n')
  assert.equal(readFileSync(join(dir, 'args'), 'utf8'), 'api graphql --input -\n')
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'input'), 'utf8')) as unknown, {
    query: 'query',
    variables: { q: 'x', after: null },
  })
  assert.match(readFileSync(join(dir, 'env'), 'utf8'), /^GH_PROMPT_DISABLED=1$/m)
})

test('a partial failure still returns the answer', async () => {
  const { command } = fakeGh(
    'cat > /dev/null; echo "{\\"errors\\":[]}"; echo "gh: failed" >&2; exit 1',
  )
  assert.equal(await ask(command), '{"errors":[]}\n')
})

test('failures are explained in plain words', async () => {
  await assert.rejects(ask('/no/such/gh'), /was not found\. Install GitHub CLI/)
  await assert.rejects(ask(fakeGh('exit 4').command), /not signed in to GitHub/)
  await assert.rejects(
    ask(fakeGh('echo "gh: first" >&2; echo "gh: HTTP 502" >&2; exit 1').command),
    /^Error: HTTP 502$/,
  )
  await assert.rejects(ask(fakeGh('exit 3').command), /gh stopped \(3\)/)

  const blocked = fakeGh('exit 0').command
  chmodSync(blocked, 0o644)
  await assert.rejects(ask(blocked), /No permission to run/)
})

test('a command that never answers times out', async () => {
  // Ignores SIGTERM
  const { command } = fakeGh('trap "" TERM; while :; do sleep 0.05; done')
  await assert.rejects(ask(command, 200), /did not answer in time/)
})

test('an output overflow is not called a timeout', async () => {
  const { command } = fakeGh('cat > /dev/null; head -c 20000000 /dev/zero')
  await assert.rejects(ask(command), /MAXBUFFER/)
})

test('when gh is not found, asks the login shell for PATH once and retries', async () => {
  const name = `gh-${Date.now()}`
  const { dir } = fakeGh('cat > /dev/null; echo "{}"', name)
  let asked = 0
  const gh = createGh({
    command: name,
    askShellPath: async () => {
      asked += 1
      return dir
    },
  })
  const all = await Promise.all([1, 2, 3].map(() => gh.graphql('q', {})))
  assert.deepEqual(all, ['{}\n', '{}\n', '{}\n'])
  assert.equal(asked, 1)
})

test('dispose kills a running command', async () => {
  const { dir, command } = fakeGh(
    'cd "$(dirname "$0")"; echo $$ > pid; trap "" TERM; while :; do sleep 0.05; done',
  )
  const gh = createGh({ command, askShellPath: NO_SHELL })
  const asking = gh.graphql('q', {})
  const pidFile = join(dir, 'pid')
  const started = () => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== ''
  for (let i = 0; i < 500 && !started(); i += 1) await sleep(10)
  gh.dispose()
  await assert.rejects(asking, /was stopped/)
  await assert.rejects(gh.graphql('q', {}), /was stopped/)
  const pid = Number(readFileSync(pidFile, 'utf8'))
  assert.throws(() => process.kill(pid, 0), /ESRCH/)
})
