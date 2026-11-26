#!/usr/bin/env node
// A fake gh with no pull requests.

import { answer } from './samples.ts'

process.stdin.resume()
process.stdin.on('end', () => console.log(answer([])))
