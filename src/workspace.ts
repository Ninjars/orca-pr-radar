// Creates an Orca workspace on a pull request's branch. The plugin API's workspace.create always
// starts a new branch, so this asks the orca command, which can check out the PR's own branch,
// track it and link the PR, as Orca's own "create from pull request" does.

import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { CREATE_TIMEOUT_MS, FETCH_TIMEOUT_MS } from './protocol.ts'

export interface WorkspacePlan {
  // The local clone of the PR's repository, its Orca project and the remote for the PR's repository
  path: string
  projectId: string
  remote: string
  branch: string
  number: number
  title: string
}

/** The GitHub repositories `git remote -v` names, as lower-case owner/repo, by remote. */
export function githubRemotes(remotes: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const line of remotes.split('\n')) {
    const [name, url = ''] = line.trim().split(/\s+/)
    const path = url
      .toLowerCase()
      .replace(/^[a-z+]+:\/\/([^@/]*@)?/, '')
      .replace(/^[^@/]*@/, '')
      .replace(':', '/')
      .replace(/\.git$/, '')
    if (name !== undefined && path.startsWith('github.com/')) {
      found.set(path.slice('github.com/'.length), name)
    }
  }
  return found
}

/** What `git remote -v` prints for a local clone. */
export const readRemotes = (path: string) =>
  run('git', ['-C', path, 'remote', '-v'], FETCH_TIMEOUT_MS)

/** The orca command inside the app this worker runs in, else the one on PATH. */
export function orcaCommand(execPath = process.execPath): string {
  const app = /^(.*?\.app\/Contents)\//.exec(execPath)?.[1]
  return app === undefined ? 'orca' : `${app}/Resources/bin/orca`
}

function run(command: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout, cwd: homedir() }, (error, stdout, stderr) => {
      if (error === null) return resolve(stdout)
      // --json reports its failure on stdout
      let reason: unknown = null
      try {
        reason = JSON.parse(stdout)?.error?.message
      } catch {}
      const last = stderr.trim().split('\n').at(-1)
      reject(
        new Error(
          typeof reason === 'string' ? reason : last || `${command} stopped (${error.code})`,
        ),
      )
    })
  })
}

export async function createPrWorkspace(plan: WorkspacePlan): Promise<void> {
  const { remote } = plan
  const tracking = `${remote}/${plan.branch}`
  // An explicit refspec, so the remote-tracking ref the workspace starts from is up to date. Forced
  // (+), as git's default refspec is, or a branch its author rebased and force-pushed is refused
  await run(
    'git',
    ['-C', plan.path, 'fetch', remote, `+refs/heads/${plan.branch}:refs/remotes/${tracking}`],
    FETCH_TIMEOUT_MS,
  )
  await run(
    orcaCommand(),
    [
      'worktree',
      'create',
      '--repo',
      `id:${plan.projectId}`,
      // A leading dash would read as a flag
      '--name',
      plan.title.replace(/^-+/, '').trim() || plan.branch,
      '--branch',
      plan.branch,
      '--base-branch',
      tracking,
      '--pr',
      String(plan.number),
      '--no-parent',
      '--activate',
      '--json',
    ],
    CREATE_TIMEOUT_MS,
  )
}
