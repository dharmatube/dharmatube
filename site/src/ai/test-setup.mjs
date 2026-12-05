// Lets node run the Worker's own .ts modules in tests and in scripts/eval-translate.mjs: the code imports './text' the way
// the bundler wants, node wants './text.ts'. Import this first, then load the modules with `await import()`, because static
// imports are resolved before any code runs. Needs Node 22.15+ (registerHooks) with type stripping (on by default in Node 24).
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, next) {
    if (/^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return next(`${specifier}.ts`, context)
    return next(specifier, context)
  },
})
