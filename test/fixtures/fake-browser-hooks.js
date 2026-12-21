// Swaps the browser adapter's AppleScript module, the Desktop and T3 Code adapters' `open` and `t3`, the Codex adapter's
// starts and links, and the server's clipboard, for fakes.
export async function resolve(specifier, context, next) {
  if (specifier === './browser-app.js' && context.parentURL?.endsWith('/src/adapters/browser.js')) {
    return { url: new URL('./browser-app.fake.js', import.meta.url).href, shortCircuit: true };
  }
  if (specifier === './desktop-app.js' && context.parentURL?.endsWith('/src/adapters/desktop.js')) {
    return { url: new URL('./desktop-app.fake.js', import.meta.url).href, shortCircuit: true };
  }
  if (specifier === './t3-app.js' && context.parentURL?.endsWith('/src/adapters/t3.js')) {
    return { url: new URL('./t3-app.fake.js', import.meta.url).href, shortCircuit: true };
  }
  if (specifier === './codex-app.js' && context.parentURL?.endsWith('/src/adapters/codex.js')) {
    return { url: new URL('./codex-app.fake.js', import.meta.url).href, shortCircuit: true };
  }
  if (specifier === './clipboard.js' && context.parentURL?.endsWith('/src/server.js')) {
    return { url: new URL('./clipboard.fake.js', import.meta.url).href, shortCircuit: true };
  }
  return next(specifier, context);
}
