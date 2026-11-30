// Switches to a tab already showing a pull request in a Chromium-based browser, so a click does
// not pile up duplicate tabs. macOS only, through JavaScript for Automation; the first use asks
// for Automation permission for Orca, once per browser.

import { execFile } from 'node:child_process'

// Long enough for someone to answer the Automation permission prompt
const TIMEOUT_MS = 30_000

// These share Chrome's scripting dictionary. Earlier ones win when several have the PR open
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
const SCRIPT = `function run([target, ...ids]) {
  target = target.toLowerCase()
  const shows = (url) =>
    url === target || ['/', '#', '?'].some((c) => url.startsWith(target + c))
  for (const id of ids) {
    let app
    try {
      app = Application(id)
      if (!app.running()) continue
    } catch (e) {
      continue // Not installed
    }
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
  }
  return 'none'
}`

/** true when a tab showing url was brought forward. Throws when a browser could not be asked. */
export function focusBrowserTab(url: string): Promise<boolean> {
  if (process.platform !== 'darwin') return Promise.resolve(false)
  return new Promise((resolve, reject) => {
    execFile(
      'osascript',
      ['-l', 'JavaScript', '-e', SCRIPT, url, ...BROWSERS],
      { timeout: TIMEOUT_MS },
      (error, stdout) => {
        if (error === null) resolve(stdout.trim() === 'focused')
        else reject(error)
      },
    )
  })
}
