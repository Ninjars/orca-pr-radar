// Talks to GitHub through the gh command, so the sign-in stays with gh.
//
// Orca started from Finder gives the worker a PATH without what the shell adds, so when gh is not
// found, ask the login shell for its PATH and try again.

import { type ChildProcess, execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface GitHub {
  /** The raw GraphQL answer. Throws a message for the user when there is no usable answer. */
  graphql(query: string, variables: Record<string, string | string[] | null>): Promise<string>
  /** Kills any running command. */
  dispose(): void
}

export interface GhOptions {
  // Empty finds gh on PATH
  command: string
  env?: NodeJS.ProcessEnv
  askShellPath?: () => Promise<string | null>
  timeoutMs?: number
}

interface Outcome {
  code: number | string
  stdout: string
  stderr: string
}

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024
// gh's exit code when not signed in
const NOT_SIGNED_IN = 4
const MARK_BEGIN = '__PRS_PATH_BEGIN__'
const MARK_END = '__PRS_PATH_END__'

export function askLoginShellPath(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  return new Promise((resolve) => {
    // Markers, because shell startup files can print their own output
    const script = `printf '${MARK_BEGIN}%s${MARK_END}' "$PATH"`
    const shell = env.SHELL ?? '/bin/zsh'
    execFile(shell, ['-ilc', script], { timeout: 5000, env }, (_error, stdout) => {
      const begin = stdout.indexOf(MARK_BEGIN)
      const end = stdout.indexOf(MARK_END)
      if (begin < 0 || end < begin) resolve(null)
      else resolve(stdout.slice(begin + MARK_BEGIN.length, end) || null)
    })
  })
}

function mergePath(...parts: (string | null | undefined)[]): string {
  const all = parts.flatMap((part) => (part ?? '').split(':')).filter((dir) => dir !== '')
  return [...new Set(all)].join(':')
}

// gh exits 1 on a partial GraphQL failure too, with the answer still on stdout
const hasAnswer = (outcome: Outcome) => outcome.stdout.trimStart().startsWith('{')

function explain(command: string, outcome: Outcome, timedOut: boolean): string {
  if (timedOut) return 'GitHub did not answer in time'
  if (outcome.code === 'ENOENT') {
    return `The gh command (${command}) was not found. Install GitHub CLI, or set its path in the plugin settings`
  }
  if (outcome.code === 'EACCES') return `No permission to run the gh command (${command})`
  if (outcome.code === NOT_SIGNED_IN) {
    return 'gh is not signed in to GitHub. Run gh auth login in a terminal'
  }
  const last = outcome.stderr.trim().split('\n').at(-1) ?? ''
  return last.replace(/^gh: /, '') || `gh stopped (${outcome.code})`
}

export function createGh(options: GhOptions): GitHub {
  const command = options.command.trim() === '' ? 'gh' : options.command.trim()
  const baseEnv = options.env ?? process.env
  const askShellPath = options.askShellPath ?? (() => askLoginShellPath(baseEnv))
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const running = new Set<ChildProcess>()
  let disposed = false
  // Common install locations, up front
  let path = mergePath(
    baseEnv.PATH,
    '/opt/homebrew/bin:/usr/local/bin',
    join(homedir(), '.local', 'bin'),
  )
  // Ask the shell once, however many calls fail at the same time
  let widening: Promise<boolean> | null = null

  function widenPath(): Promise<boolean> {
    widening ??= askShellPath().then((shellPath) => {
      const next = mergePath(shellPath, path)
      if (shellPath === null || next === path) return false
      path = next
      return true
    })
    return widening
  }

  function runOnce(input: string): Promise<Outcome & { timedOut: boolean }> {
    return new Promise((resolve) => {
      const child = execFile(
        command,
        ['api', 'graphql', '--input', '-'],
        {
          env: {
            ...baseEnv,
            PATH: path,
            GH_PROMPT_DISABLED: '1',
            GH_NO_UPDATE_NOTIFIER: '1',
            NO_COLOR: '1',
          },
          timeout: timeoutMs,
          // A command that ignores SIGTERM must not outlive the timeout
          killSignal: 'SIGKILL',
          maxBuffer: MAX_OUTPUT_BYTES,
        },
        (error, stdout, stderr) => {
          running.delete(child)
          const code = error === null ? 0 : (error.code ?? error.signal ?? 'unknown')
          // An output overflow kills without setting `killed`, so it is not a timeout
          resolve({ code, stdout, stderr, timedOut: error?.killed === true })
        },
      )
      running.add(child)
      // Writing to a command that failed to start must not crash the worker
      child.stdin?.on('error', () => undefined)
      child.stdin?.end(input)
    })
  }

  return {
    async graphql(query, variables) {
      const stopped = () => new Error('The plugin was stopped')
      if (disposed) throw stopped()
      const input = JSON.stringify({ query, variables })
      let outcome = await runOnce(input)
      // 127: something gh runs (e.g. behind a wrapper script) was not found
      if ((outcome.code === 'ENOENT' || outcome.code === 127) && (await widenPath())) {
        if (disposed) throw stopped()
        outcome = await runOnce(input)
      }
      if (disposed) throw stopped()
      if (outcome.code === 0 || (outcome.code === 1 && hasAnswer(outcome))) return outcome.stdout
      throw new Error(explain(command, outcome, outcome.timedOut))
    },

    dispose() {
      disposed = true
      for (const child of running) child.kill('SIGKILL')
      running.clear()
    },
  }
}
