// Swaps the browser adapter's AppleScript module, the Desktop adapter's `open` and the Codex adapter's starts and links for fakes.
export async function resolve(specifier, context, next) {
  if (specifier === './browser-app.js' && context.parentURL?.endsWith('/src/adapters/browser.js')) {
    return { url: new URL('./browser-app.fake.js', import.meta.url).href, shortCircuit: true };
  }
  if (specifier === './desktop-app.js' && context.parentURL?.endsWith('/src/adapters/desktop.js')) {
    return { url: new URL('./desktop-app.fake.js', import.meta.url).href, shortCircuit: true };
  }
  if (specifier === './codex-app.js' && context.parentURL?.endsWith('/src/adapters/codex.js')) {
    return { url: new URL('./codex-app.fake.js', import.meta.url).href, shortCircuit: true };
  }
  return next(specifier, context);
}
