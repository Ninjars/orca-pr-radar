// Switches to a tab already showing a pull request in a Chromium-based browser, so a click does
// not pile up duplicate tabs. macOS only, through JavaScript for Automation; the first use asks
// for Automation permission for Orca, once per browser.

import { execFile } from 'node:child_process'
import { FOCUS_TIMEOUT_MS } from './protocol.ts'

// These share Chrome's scripting dictionary. Earlier ones win when several have the PR open.
// Keep the list in README.md ("Opening a PR") in step
const BROWSERS = [
  'com.google.Chrome',
  'com.google.Chrome.beta',
  'com.google.Chrome.canary',
  'org.chromium.Chromium',
  'com.brave.Browser',
  'com.microsoft.edgemac',
  'com.vivaldi.Vivaldi',
]

// JXA rather than AppleScript: AppleScript needs every browser installed to compile the script.
// The URL comes in as an argument, never spliced into the script. A tab on the PR's /files,
// /commits or #comment counts; /pull/12 must not match /pull/123. Checking running() first
// keeps it from launching a browser or asking for permission for one that is closed.
export const SCRIPT = `function run([target, ...ids]) {
  target = target.toLowerCase()
  const shows = (url) =>
    url === target || ['/', '#', '?'].some((c) => url.startsWith(target + c))
  let failure = null
  for (const id of ids) {
    try {
      const app = Application(id)
      if (!app.running()) continue
      for (const w of app.windows()) {
        const i = w.tabs.url().findIndex((url) => shows(String(url).toLowerCase()))
        if (i < 0) continue
        w.activeTabIndex = i + 1
        // Raising the window only switches to its desktop (and display) once the browser is in
        // front; raised first, macOS would show whichever of its windows is already on screen
        app.activate()
        for (let n = 0; n < 20 && !app.frontmost(); n++) delay(0.05)
        w.index = 1
        return 'focused'
      }
    } catch (e) {
      // Not installed, or Automation declined for this browser: the others still get asked
      if (!String(e).includes("can't be found")) failure = e
    }
  }
  if (failure !== null) throw failure
  return 'none'
}`

/** true when a tab showing url was brought forward. Throws when a browser could not be asked. */
export function focusBrowserTab(url: string): Promise<boolean> {
  if (process.platform !== 'darwin') return Promise.resolve(false)
  return new Promise((resolve, reject) => {
    execFile(
      'osascript',
      ['-l', 'JavaScript', '-e', SCRIPT, url, ...BROWSERS],
      // A script that ignores SIGTERM must not outlive the timeout
      { timeout: FOCUS_TIMEOUT_MS, killSignal: 'SIGKILL' },
      (error, stdout, stderr) => {
        if (error === null) resolve(stdout.trim() === 'focused')
        // The error's own message starts with the whole script, which buries osascript's reason
        else if (error.killed) reject(new Error('The browser did not answer in time'))
        else
          reject(new Error(stderr.trim().split('\n').at(-1) || `osascript stopped (${error.code})`))
      },
    )
  })
}
