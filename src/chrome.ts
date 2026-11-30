// Switches to a Chrome tab already showing a pull request, so a click does not pile up duplicate
// tabs. macOS only, through AppleScript; the first use asks for Automation permission for Orca.

import { execFile } from 'node:child_process'

// Long enough for someone to answer the Automation permission prompt
const TIMEOUT_MS = 30_000

// The URL comes in as an argument, never spliced into the script. A tab on the PR's /files,
// /commits or #comment counts; /pull/12 must not match /pull/123. Checking `is running` first
// keeps it from launching Chrome or asking for permission when Chrome is closed.
const SCRIPT = `on run argv
  set target to item 1 of argv
  if not (application id "com.google.Chrome" is running) then return "none"
  tell application id "com.google.Chrome"
    repeat with w in windows
      set urls to URL of tabs of w
      repeat with i from 1 to count of urls
        set u to item i of urls
        if u is target or u starts with (target & "/") or u starts with (target & "#") or u starts with (target & "?") then
          set active tab index of w to i
          -- Raising the window only switches to its desktop (and display) once Chrome is in
          -- front; raised first, macOS would show whichever Chrome window is already on screen
          activate
          repeat 20 times
            if frontmost then exit repeat
            delay 0.05
          end repeat
          set index of w to 1
          return "focused"
        end if
      end repeat
    end repeat
  end tell
  return "none"
end run`

/** true when a tab showing url was brought forward. Throws when Chrome could not be asked. */
export function focusChromeTab(url: string): Promise<boolean> {
  if (process.platform !== 'darwin') return Promise.resolve(false)
  return new Promise((resolve, reject) => {
    execFile('osascript', ['-e', SCRIPT, url], { timeout: TIMEOUT_MS }, (error, stdout) => {
      if (error === null) resolve(stdout.trim() === 'focused')
      else reject(error)
    })
  })
}
