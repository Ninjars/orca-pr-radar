import { assert, test } from 'orca/testing'
import { githubRemotes, orcaCommand } from './workspace.ts'

test('Remotes name their GitHub repositories, by SSH or HTTPS', () => {
  const remotes = [
    'fork\tgit@github.com:me/api.git (fetch)',
    'fork\tgit@github.com:me/api.git (push)',
    'up\thttps://github.com/Acme/API.git (fetch)',
    'up\thttps://github.com/Acme/API.git (push)',
    'ssh\tssh://git@github.com/acme/web (fetch)',
    'lab\tgit@gitlab.com:acme/docs.git (fetch)',
  ].join('\n')
  assert.deepEqual(
    [...githubRemotes(remotes)],
    [
      ['me/api', 'fork'],
      ['acme/api', 'up'],
      ['acme/web', 'ssh'],
    ],
  )
})

test('The orca command is the one inside the running app, else the one on PATH', () => {
  assert.equal(
    orcaCommand(
      '/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper',
    ),
    '/Applications/Orca.app/Contents/Resources/bin/orca',
  )
  assert.equal(orcaCommand('/usr/bin/node'), 'orca')
})
